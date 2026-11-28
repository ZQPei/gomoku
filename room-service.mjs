import {
  BLACK,
  EngineError,
  WHITE,
  applyAgreedDraw,
  applyMove,
  applyResign,
  applyUndo,
  createGame,
} from './dist/engine/game.mjs';
import { buildMatchRecord } from './history-service.mjs';

export const roomLifetime = 24 * 60 * 60 * 1000;
const ROOM_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
export const roomCodePattern = /^[A-HJ-NP-Z2-9]{6}$/;
export const roomRoute = /^\/api\/rooms\/([A-Za-z0-9]{6})(?:\/(join|config|swap|leave|start|action|rematch))?$/;

export class RequestError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function randomBytes(length) {
  return crypto.getRandomValues(new Uint8Array(length));
}

function randomToken(length = 24) {
  return btoa(String.fromCharCode(...randomBytes(length)))
    .replaceAll('+', '-')
    .replaceAll('/', '_')
    .replace(/=+$/, '');
}

export function newRoomId() {
  const bytes = randomBytes(6);
  let code = '';
  for (let i = 0; i < 6; i++) code += ROOM_ALPHABET[bytes[i] % ROOM_ALPHABET.length];
  return code;
}

export function normalizeRoomCode(raw) {
  return String(raw ?? '').trim().toUpperCase();
}

export async function readJson(contentType, stream) {
  if (!contentType?.startsWith('application/json')) {
    throw new RequestError(415, '请求格式无效。');
  }
  const decoder = new TextDecoder();
  let text = '';
  let size = 0;
  if (!stream) throw new RequestError(400, '请求格式无效。');
  for await (const chunk of stream) {
    size += chunk.byteLength;
    if (size > 8192) throw new RequestError(413, '请求过大。');
    text += decoder.decode(chunk, { stream: true });
  }
  text += decoder.decode();
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    throw new RequestError(400, '请求格式无效。');
  }
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    throw new RequestError(400, '请求格式无效。');
  }
  return data;
}

function getOwnerId(room) {
  if (room.ownerId && room.members.some(m => m.id === room.ownerId)) return room.ownerId;
  return room.members[0]?.id ?? null;
}

function playerColorInGame(game, memberId) {
  if (!game) return 0;
  if (game.players[BLACK].id === memberId) return BLACK;
  if (game.players[WHITE].id === memberId) return WHITE;
  return 0; // spectator
}

function seatMember(room, data, visitorHash = '') {
  const name = typeof data.name === 'string' ? data.name.trim() : '';
  if (!name || [...name].length > 16 || /[\p{C}]/u.test(name)) {
    throw new RequestError(400, '请填写 1–16 个字符的昵称。');
  }
  if (room.members.some(m => m.name === name)) {
    throw new RequestError(409, '这个昵称房间里已有人使用。');
  }
  const id = 'p' + (room.nextMemberSeq++);
  const role = room.members.filter(m => m.role === 'player').length < 2 ? 'player' : 'spectator';
  const member = { id, name, role, token: randomToken(24), visitorHash: visitorHash || '' };
  room.members.push(member);
  room.revision += 1;
  room.touched = Date.now();
  return member;
}

function buildView(room, member, publicOrigin) {
  const players = room.members.filter(m => m.role === 'player');
  const spectators = room.members.filter(m => m.role === 'spectator');
  return {
    id: room.id,
    owner: getOwnerId(room),
    you: member.id,
    yourRole: member.role,
    yourColor: playerColorInGame(room.game, member.id),
    rule: room.rule,
    hostColor: room.hostColor, // 'black' | 'white'
    roundNumber: room.roundNumber,
    players: players.map(({ id, name }, idx) => ({
      id,
      name,
      color: (idx === 0 && room.hostColor === 'black') || (idx === 1 && room.hostColor === 'white') ? BLACK : WHITE,
    })),
    spectators: spectators.map(({ id, name }) => ({ id, name })),
    revision: room.revision,
    publicOrigin,
    state: room.game,
  };
}

export function createRoom(id, data, publicOrigin, visitorHash = '') {
  const rule = data?.rule === 'renju' ? 'renju' : 'standard';
  const hostColor = data?.hostColor === 'white' ? 'white' : 'black';
  const room = {
    id,
    members: [],
    ownerId: null,
    nextMemberSeq: 1,
    rule,
    hostColor,
    roundNumber: 0,
    revision: 0,
    game: null,
    touched: Date.now(),
  };
  const member = seatMember(room, data, visitorHash);
  room.ownerId = member.id;
  return {
    room,
    body: { token: member.token, room: buildView(room, member, publicOrigin) },
    statsEvents: [{ type: 'room_created', visitorHash }],
  };
}

function startNewRound(room) {
  const players = room.members.filter(m => m.role === 'player');
  if (players.length < 2) {
    throw new RequestError(409, '需要 2 名棋手入座后才能开始对弈。');
  }
  const blackPlayer = room.hostColor === 'black' ? players[0] : players[1];
  const whitePlayer = room.hostColor === 'black' ? players[1] : players[0];
  room.roundNumber += 1;
  room.game = createGame({
    blackPlayer,
    whitePlayer,
    rule: room.rule,
    mode: 'online',
  });
  return {
    type: 'game_started',
    visitorHashes: players.map(p => p.visitorHash).filter(Boolean),
  };
}

export function roomRequest(room, { method, endpoint, data, authorization, since, publicOrigin, visitorHash = '' }) {
  if (!room || Date.now() - room.touched >= roomLifetime) {
    throw new RequestError(404, '房间不存在或已过期。');
  }

  if (method === 'POST' && endpoint === 'join') {
    if (authorization) {
      const existing = room.members.find(entry => authorization === 'Bearer ' + entry.token);
      if (existing) {
        return { status: 200, body: { token: existing.token, room: buildView(room, existing, publicOrigin) } };
      }
    }
    if (room.members.length >= 12) {
      throw new RequestError(409, '房间人数已满（含观战最多 12 人）。');
    }
    const member = seatMember(room, data, visitorHash);
    return {
      status: 201,
      body: { token: member.token, room: buildView(room, member, publicOrigin) },
      statsEvents: [{ type: 'room_joined', visitorHash }],
    };
  }

  const member = room.members.find(entry => authorization === 'Bearer ' + entry.token);
  if (!member) throw new RequestError(401, '此设备尚未加入房间，请重新输入昵称加入。');

  if (method === 'GET' && !endpoint) {
    const unchanged = since === String(room.revision);
    return {
      status: 200,
      body: unchanged ? { revision: room.revision } : { room: buildView(room, member, publicOrigin) },
    };
  }

  if (method !== 'POST') throw new RequestError(405, '请求方式无效。');

  const isOwner = getOwnerId(room) === member.id;

  if (endpoint === 'leave') {
    if (room.game && !room.game.isGameOver && member.role === 'player') {
      throw new RequestError(409, '对局进行中无法直接退房，请先认输或等待对局结束。');
    }
    room.members = room.members.filter(entry => entry.id !== member.id);
    if (room.ownerId === member.id) {
      const nextPlayer = room.members.find(m => m.role === 'player') || room.members[0];
      room.ownerId = nextPlayer?.id ?? null;
    }
    // If a player left while in lobby, promote first spectator if any
    if (!room.game && room.members.filter(m => m.role === 'player').length < 2) {
      const spec = room.members.find(m => m.role === 'spectator');
      if (spec) spec.role = 'player';
    }
    room.revision += 1;
    room.touched = Date.now();
    return { status: 200, body: { left: true } };
  }

  const statsEvents = [];
  let matchRecord = null;

  if (endpoint === 'config') {
    if (!isOwner) throw new RequestError(403, '只有房主可以修改规则。');
    if (room.game && !room.game.isGameOver) throw new RequestError(409, '对局进行中无法修改规则。');
    if (data.rule !== undefined) {
      if (!['standard', 'renju'].includes(data.rule)) throw new RequestError(400, '无效的规则模式。');
      room.rule = data.rule;
    }
    if (data.hostColor !== undefined) {
      if (!['black', 'white'].includes(data.hostColor)) throw new RequestError(400, '无效的先后手配置。');
      room.hostColor = data.hostColor;
    }
  } else if (endpoint === 'swap') {
    if (!isOwner) throw new RequestError(403, '只有房主可以交换黑白。');
    if (room.game && !room.game.isGameOver) throw new RequestError(409, '对局进行中无法交换黑白。');
    room.hostColor = room.hostColor === 'black' ? 'white' : 'black';
  } else if (endpoint === 'start') {
    if (!isOwner) throw new RequestError(403, '只有房主可以开始对局。');
    if (room.game && !room.game.isGameOver) throw new RequestError(409, '对局正在进行中。');
    statsEvents.push(startNewRound(room));
  } else if (endpoint === 'rematch') {
    if (member.role !== 'player') throw new RequestError(403, '只有对弈棋手可以发起再来一局。');
    if (!room.game || !room.game.isGameOver) throw new RequestError(409, '当前对局尚未结束。');
    // Swap colors automatically on rematch!
    room.hostColor = room.hostColor === 'black' ? 'white' : 'black';
    statsEvents.push(startNewRound(room));
  } else if (endpoint === 'action') {
    if (!room.game) throw new RequestError(409, '当前没有进行中的对局。');
    const color = playerColorInGame(room.game, member.id);
    if (!color) throw new RequestError(403, '观战者无法操作棋盘。');
    const act = data.action;
    if (!act || typeof act.type !== 'string') throw new RequestError(400, '无效的操作。');

    const wasOver = room.game.isGameOver;
    try {
      switch (act.type) {
        case 'MOVE':
          room.game = applyMove(room.game, act.r, act.c, color);
          break;
        case 'RESIGN':
          room.game = applyResign(room.game, color);
          break;
        case 'REQUEST_UNDO':
          if (room.game.isGameOver) throw new EngineError('对局已结束。', 409);
          if (room.game.moves.length === 0) throw new EngineError('当前还没有落子可悔。', 400);
          if (room.game.pendingRequest) throw new EngineError('当前已有待回应的请求，请稍候。', 409);
          room.game = {
            ...room.game,
            pendingRequest: { type: 'undo', fromColor: color },
            lastEvent: `${color === BLACK ? '黑方' : '白方'}「${member.name}」请求悔棋，等待对方回应…`,
          };
          break;
        case 'RESPOND_UNDO': {
          const req = room.game.pendingRequest;
          if (!req || req.type !== 'undo' || req.fromColor === color) {
            throw new EngineError('当前没有需要你回应的悔棋请求。', 409);
          }
          if (act.accept) {
            room.game = applyUndo(room.game, req.fromColor);
          } else {
            room.game = {
              ...room.game,
              pendingRequest: null,
              lastEvent: `${color === BLACK ? '黑方' : '白方'}「${member.name}」婉拒了悔棋请求，对局继续。`,
            };
          }
          break;
        }
        case 'REQUEST_DRAW':
          if (room.game.isGameOver) throw new EngineError('对局已结束。', 409);
          if (room.game.pendingRequest) throw new EngineError('当前已有待回应的请求，请稍候。', 409);
          room.game = {
            ...room.game,
            pendingRequest: { type: 'draw', fromColor: color },
            lastEvent: `${color === BLACK ? '黑方' : '白方'}「${member.name}」提议和棋，等待对方回应…`,
          };
          break;
        case 'RESPOND_DRAW': {
          const req = room.game.pendingRequest;
          if (!req || req.type !== 'draw' || req.fromColor === color) {
            throw new EngineError('当前没有需要你回应的求和请求。', 409);
          }
          if (act.accept) {
            room.game = applyAgreedDraw(room.game);
          } else {
            room.game = {
              ...room.game,
              pendingRequest: null,
              lastEvent: `${color === BLACK ? '黑方' : '白方'}「${member.name}」拒绝了和棋提议，对局继续。`,
            };
          }
          break;
        }
        default:
          throw new EngineError('不支持的操作类型。', 400);
      }
      if (!wasOver && room.game.isGameOver) {
        statsEvents.push({ type: 'game_finished', winner: room.game.winner });
        matchRecord = buildMatchRecord(room);
      }
    } catch (error) {
      if (error instanceof EngineError) throw new RequestError(error.status, error.message);
      throw error;
    }
  } else {
    throw new RequestError(405, '请求方式无效。');
  }

  room.revision += 1;
  room.touched = Date.now();
  return { status: 200, body: { room: buildView(room, member, publicOrigin) }, statsEvents, matchRecord };
}
