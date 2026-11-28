import {
  BLACK,
  BOARD_SIZE,
  COL_LABELS,
  EMPTY,
  WHITE,
  applyMove,
  applyResign,
  applyUndo,
  boardFromMoves,
  checkRenjuForbidden,
  coordLabel,
  createGame,
} from './engine/game.mjs';
import { chooseAiMove } from './engine/ai.mjs';
import { generateQrSvg } from './qr.mjs';

const appEl = document.querySelector('#app');
const modalEl = document.querySelector('#modal');
const toastEl = document.querySelector('#toast');
const topbarRoomBtn = document.querySelector('#topbar-room-btn');
const soundBtn = document.querySelector('#sound-btn');
const statsBtn = document.querySelector('#stats-btn');
const rulesBtn = document.querySelector('#rules-btn');
const themeBtn = document.querySelector('#theme-btn');
const brandHomeBtn = document.querySelector('#brand-home');

const ROOM_SERVER = document.querySelector('meta[name="room-server"]')?.content?.trim() || '';
const SESSION_KEY = 'gomoku.online.session';
const VISITOR_KEY = 'gomoku.visitor.id';
const NICK_KEY = 'gomoku.nickname';
const THEME_KEY = 'play-hub-theme';
const ROOM_CODE_RE = /^[A-HJ-NP-Z2-9]{6}$/;

const STAR_POINTS = [[3, 3], [3, 11], [7, 7], [11, 3], [11, 11]];
const AI_LABELS = { easy: '入门 AI', medium: '进阶 AI', hard: '棋圣 AI' };

const esc = value =>
  String(value ?? '').replace(/[&<>"']/g, ch => ({
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&#39;',
  })[ch]);

const normalizeCode = raw => String(raw ?? '').trim().toUpperCase();

const state = {
  screen: 'home', // 'home' | 'lobby' | 'game'
  playMode: 'online', // 'online' | 'ai' | 'local'
  onlineAvailable: null,
  serverError: '',
  room: null,
  token: '',
  requestedRoom: '',
  nickname: loadString(NICK_KEY, ''),
  createRule: 'standard',
  createColor: 'black',
  // Local / AI game state
  localGame: null,
  aiDifficulty: 'medium',
  aiHumanColor: BLACK,
  aiRule: 'standard',
  aiThinking: false,
  // Board UX preferences
  showNumbers: false,
  confirmTap: window.matchMedia('(pointer: coarse)').matches, // Anti-misclick on touchscreens by default
  pendingSpot: null, // { r, c }
  hoverSpot: null,
  soundEnabled: true,
  lastMoveCount: 0,
  // Network
  sending: false,
  disconnected: false,
  pollTimer: null,
  // Replay modal state
  activeMatch: null,
  replayStep: 0,
  replayTimer: null,
};

function loadString(key, fallback = '') {
  try { return localStorage.getItem(key) ?? fallback; } catch { return fallback; }
}
function saveString(key, value) {
  try { localStorage.setItem(key, value); } catch {}
}
function readSession() {
  try { return JSON.parse(localStorage.getItem(SESSION_KEY) || 'null'); } catch { return null; }
}
function getRoomToken(code) { return loadString(`${SESSION_KEY}.${code}`, ''); }
function saveRoomSession(code, token) {
  saveString(SESSION_KEY, JSON.stringify({ id: code }));
  saveString(`${SESSION_KEY}.${code}`, token);
}
function clearRoomSession() {
  try { localStorage.removeItem(SESSION_KEY); } catch {}
}
function getVisitorId() {
  let id = loadString(VISITOR_KEY, '');
  if (!id) {
    const bytes = crypto.getRandomValues(new Uint8Array(12));
    id = Array.from(bytes, b => b.toString(16).padStart(2, '0')).join('');
    saveString(VISITOR_KEY, id);
  }
  return id;
}

let toastTimer = null;
function showToast(text, isError = false) {
  clearTimeout(toastTimer);
  toastEl.textContent = text;
  toastEl.classList.toggle('error', isError);
  toastEl.hidden = false;
  toastTimer = setTimeout(() => { toastEl.hidden = true; }, isError ? 3400 : 2200);
}

// --- Synthesized Wooden Stone Click Sound (Zero External Audio) ---
let audioCtx = null;
function playStoneSound(isWin = false) {
  if (!state.soundEnabled) return;
  try {
    const Ctx = window.AudioContext || window.webkitAudioContext;
    if (!Ctx) return;
    if (!audioCtx) audioCtx = new Ctx();
    if (audioCtx.state === 'suspended') void audioCtx.resume();
    const now = audioCtx.currentTime;

    const osc = audioCtx.createOscillator();
    const gain = audioCtx.createGain();
    osc.type = isWin ? 'triangle' : 'sine';
    osc.frequency.setValueAtTime(isWin ? 520 : 320, now);
    osc.frequency.exponentialRampToValueAtTime(isWin ? 780 : 120, now + (isWin ? 0.18 : 0.055));
    gain.gain.setValueAtTime(isWin ? 0.16 : 0.2, now);
    gain.gain.exponentialRampToValueAtTime(0.001, now + (isWin ? 0.22 : 0.065));
    osc.connect(gain);
    gain.connect(audioCtx.destination);
    osc.start(now);
    osc.stop(now + (isWin ? 0.24 : 0.07));
  } catch {}
}

function updateSoundBtn() {
  soundBtn.textContent = state.soundEnabled ? '音效:开' : '音效:关';
  soundBtn.setAttribute('aria-pressed', String(state.soundEnabled));
}
soundBtn.addEventListener('click', () => {
  state.soundEnabled = !state.soundEnabled;
  updateSoundBtn();
  if (state.soundEnabled) playStoneSound(false);
});
updateSoundBtn();

// --- Theme Sync ---
const systemDark = window.matchMedia('(prefers-color-scheme: dark)');
function isDarkTheme() {
  const explicit = document.documentElement.dataset.theme;
  if (explicit === 'dark') return true;
  if (explicit === 'light') return false;
  return systemDark.matches;
}
function updateThemeButton() {
  const dark = isDarkTheme();
  themeBtn.textContent = dark ? '浅色' : '深色';
  themeBtn.setAttribute('aria-pressed', String(dark));
}
themeBtn.addEventListener('click', () => {
  const next = isDarkTheme() ? 'light' : 'dark';
  document.documentElement.dataset.theme = next;
  saveString(THEME_KEY, next);
  updateThemeButton();
});
systemDark.addEventListener('change', updateThemeButton);
updateThemeButton();

// --- API ---
function apiOrigin() { return ROOM_SERVER || location.origin; }

async function apiRequest(path, body = null, seatToken = '') {
  const response = await fetch(new URL(path, apiOrigin()), {
    method: body ? 'POST' : 'GET',
    headers: {
      ...(body ? { 'Content-Type': 'application/json', 'X-Visitor-Id': getVisitorId() } : {}),
      ...(seatToken ? { Authorization: 'Bearer ' + seatToken } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
    cache: 'no-store',
    signal: AbortSignal.timeout(7000),
  });
  if (!response.headers.get('content-type')?.includes('application/json')) {
    throw new Error('联机服务尚未启动。');
  }
  const data = await response.json();
  if (!response.ok) {
    const err = new Error(data.error || '请求失败，请重试。');
    err.status = response.status;
    throw err;
  }
  return data;
}

async function checkServerHealth() {
  try {
    const data = await apiRequest('/api/health');
    state.onlineAvailable = Boolean(data?.online);
    state.serverError = '';
  } catch {
    state.onlineAvailable = false;
    state.serverError = ROOM_SERVER
      ? '公网联机服务器暂时无法连通，请稍后重试。'
      : '当前为纯静态页面，尚未配置公网联机房间服务。';
  }
}

function inviteUrl(room = state.room) {
  if (!room) return '';
  const base = room.publicOrigin || (location.origin + location.pathname);
  const url = new URL(base);
  url.search = '';
  url.hash = '';
  url.searchParams.set('room', room.id);
  return url.href;
}

function setUrlRoom(code) {
  const url = new URL(location.href);
  if (code) url.searchParams.set('room', code);
  else url.searchParams.delete('room');
  history.replaceState(null, '', url);
}

function stopPolling() { clearTimeout(state.pollTimer); state.pollTimer = null; }
function schedulePoll() {
  stopPolling();
  if (!state.room) return;
  state.pollTimer = setTimeout(pollRoom, document.hidden ? 4500 : 1050);
}

function currentGame() {
  return state.playMode === 'online' ? state.room?.state : state.localGame;
}

function canUserActOnBoard() {
  const g = currentGame();
  if (!g || g.isGameOver || state.sending || state.aiThinking) return false;
  if (state.playMode === 'online') {
    return state.room?.yourColor === g.turn;
  }
  if (state.playMode === 'ai') {
    return g.turn === state.aiHumanColor;
  }
  return true; // local 2p
}

function applyRoomSnapshot(nextRoom) {
  if (!nextRoom) return;
  if (state.room && state.room.id === nextRoom.id && state.room.revision >= nextRoom.revision) return;
  const prevMoves = state.room?.state?.moves?.length ?? 0;
  const nextMoves = nextRoom.state?.moves?.length ?? 0;

  state.room = nextRoom;
  state.playMode = 'online';
  state.screen = nextRoom.state ? 'game' : 'lobby';
  if (nextMoves !== prevMoves) {
    state.pendingSpot = null;
    if (nextMoves > prevMoves) {
      playStoneSound(Boolean(nextRoom.state?.isGameOver));
    }
  }
  render();
}

async function pollRoom() {
  const current = state.room;
  if (!current) return;
  try {
    const data = await apiRequest(`/api/rooms/${current.id}?since=${current.revision}`, null, state.token);
    if (state.room?.id !== current.id) return;
    if (state.disconnected) { state.disconnected = false; render(); }
    if (data.room) applyRoomSnapshot(data.room);
  } catch (err) {
    if (state.room?.id !== current.id) return;
    if (err.status === 404 || err.status === 401) {
      stopPolling();
      state.room = null;
      state.token = '';
      state.screen = 'home';
      setUrlRoom('');
      showToast(err.message || '房间已失效。', true);
      render();
      return;
    }
    if (!state.disconnected) { state.disconnected = true; render(); }
  } finally {
    if (state.room) schedulePoll();
  }
}

async function postRoom(endpoint, body = {}) {
  if (!state.room || state.sending) return;
  state.sending = true;
  render();
  try {
    const data = await apiRequest(`/api/rooms/${state.room.id}/${endpoint}`, body, state.token);
    if (data.left) {
      stopPolling();
      state.room = null;
      state.token = '';
      state.screen = 'home';
      clearRoomSession();
      setUrlRoom('');
      showToast('已退出房间。');
      return;
    }
    if (data.room) applyRoomSnapshot(data.room);
  } catch (err) {
    showToast(err.message || '操作失败，请重试。', true);
    if (err.status === 409) void pollRoom();
  } finally {
    state.sending = false;
    render();
  }
}

async function tryResumeRoom(code) {
  const normalized = normalizeCode(code);
  if (!ROOM_CODE_RE.test(normalized)) return false;
  const savedToken = getRoomToken(normalized);
  if (!savedToken) return false;
  try {
    const data = await apiRequest(`/api/rooms/${normalized}`, null, savedToken);
    if (data.room) {
      state.token = savedToken;
      state.requestedRoom = '';
      setUrlRoom(data.room.id);
      applyRoomSnapshot(data.room);
      schedulePoll();
      return true;
    }
  } catch {
    return false;
  }
  return false;
}

async function copyText(text, okMessage = '已复制到剪贴板') {
  try {
    await navigator.clipboard.writeText(text);
    showToast(okMessage);
  } catch {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.select();
    try { document.execCommand('copy'); showToast(okMessage); }
    catch { showToast('请手动长按复制。', true); }
    ta.remove();
  }
}

// --- Canvas Board Renderer (Shared for Live Game & Historical Replay!) ---
function computeBoardMetrics(cssSize) {
  const pad = Math.round(cssSize * 0.068);
  const gridSpan = cssSize - pad * 2;
  const step = gridSpan / (BOARD_SIZE - 1);
  return { pad, step, cssSize };
}

function drawGomokuBoard(canvas, {
  moves = [],
  winningLine = null,
  showNumbers = false,
  previewSpot = null,
  previewColor = BLACK,
  hoverSpot = null,
}) {
  if (!canvas) return;
  const rect = canvas.getBoundingClientRect();
  const cssSize = Math.max(260, Math.round(rect.width || 440));
  const dpr = Math.min(2.5, window.devicePixelRatio || 1);
  const pixelSize = Math.round(cssSize * dpr);
  if (canvas.width !== pixelSize || canvas.height !== pixelSize) {
    canvas.width = pixelSize;
    canvas.height = pixelSize;
  }

  const ctx = canvas.getContext('2d');
  ctx.save();
  ctx.scale(dpr, dpr);

  const { pad, step } = computeBoardMetrics(cssSize);

  // 1. Warm Kaye/Walnut Wood Backdrop
  const bg = ctx.createLinearGradient(0, 0, cssSize, cssSize);
  bg.addColorStop(0, '#e4be7e');
  bg.addColorStop(0.5, '#d8ab64');
  bg.addColorStop(1, '#c8954d');
  ctx.fillStyle = bg;
  ctx.fillRect(0, 0, cssSize, cssSize);

  // Subtle wood grain lines
  ctx.strokeStyle = 'rgba(110, 68, 22, 0.07)';
  ctx.lineWidth = 1;
  for (let y = 6; y < cssSize; y += 11) {
    ctx.beginPath();
    ctx.moveTo(0, y);
    ctx.bezierCurveTo(cssSize * 0.33, y + 2, cssSize * 0.66, y - 2, cssSize, y);
    ctx.stroke();
  }

  // 2. Grid lines
  ctx.strokeStyle = '#5a3d1c';
  ctx.lineWidth = 1;
  for (let i = 0; i < BOARD_SIZE; i++) {
    const pos = Math.round(pad + i * step) + 0.5;
    ctx.beginPath();
    ctx.moveTo(pad, pos);
    ctx.lineTo(cssSize - pad, pos);
    ctx.stroke();
    ctx.beginPath();
    ctx.moveTo(pos, pad);
    ctx.lineTo(pos, cssSize - pad);
    ctx.stroke();
  }
  // Outer thick border
  ctx.lineWidth = 2;
  ctx.strokeRect(pad, pad, step * (BOARD_SIZE - 1), step * (BOARD_SIZE - 1));

  // 3. Coordinates (A-O, 15-1)
  const fontSize = Math.max(9, Math.round(step * 0.34));
  ctx.fillStyle = 'rgba(72, 46, 18, 0.78)';
  ctx.font = `600 ${fontSize}px system-ui, sans-serif`;
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  for (let i = 0; i < BOARD_SIZE; i++) {
    const x = pad + i * step;
    const y = pad + i * step;
    ctx.fillText(COL_LABELS[i], x, pad * 0.44);
    ctx.fillText(String(BOARD_SIZE - i), pad * 0.44, y);
  }

  // 4. Star points (Tengen + 4 corners)
  ctx.fillStyle = '#472e13';
  const starR = Math.max(2.6, step * 0.11);
  for (const [sr, sc] of STAR_POINTS) {
    ctx.beginPath();
    ctx.arc(pad + sc * step, pad + sr * step, starR, 0, Math.PI * 2);
    ctx.fill();
  }

  // 5. Hover / Preview ghost stone
  const stoneR = step * 0.435;
  const ghost = previewSpot || hoverSpot;
  if (ghost) {
    const gx = pad + ghost.c * step;
    const gy = pad + ghost.r * step;
    ctx.save();
    ctx.globalAlpha = previewSpot ? 0.72 : 0.35;
    ctx.fillStyle = previewColor === BLACK ? '#18181b' : '#ffffff';
    ctx.beginPath();
    ctx.arc(gx, gy, stoneR, 0, Math.PI * 2);
    ctx.fill();
    if (previewSpot) {
      ctx.globalAlpha = 1;
      ctx.strokeStyle = '#ef4444';
      ctx.lineWidth = 2.2;
      ctx.setLineDash([4, 3]);
      ctx.beginPath();
      ctx.arc(gx, gy, stoneR + 2.5, 0, Math.PI * 2);
      ctx.stroke();
    }
    ctx.restore();
  }

  // 6. Placed stones
  const lastIdx = moves.length - 1;
  const winSet = new Set((winningLine || []).map(([r, c]) => `${r},${c}`));

  for (let i = 0; i < moves.length; i++) {
    const m = moves[i];
    const x = pad + m.c * step;
    const y = pad + m.r * step;

    // Shadow
    ctx.save();
    ctx.fillStyle = 'rgba(0, 0, 0, 0.28)';
    ctx.beginPath();
    ctx.arc(x + 1.5, y + 2, stoneR, 0, Math.PI * 2);
    ctx.fill();

    // 3D radial gradient stone
    const grad = ctx.createRadialGradient(
      x - stoneR * 0.32,
      y - stoneR * 0.32,
      stoneR * 0.08,
      x,
      y,
      stoneR,
    );
    if (m.color === BLACK) {
      grad.addColorStop(0, '#5a5a66');
      grad.addColorStop(0.38, '#232329');
      grad.addColorStop(1, '#09090b');
    } else {
      grad.addColorStop(0, '#ffffff');
      grad.addColorStop(0.68, '#ececf0');
      grad.addColorStop(1, '#c5c7d0');
    }
    ctx.fillStyle = grad;
    ctx.beginPath();
    ctx.arc(x, y, stoneR, 0, Math.PI * 2);
    ctx.fill();
    if (m.color === WHITE) {
      ctx.strokeStyle = 'rgba(60, 60, 75, 0.32)';
      ctx.lineWidth = 0.8;
      ctx.stroke();
    }
    ctx.restore();

    // Winning five-in-a-row ring
    if (winSet.has(`${m.r},${m.c}`)) {
      ctx.strokeStyle = '#f59e0b';
      ctx.lineWidth = 2.8;
      ctx.beginPath();
      ctx.arc(x, y, stoneR + 1.2, 0, Math.PI * 2);
      ctx.stroke();
    }

    // Move numbers or last-move red marker
    if (showNumbers) {
      ctx.fillStyle = i === lastIdx ? '#ef4444' : (m.color === BLACK ? '#f5f5f7' : '#18181b');
      ctx.font = `700 ${Math.max(8, Math.round(step * 0.36))}px system-ui, sans-serif`;
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText(String(i + 1), x, y + 0.5);
    } else if (i === lastIdx) {
      ctx.fillStyle = '#ef4444';
      ctx.beginPath();
      ctx.arc(x, y, Math.max(3, stoneR * 0.25), 0, Math.PI * 2);
      ctx.fill();
    }
  }

  ctx.restore();
}

function pointerToCell(canvas, clientX, clientY) {
  const rect = canvas.getBoundingClientRect();
  const x = clientX - rect.left;
  const y = clientY - rect.top;
  const { pad, step } = computeBoardMetrics(rect.width);
  const c = Math.round((x - pad) / step);
  const r = Math.round((y - pad) / step);
  if (r < 0 || r >= BOARD_SIZE || c < 0 || c >= BOARD_SIZE) return null;
  const cx = pad + c * step;
  const cy = pad + r * step;
  if (Math.hypot(x - cx, y - cy) > step * 0.48) return null;
  return { r, c };
}

// --- Local & AI Game Logic ---
function startLocalOrAi(mode) {
  stopPolling();
  state.room = null;
  state.playMode = mode;
  state.screen = 'game';
  state.pendingSpot = null;
  state.hoverSpot = null;
  state.aiThinking = false;

  const myName = state.nickname.trim() || '棋友';
  const blackPlayer =
    mode === 'ai'
      ? (state.aiHumanColor === BLACK ? { id: 'human', name: myName } : { id: 'ai', name: AI_LABELS[state.aiDifficulty] })
      : { id: 'p1', name: '黑方棋手' };
  const whitePlayer =
    mode === 'ai'
      ? (state.aiHumanColor === WHITE ? { id: 'human', name: myName } : { id: 'ai', name: AI_LABELS[state.aiDifficulty] })
      : { id: 'p2', name: '白方棋手' };

  state.localGame = createGame({
    blackPlayer,
    whitePlayer,
    rule: state.aiRule,
    mode,
    aiDifficulty: mode === 'ai' ? state.aiDifficulty : null,
  });

  if (state.onlineAvailable) {
    void apiRequest('/api/stats/offline', { mode }).catch(() => {});
  }

  render();
  maybeTriggerAiTurn();
}

function maybeTriggerAiTurn() {
  if (state.playMode !== 'ai') return;
  const g = state.localGame;
  if (!g || g.isGameOver || g.turn === state.aiHumanColor) return;
  state.aiThinking = true;
  render();
  setTimeout(() => {
    if (state.playMode !== 'ai' || !state.localGame || state.localGame.isGameOver) {
      state.aiThinking = false;
      return;
    }
    const move = chooseAiMove(state.localGame, state.aiDifficulty);
    state.aiThinking = false;
    if (move) {
      try {
        state.localGame = applyMove(state.localGame, move.r, move.c, state.localGame.turn);
        playStoneSound(state.localGame.isGameOver);
      } catch (err) {
        showToast(err.message, true);
      }
    }
    render();
  }, 240);
}

async function submitBoardMove(r, c) {
  const g = currentGame();
  if (!g || g.isGameOver) return;
  const board = boardFromMoves(g.moves);
  if (board[r][c] !== EMPTY) {
    showToast('此处已有棋子。', true);
    return;
  }
  if (g.rule === 'renju' && g.turn === BLACK) {
    const forbidden = checkRenjuForbidden(board, r, c);
    if (forbidden) {
      showToast(`黑棋禁手：${forbidden}`, true);
      return;
    }
  }

  state.pendingSpot = null;

  if (state.playMode === 'online') {
    await postRoom('action', { action: { type: 'MOVE', r, c } });
    return;
  }

  try {
    state.localGame = applyMove(state.localGame, r, c, state.localGame.turn);
    playStoneSound(state.localGame.isGameOver);
    render();
    maybeTriggerAiTurn();
  } catch (err) {
    showToast(err.message || '落子失败', true);
  }
}

// --- Modals (Invite, Rules, Stats + Historical Replay) ---
function stopReplayTimer() {
  clearInterval(state.replayTimer);
  state.replayTimer = null;
}

function openInviteModal() {
  if (!state.room) return;
  const url = inviteUrl();
  const qr = generateQrSvg(url);
  modalEl.innerHTML = `
    <div class="modal-header">
      <h2 id="modal-title">邀请好友对战或观战</h2>
      <button type="button" class="btn btn-sm" data-modal-close>关闭</button>
    </div>
    <div class="form-stack">
      <div class="room-code-box">
        <div>
          <div class="muted small">6 位房间号</div>
          <div class="room-code-value">${esc(state.room.id)}</div>
        </div>
        <button type="button" class="btn btn-sm" data-copy-code="${esc(state.room.id)}">复制号码</button>
      </div>
      ${qr ? `<div class="qr-wrap">${qr}<span class="muted small">微信扫码即可进入房间（前 2 人对弈，其余自动观战）</span></div>` : ''}
      <div class="field">
        <label>邀请链接</label>
        <input class="input" type="url" readonly value="${esc(url)}">
      </div>
      <button type="button" class="btn btn-primary btn-block" data-copy-url="${esc(url)}">复制邀请链接发到微信群</button>
    </div>
  `;
  modalEl.showModal();
}

function openRulesModal() {
  modalEl.innerHTML = `
    <div class="modal-header">
      <h2 id="modal-title">五子棋规则说明</h2>
      <button type="button" class="btn btn-sm" data-modal-close>关闭</button>
    </div>
    <div class="rules-section">
      <h3>基本规则（15×15 标准棋盘）</h3>
      <div class="muted small">
        • <strong>黑先白后</strong>：双方轮流在纵横线交叉点落子，率先在横、竖、斜任意方向连成 <strong>5 子</strong> 者获胜。<br>
        • <strong>标准无禁手（默认）</strong>：黑白双方均无限制，连成 5 子或以上即判胜。<br>
        • <strong>黑棋禁手（Renju，可选）</strong>：为平衡黑棋先手优势，黑棋不得落下<strong>长连（6 子及以上）、四四或三三禁手</strong>（若同时形成精准五连则优先判胜）；白棋无禁手。<br>
        • <strong>在线观战 & 复盘</strong>：每个联机房间支持 2 名对弈者 + 最多 10 名微信好友实时观战；每局完赛棋谱自动归档至「战绩 → 对局记录」，随时可逐步回放！
      </div>
    </div>
  `;
  modalEl.showModal();
}

function formatDuration(sec) {
  if (!sec || sec < 1) return '';
  if (sec < 60) return `${sec} 秒`;
  const m = Math.floor(sec / 60);
  const s = sec % 60;
  return s ? `${m} 分 ${s} 秒` : `${m} 分钟`;
}

function buildRecordCopyText(m) {
  const winText = m.winner === BLACK ? `黑方「${m.blackName}」胜` : m.winner === WHITE ? `白方「${m.whiteName}」胜` : '和棋';
  const movesStr = (m.moves || []).map((mv, i) => `${i + 1}.${mv.coord}`).join(' ');
  return [
    `【五子棋棋谱】${m.timeText} · ${m.rule === 'renju' ? '黑棋禁手' : '标准无禁手'}`,
    `黑方：${m.blackName} vs 白方：${m.whiteName}`,
    `结果：${winText}（共 ${m.moveCount} 手）`,
    movesStr ? `棋谱：${movesStr}` : '',
  ].filter(Boolean).join('\n');
}

function renderModalTabs(activeTab) {
  return `
    <div class="modal-tabs" role="tablist">
      <button type="button" class="modal-tab ${activeTab === 'stats' ? 'active' : ''}" data-modal-tab="stats">数据统计</button>
      <button type="button" class="modal-tab ${activeTab === 'history' ? 'active' : ''}" data-modal-tab="history">对局棋谱</button>
    </div>
  `;
}

function renderStatsContent(report) {
  const t = report.totals || {};
  const today = report.today || {};
  const decided = (t.blackWins || 0) + (t.whiteWins || 0);
  const blackRate = decided > 0 ? Math.round(((t.blackWins || 0) / decided) * 100) : null;

  const recent14 = (report.daily || []).slice(0, 14).reverse();
  const maxGames = Math.max(1, ...recent14.map(d => d.gamesStarted || 0));
  const barsHtml = recent14
    .map(d => {
      const val = d.gamesStarted || 0;
      const pct = val > 0 ? Math.max(12, Math.round((val / maxGames) * 100)) : 0;
      return `
        <div class="bar-col" title="${esc(d.date)}：${val} 盘，${d.uniquePlayers} 人">
          <div class="bar-fill ${val === 0 ? 'zero' : ''}" style="height: ${val === 0 ? 4 : Math.round(pct * 0.78)}px;"></div>
          <span class="bar-day">${esc(d.date.slice(8))}</span>
        </div>
      `;
    })
    .join('');

  const tableRows = (report.daily || [])
    .filter((d, idx) => idx < 7 || d.gamesStarted > 0 || d.roomsCreated > 0 || d.uniquePlayers > 0)
    .map(d => {
      const modeDetail = `${d.onlineGamesStarted}/${d.aiGamesStarted}/${d.localGamesStarted}`;
      return `
        <tr>
          <td><strong>${esc(d.date)}</strong>${d.date === report.todayDate ? ' <span class="tag amber">今日</span>' : ''}</td>
          <td>${d.uniquePlayers}</td>
          <td><strong>${d.gamesStarted}</strong> <span class="muted small">(${modeDetail})</span></td>
          <td>${d.roomsCreated}</td>
          <td>${d.gamesFinished} <span class="muted small">(${d.blackWins}黑/${d.whiteWins}白/${d.draws}和)</span></td>
        </tr>
      `;
    })
    .join('');

  return `
    <div class="stats-kpi-grid">
      <div class="kpi-card">
        <span class="kpi-label">独立使用人数（今日 / 累积）</span>
        <div class="kpi-main">${today.uniquePlayers ?? 0} / ${t.uniquePlayers ?? 0}</div>
        <span class="kpi-sub">累积联机入座 ${t.playerJoins ?? 0} 人次</span>
      </div>
      <div class="kpi-card">
        <span class="kpi-label">开局盘数（今日 / 累积）</span>
        <div class="kpi-main">${today.gamesStarted ?? 0} / ${t.gamesStarted ?? 0}</div>
        <span class="kpi-sub">联机 ${t.onlineGamesStarted ?? 0} · 人机 ${t.aiGamesStarted ?? 0} · 同屏 ${t.localGamesStarted ?? 0}</span>
      </div>
      <div class="kpi-card">
        <span class="kpi-label">联机建房数（今日 / 累积）</span>
        <div class="kpi-main">${today.roomsCreated ?? 0} / ${t.roomsCreated ?? 0}</div>
        <span class="kpi-sub">支持好友观战</span>
      </div>
      <div class="kpi-card">
        <span class="kpi-label">联机完赛与黑白胜率</span>
        <div class="kpi-main">${t.gamesFinished ?? 0} 盘</div>
        <span class="kpi-sub">${blackRate !== null ? `黑胜 ${t.blackWins} (${blackRate}%) · 白胜 ${t.whiteWins} · 和 ${t.draws}` : '暂无联机完赛记录'}</span>
      </div>
    </div>
    <div class="rules-section">
      <h3>近 14 天每日开局盘数趋势</h3>
      <div class="stats-bars">${barsHtml}</div>
    </div>
    <div class="rules-section" style="margin-bottom: 0;">
      <h3>每日明细（北京时间 · 盘数括号内为 联机/人机/同屏）</h3>
      <div class="table-scroll">
        <table class="history-table" style="min-width: 450px;">
          <thead><tr><th>日期</th><th>独立人数</th><th>开局盘数</th><th>建房数</th><th>完赛 (黑/白/和)</th></tr></thead>
          <tbody>${tableRows}</tbody>
        </table>
      </div>
    </div>
  `;
}

function renderMatchListContent(data) {
  if (!data.matches || data.matches.length === 0) {
    return `<div class="banner"><span>暂无已完赛的联机棋谱记录。完成一盘在线对弈后会自动永久归档，支持逐步复盘回放！</span></div>`;
  }
  return `
    <div class="muted small" style="margin-bottom: 0.65rem;">共归档 <strong>${data.total}</strong> 盘完整棋谱，点击任意一盘即可在棋盘上逐步复盘回放：</div>
    <div class="match-list">
      ${data.matches
        .map(m => {
          const winTag =
            m.winner === BLACK
              ? '<span class="tag amber">黑胜</span>'
              : m.winner === WHITE
                ? '<span class="tag jade">白胜</span>'
                : '<span class="tag">和棋</span>';
          return `
            <button type="button" class="match-item" data-match-id="${esc(m.id)}">
              <div class="match-item-head">
                <strong><i class="stone-dot black"></i> ${esc(m.blackName)} vs <i class="stone-dot white"></i> ${esc(m.whiteName)}</strong>
                <div class="btn-row">${winTag}<span class="tag">${m.moveCount} 手</span></div>
              </div>
              <div class="muted small">${esc(m.timeText)} · ${m.rule === 'renju' ? '黑棋禁手' : '标准无禁手'} · 房间 ${esc(m.roomId)}</div>
            </button>
          `;
        })
        .join('')}
    </div>
  `;
}

function drawReplayBoard() {
  const m = state.activeMatch;
  if (!m) return;
  const canvas = document.querySelector('#replay-board');
  const sliced = (m.moves || []).slice(0, state.replayStep);
  const showWin = state.replayStep >= (m.moves?.length ?? 0);
  drawGomokuBoard(canvas, {
    moves: sliced,
    winningLine: showWin ? m.winningLine : null,
    showNumbers: true,
  });
  const label = document.querySelector('#replay-step-label');
  const slider = document.querySelector('#replay-slider');
  const playBtn = document.querySelector('#replay-play-btn');
  const lastMove = sliced[sliced.length - 1];
  if (label) {
    label.textContent = lastMove
      ? `第 ${state.replayStep} / ${m.moves.length} 手 · ${lastMove.color === BLACK ? '黑' : '白'} ${lastMove.coord}`
      : `第 0 / ${m.moves.length} 手（开局）`;
  }
  if (slider) slider.value = String(state.replayStep);
  if (playBtn) playBtn.textContent = state.replayTimer ? '⏸ 暂停' : '▶ 播放';
}

function renderMatchReplayModal(m) {
  const winText = m.winner === BLACK ? `黑方「${m.blackName}」获胜` : m.winner === WHITE ? `白方「${m.whiteName}」获胜` : '双方和棋';
  const dur = formatDuration(m.durationSec);
  const movesHtml = (m.moves || [])
    .map((mv, i) => `<button type="button" class="move-chip" data-replay-jump="${i + 1}">${i + 1}.${mv.coord}</button>`)
    .join('');

  modalEl.innerHTML = `
    <div class="modal-header">
      <h2 id="modal-title">棋谱逐步复盘</h2>
      <button type="button" class="btn btn-sm" data-modal-close>关闭</button>
    </div>
    <div class="btn-row" style="justify-content: space-between; margin-bottom: 0.75rem;">
      <button type="button" class="btn btn-sm" data-modal-tab="history">← 返回棋谱列表</button>
      <button type="button" class="btn btn-sm btn-primary" data-copy-match>复制棋谱战报</button>
    </div>
    <div class="banner amber" style="margin-bottom: 0.85rem;">
      <div>
        <strong>${esc(winText)}</strong>（<i class="stone-dot black"></i> ${esc(m.blackName)} vs <i class="stone-dot white"></i> ${esc(m.whiteName)}）
        <div class="small muted">${esc(m.timeText)}${dur ? ` · 用时 ${dur}` : ''} · 共 ${m.moveCount} 手 · ${m.rule === 'renju' ? '黑棋禁手' : '标准无禁手'}</div>
      </div>
    </div>
    <div class="replay-wrap">
      <canvas id="replay-board" class="replay-canvas"></canvas>
      <div class="replay-controls">
        <div style="display:flex; justify-content:space-between; align-items:center;">
          <strong id="replay-step-label" class="small"></strong>
          <span class="muted small">点击下方着法可直达该手</span>
        </div>
        <input id="replay-slider" class="replay-slider" type="range" min="0" max="${m.moves.length}" value="${state.replayStep}">
        <div class="btn-row" style="justify-content: center;">
          <button type="button" class="btn btn-sm" data-replay="first">⏮ 开局</button>
          <button type="button" class="btn btn-sm" data-replay="prev">◀ 上手</button>
          <button type="button" class="btn btn-sm btn-primary" id="replay-play-btn" data-replay="toggle">▶ 播放</button>
          <button type="button" class="btn btn-sm" data-replay="next">▶ 下手</button>
          <button type="button" class="btn btn-sm" data-replay="last">⏭ 终局</button>
        </div>
      </div>
    </div>
    <div class="rules-section" style="margin-top: 0.9rem; margin-bottom: 0;">
      <h3>完整着法记录</h3>
      <div class="move-log">${movesHtml}</div>
    </div>
  `;
  requestAnimationFrame(drawReplayBoard);
}

async function openStatsModal(tab = 'stats') {
  stopReplayTimer();
  state.activeMatch = null;
  modalEl.innerHTML = `
    <div class="modal-header">
      <h2 id="modal-title">五子棋战绩与棋谱</h2>
      <button type="button" class="btn btn-sm" data-modal-close>关闭</button>
    </div>
    ${renderModalTabs(tab)}
    <p class="muted">正在加载数据…</p>
  `;
  if (!modalEl.open) modalEl.showModal();
  try {
    if (tab === 'history') {
      const data = await apiRequest('/api/matches?limit=30');
      modalEl.innerHTML = `
        <div class="modal-header">
          <h2 id="modal-title">五子棋战绩与棋谱</h2>
          <div class="btn-row">
            <button type="button" class="btn btn-sm" data-modal-tab="history">刷新</button>
            <button type="button" class="btn btn-sm" data-modal-close>关闭</button>
          </div>
        </div>
        ${renderModalTabs('history')}
        ${renderMatchListContent(data)}
      `;
    } else {
      const report = await apiRequest('/api/stats?days=30');
      modalEl.innerHTML = `
        <div class="modal-header">
          <h2 id="modal-title">五子棋战绩与棋谱</h2>
          <div class="btn-row">
            <button type="button" class="btn btn-sm" data-modal-tab="stats">刷新</button>
            <button type="button" class="btn btn-sm" data-modal-close>关闭</button>
          </div>
        </div>
        ${renderModalTabs('stats')}
        ${renderStatsContent(report)}
      `;
    }
  } catch (err) {
    modalEl.innerHTML = `
      <div class="modal-header">
        <h2 id="modal-title">五子棋战绩与棋谱</h2>
        <button type="button" class="btn btn-sm" data-modal-close>关闭</button>
      </div>
      ${renderModalTabs(tab)}
      <div class="banner crimson"><span>${esc(err.message || '暂时无法获取数据。')}</span></div>
    `;
  }
}

async function openMatchDetail(matchId) {
  stopReplayTimer();
  modalEl.innerHTML = `
    <div class="modal-header">
      <h2 id="modal-title">棋谱逐步复盘</h2>
      <button type="button" class="btn btn-sm" data-modal-close>关闭</button>
    </div>
    <p class="muted">正在加载完整棋谱…</p>
  `;
  if (!modalEl.open) modalEl.showModal();
  try {
    const data = await apiRequest('/api/matches/' + encodeURIComponent(matchId));
    state.activeMatch = data.match;
    state.replayStep = data.match.moves?.length ?? 0;
    renderMatchReplayModal(data.match);
  } catch (err) {
    modalEl.innerHTML = `
      <div class="modal-header">
        <h2 id="modal-title">棋谱逐步复盘</h2>
        <button type="button" class="btn btn-sm" data-modal-close>关闭</button>
      </div>
      <div class="banner crimson"><span>${esc(err.message || '加载棋谱失败。')}</span></div>
      <div style="margin-top:0.8rem;"><button type="button" class="btn btn-sm" data-modal-tab="history">← 返回棋谱列表</button></div>
    `;
  }
}

// --- Screen Renderers ---
function renderTopbar() {
  if (state.room) {
    topbarRoomBtn.hidden = false;
    topbarRoomBtn.textContent = `房间 ${state.room.id}`;
  } else {
    topbarRoomBtn.hidden = true;
  }
}

function renderHome() {
  const lastSession = readSession();
  const isLocalStatic =
    ['127.0.0.1', 'localhost'].includes(location.hostname) && location.port === '8765';
  const prefilledCode = state.requestedRoom || '';

  let serverBanner = '';
  if (state.onlineAvailable === false) {
    if (isLocalStatic) {
      serverBanner = `
        <div class="banner amber">
          <span>本地静态预览未包含联机 API，请通过本地联机服务打开（端口 8770）。</span>
          <a class="btn btn-sm btn-primary" href="http://127.0.0.1:8770/${prefilledCode ? '?room=' + prefilledCode : ''}">打开联机大厅</a>
        </div>
      `;
    } else {
      serverBanner = `<div class="banner"><span>${esc(state.serverError)} 你仍可随时畅玩下方的<strong>人机对弈</strong>与<strong>双人同屏</strong>。</span></div>`;
    }
  }

  const resumeBanner =
    state.onlineAvailable && lastSession?.id && getRoomToken(lastSession.id) && !prefilledCode
      ? `
        <div class="banner amber">
          <span>检测到你上次所在的五子棋房间 <strong>${esc(lastSession.id)}</strong></span>
          <button type="button" class="btn btn-sm btn-primary" data-action="resume-room" data-code="${esc(lastSession.id)}">快速回到房间</button>
        </div>
      `
      : '';

  const onlineDisabled = state.onlineAvailable === false ? 'disabled' : '';

  const onlineJoinCard = `
    <section class="card">
      <h2 class="card-title">
        <span>加入好友房间</span>
        <span class="tag amber">对战 / 观战</span>
      </h2>
      <form class="form-stack" id="join-form">
        <div class="field">
          <label for="join-code">6 位房间号</label>
          <input id="join-code" name="room" class="input input-code" type="text" maxlength="6" placeholder="例如 G5K8M2" value="${esc(prefilledCode)}" autocomplete="off" required ${onlineDisabled}>
        </div>
        <div class="field">
          <label for="join-name">你的昵称</label>
          <input id="join-name" name="name" class="input" type="text" maxlength="16" placeholder="输入对弈显示的棋手名" value="${esc(state.nickname)}" autocomplete="nickname" required ${onlineDisabled}>
        </div>
        <button type="submit" class="btn btn-primary btn-block" ${onlineDisabled || state.sending ? 'disabled' : ''}>
          ${state.sending ? '正在进入…' : '加入在线房间'}
        </button>
      </form>
    </section>
  `;

  const onlineCreateCard = `
    <section class="card">
      <h2 class="card-title">
        <span>创建在线对弈房间</span>
        <span class="tag jade">支持扫码观战</span>
      </h2>
      <form class="form-stack" id="create-form">
        <div class="field">
          <label for="create-name">房主昵称</label>
          <input id="create-name" name="name" class="input" type="text" maxlength="16" placeholder="输入你的昵称" value="${esc(state.nickname)}" autocomplete="nickname" required ${onlineDisabled}>
        </div>
        <div class="field">
          <label>执子与规则</label>
          <div class="chip-grid">
            <button type="button" class="chip ${state.createColor === 'black' ? 'on' : ''}" data-action="pick-create-color" data-val="black">执黑先行</button>
            <button type="button" class="chip ${state.createColor === 'white' ? 'on' : ''}" data-action="pick-create-color" data-val="white">执白后行</button>
            <button type="button" class="chip ${state.createRule === 'standard' ? 'on' : ''}" data-action="pick-create-rule" data-val="standard">标准无禁手</button>
            <button type="button" class="chip ${state.createRule === 'renju' ? 'on' : ''}" data-action="pick-create-rule" data-val="renju">黑棋禁手</button>
          </div>
        </div>
        <button type="submit" class="btn btn-primary btn-block" ${onlineDisabled || state.sending ? 'disabled' : ''}>
          ${state.sending ? '正在创建…' : '创建房间并生成邀请码'}
        </button>
      </form>
    </section>
  `;

  appEl.innerHTML = `
    <section class="hero">
      <div class="hero-badge">15×15 CLASSIC · GOMOKU</div>
      <h1>方寸纹枰 · 五子棋</h1>
      <p>支持微信扫码好友联机（含实时观战）、三档 AI 人机博弈、双人同屏对弈，每一盘联机棋谱自动归档并支持逐步复盘回放。</p>
    </section>
    ${serverBanner}
    ${resumeBanner}
    <div class="home-grid">
      ${prefilledCode ? onlineJoinCard + onlineCreateCard : onlineCreateCard + onlineJoinCard}
    </div>
    <section class="card form-stack">
      <h2 class="card-title" style="margin-bottom: 0;">
        <span>单机模式（人机对弈 / 双人同屏）</span>
        <span class="tag jade">零网络随时开弈</span>
      </h2>
      <div class="chip-grid">
        <button type="button" class="chip ${state.aiDifficulty === 'easy' ? 'on' : ''}" data-action="pick-ai-diff" data-val="easy">入门 AI</button>
        <button type="button" class="chip ${state.aiDifficulty === 'medium' ? 'on' : ''}" data-action="pick-ai-diff" data-val="medium">进阶 AI</button>
        <button type="button" class="chip ${state.aiDifficulty === 'hard' ? 'on' : ''}" data-action="pick-ai-diff" data-val="hard">棋圣 AI</button>
        <button type="button" class="chip ${state.aiHumanColor === BLACK ? 'on' : ''}" data-action="pick-ai-color" data-val="1">我执黑</button>
        <button type="button" class="chip ${state.aiHumanColor === WHITE ? 'on' : ''}" data-action="pick-ai-color" data-val="2">我执白</button>
        <button type="button" class="chip ${state.aiRule === 'renju' ? 'on' : ''}" data-action="toggle-ai-rule">${state.aiRule === 'renju' ? '✓ 黑棋禁手' : '标准无禁手'}</button>
      </div>
      <div class="btn-row-2">
        <button type="button" class="btn btn-primary" data-action="start-ai">开始人机对弈</button>
        <button type="button" class="btn" data-action="start-local">双人同屏对弈</button>
      </div>
    </section>
  `;
}

function renderLobby() {
  const room = state.room;
  const isOwner = room.you === room.owner;
  const url = inviteUrl(room);
  const qr = generateQrSvg(url);
  const canStart = isOwner && room.players.length === 2 && !state.sending;

  const blackSeat = room.players.find(p => p.color === BLACK);
  const whiteSeat = room.players.find(p => p.color === WHITE);

  appEl.innerHTML = `
    ${state.disconnected ? '<div class="banner crimson"><span>网络连接暂时中断，正在自动重连…</span></div>' : ''}
    <section class="card">
      <div class="lobby-top">
        <div class="form-stack">
          <div>
            <div class="muted small">把房间号或邀请链接发给好友，对方点开即入座对弈（第 3 人起自动观战）</div>
            <div class="room-code-box" style="margin-top: 0.45rem;">
              <div>
                <div class="muted small">房间号</div>
                <div class="room-code-value">${esc(room.id)}</div>
              </div>
              <button type="button" class="btn btn-sm" data-copy-code="${esc(room.id)}">复制号码</button>
            </div>
          </div>
          <div class="btn-row">
            <button type="button" class="btn btn-primary" data-copy-url="${esc(url)}">复制邀请链接</button>
            <button type="button" class="btn" data-action="open-invite">放大二维码</button>
            <button type="button" class="btn btn-ghost" data-action="leave-room" ${state.sending ? 'disabled' : ''}>退出房间</button>
          </div>
        </div>
        ${qr ? `<div class="qr-wrap">${qr}<span class="muted small">面对面微信扫码入座</span></div>` : ''}
      </div>
    </section>

    <section class="card form-stack">
      <h2 class="card-title" style="margin-bottom: 0;">
        <span>对弈席位（${room.players.length} / 2）</span>
        ${isOwner ? `<button type="button" class="btn btn-sm" data-action="swap-colors" ${state.sending ? 'disabled' : ''}>交换黑白先后手</button>` : ''}
      </h2>
      <div class="players-strip">
        <div class="player-slot">
          <div class="player-slot-left">
            <i class="stone-dot black"></i>
            <span class="player-slot-name">${blackSeat ? esc(blackSeat.name) : '等待黑方入座…'}</span>
          </div>
          <span class="tag amber">黑方先行</span>
        </div>
        <div class="player-slot">
          <div class="player-slot-left">
            <i class="stone-dot white"></i>
            <span class="player-slot-name">${whiteSeat ? esc(whiteSeat.name) : '等待白方入座…'}</span>
          </div>
          <span class="tag">白方后行</span>
        </div>
      </div>
      ${
        room.spectators.length
          ? `<div class="muted small">观战席（${room.spectators.length} 人）：${room.spectators.map(s => esc(s.name)).join('、')}</div>`
          : ''
      }
      <div class="chip-grid">
        <button type="button" class="chip ${room.rule === 'standard' ? 'on' : ''}" data-action="room-rule" data-val="standard" ${!isOwner || state.sending ? 'disabled' : ''}>标准无禁手</button>
        <button type="button" class="chip ${room.rule === 'renju' ? 'on' : ''}" data-action="room-rule" data-val="renju" ${!isOwner || state.sending ? 'disabled' : ''}>黑棋禁手 (Renju)</button>
      </div>
      ${
        isOwner
          ? `<button type="button" class="btn btn-primary btn-block" data-action="start-online" ${canStart ? '' : 'disabled'}>
              ${room.players.length < 2 ? '等待另一位棋手加入后即可开弈…' : '开始对弈！'}
            </button>`
          : `<div class="banner"><span>${room.players.length < 2 ? '等待对手加入…' : '双方已就位，等待房主开始对弈…'}</span></div>`
      }
    </section>
  `;
}

function renderGame() {
  const g = currentGame();
  const isOnline = state.playMode === 'online';
  const myColor = isOnline ? state.room.yourColor : (state.playMode === 'ai' ? state.aiHumanColor : g.turn);
  const isSpectator = isOnline && !myColor;
  const black = g.players[BLACK];
  const white = g.players[WHITE];

  const req = g.pendingRequest;
  let pendingBanner = '';
  if (isOnline && req && !isSpectator) {
    const label = req.type === 'undo' ? '悔棋' : '和棋';
    if (req.fromColor === myColor) {
      pendingBanner = `<div class="banner amber"><span>已向对方发出${label}请求，等待对方回应…</span></div>`;
    } else {
      pendingBanner = `
        <div class="banner amber">
          <span>对方请求<strong>${label}</strong>，是否同意？</span>
          <div class="btn-row">
            <button type="button" class="btn btn-sm btn-jade" data-action="respond-req" data-type="${req.type}" data-accept="true">同意${label}</button>
            <button type="button" class="btn btn-sm btn-crimson" data-action="respond-req" data-type="${req.type}" data-accept="false">拒绝</button>
          </div>
        </div>
      `;
    }
  }

  const confirmBar = state.pendingSpot && canUserActOnBoard()
    ? `
      <div class="banner amber" style="width: 100%;">
        <span>预选落点：<strong>${coordLabel(state.pendingSpot.r, state.pendingSpot.c)}</strong></span>
        <div class="btn-row">
          <button type="button" class="btn btn-sm btn-primary" data-action="confirm-move">确认落子</button>
          <button type="button" class="btn btn-sm" data-action="cancel-move">取消</button>
        </div>
      </div>
    `
    : '';

  const statusTone = g.isGameOver ? 'jade' : (canUserActOnBoard() ? 'amber' : '');
  const movesHtml = g.moves.length
    ? g.moves
        .map((m, i) => `<span class="move-chip ${i === g.moves.length - 1 ? 'last' : ''}">${i + 1}.${m.color === BLACK ? '黑' : '白'} ${m.coord}</span>`)
        .join('')
    : '<span class="muted small">尚未落子，黑方先行。</span>';

  let controlsHtml = '';
  if (g.isGameOver) {
    controlsHtml = isOnline
      ? `
        <div class="btn-row">
          ${!isSpectator ? `<button type="button" class="btn btn-primary" style="flex:1;" data-action="rematch" ${state.sending ? 'disabled' : ''}>互换黑白 · 再来一局</button>` : ''}
          <button type="button" class="btn" data-action="open-history">查看棋谱战报</button>
          <button type="button" class="btn btn-ghost" data-action="leave-room">退出房间</button>
        </div>
      `
      : `
        <div class="btn-row">
          <button type="button" class="btn btn-primary" style="flex:1;" data-action="restart-local">再来一局</button>
          <button type="button" class="btn" data-action="go-home">返回首页</button>
        </div>
      `;
  } else if (isOnline) {
    controlsHtml = isSpectator
      ? `<div class="btn-row"><span class="tag">观战中</span><button type="button" class="btn btn-sm btn-ghost" data-action="leave-room">退出观战</button></div>`
      : `
        <div class="btn-row-3">
          <button type="button" class="btn btn-sm" data-action="req-undo" ${g.moves.length === 0 || req || state.sending ? 'disabled' : ''}>请求悔棋</button>
          <button type="button" class="btn btn-sm" data-action="req-draw" ${req || state.sending ? 'disabled' : ''}>提议和棋</button>
          <button type="button" class="btn btn-sm btn-crimson" data-action="resign" ${state.sending ? 'disabled' : ''}>认输</button>
        </div>
      `;
  } else {
    controlsHtml = `
      <div class="btn-row-3">
        <button type="button" class="btn btn-sm" data-action="local-undo" ${g.moves.length === 0 || state.aiThinking ? 'disabled' : ''}>悔棋</button>
        <button type="button" class="btn btn-sm" data-action="restart-local">重开</button>
        <button type="button" class="btn btn-sm btn-ghost" data-action="go-home">返回首页</button>
      </div>
    `;
  }

  appEl.innerHTML = `
    ${state.disconnected ? '<div class="banner crimson"><span>网络连接暂时中断，正在自动重连…</span></div>' : ''}
    <div class="game-layout">
      <section class="card board-card">
        <div class="players-strip">
          <div class="player-slot ${!g.isGameOver && g.turn === BLACK ? 'active-turn' : ''}">
            <div class="player-slot-left">
              <i class="stone-dot black"></i>
              <span class="player-slot-name">${esc(black.name)}</span>
            </div>
            <span class="tag ${g.winner === BLACK ? 'amber' : ''}">${g.winner === BLACK ? '胜' : (isOnline && myColor === BLACK ? '你·黑' : '黑')}</span>
          </div>
          <div class="player-slot ${!g.isGameOver && g.turn === WHITE ? 'active-turn' : ''}">
            <div class="player-slot-left">
              <i class="stone-dot white"></i>
              <span class="player-slot-name">${esc(white.name)}</span>
            </div>
            <span class="tag ${g.winner === WHITE ? 'jade' : ''}">${g.winner === WHITE ? '胜' : (isOnline && myColor === WHITE ? '你·白' : '白')}</span>
          </div>
        </div>
        ${confirmBar}
        <canvas id="main-board" class="board-canvas" aria-label="15乘15五子棋棋盘"></canvas>
        <div class="btn-row" style="width:100%; justify-content:space-between;">
          <div class="btn-row">
            <button type="button" class="btn btn-sm" data-action="toggle-numbers">${state.showNumbers ? '隐藏手数' : '显示手数'}</button>
            <button type="button" class="btn btn-sm" data-action="toggle-confirm-tap">${state.confirmTap ? '防误触:开' : '防误触:关'}</button>
          </div>
          <span class="muted small">第 ${g.moves.length} 手 · ${g.rule === 'renju' ? '禁手' : '无禁手'}</span>
        </div>
      </section>

      <aside class="form-stack">
        <section class="card form-stack">
          <div class="banner ${statusTone}">
            <span>${state.aiThinking ? 'AI 正在思考落子…' : esc(g.lastEvent)}</span>
          </div>
          ${pendingBanner}
          ${controlsHtml}
          ${
            isOnline && state.room.spectators.length
              ? `<div class="muted small">实时观战（${state.room.spectators.length} 人）：${state.room.spectators.map(s => esc(s.name)).join('、')}</div>`
              : ''
          }
        </section>

        <section class="card">
          <h2 class="card-title">
            <span>本局着法（${g.moves.length} 手）</span>
            <span class="muted small">${isOnline ? `第 ${state.room.roundNumber} 局` : (state.playMode === 'ai' ? AI_LABELS[state.aiDifficulty] : '双人同屏')}</span>
          </h2>
          <div class="move-log">${movesHtml}</div>
        </section>
      </aside>
    </div>
  `;

  attachMainBoardEvents();
  requestAnimationFrame(() => drawMainBoard());
}

function drawMainBoard() {
  const canvas = document.querySelector('#main-board');
  const g = currentGame();
  if (!canvas || !g) return;
  drawGomokuBoard(canvas, {
    moves: g.moves,
    winningLine: g.winningLine,
    showNumbers: state.showNumbers,
    previewSpot: state.pendingSpot,
    previewColor: g.turn,
    hoverSpot: canUserActOnBoard() ? state.hoverSpot : null,
  });
}

function attachMainBoardEvents() {
  const canvas = document.querySelector('#main-board');
  if (!canvas) return;

  canvas.addEventListener('pointermove', event => {
    if (event.pointerType === 'touch' || !canUserActOnBoard()) return;
    const cell = pointerToCell(canvas, event.clientX, event.clientY);
    const g = currentGame();
    if (!cell || !g) {
      if (state.hoverSpot) { state.hoverSpot = null; drawMainBoard(); }
      return;
    }
    const board = boardFromMoves(g.moves);
    const next = board[cell.r][cell.c] === EMPTY ? cell : null;
    if (next?.r !== state.hoverSpot?.r || next?.c !== state.hoverSpot?.c) {
      state.hoverSpot = next;
      drawMainBoard();
    }
  });

  canvas.addEventListener('pointerleave', () => {
    if (state.hoverSpot) { state.hoverSpot = null; drawMainBoard(); }
  });

  canvas.addEventListener('click', event => {
    if (!canUserActOnBoard()) return;
    const cell = pointerToCell(canvas, event.clientX, event.clientY);
    if (!cell) return;
    const g = currentGame();
    const board = boardFromMoves(g.moves);
    if (board[cell.r][cell.c] !== EMPTY) return;

    if (state.confirmTap) {
      if (state.pendingSpot && state.pendingSpot.r === cell.r && state.pendingSpot.c === cell.c) {
        void submitBoardMove(cell.r, cell.c);
      } else {
        state.pendingSpot = cell;
        render();
      }
    } else {
      void submitBoardMove(cell.r, cell.c);
    }
  });
}

function render() {
  renderTopbar();
  if (state.screen === 'lobby' && state.room) renderLobby();
  else if (state.screen === 'game' && currentGame()) renderGame();
  else renderHome();
}

// --- Global Events ---
brandHomeBtn.addEventListener('click', () => {
  if (state.room) { openInviteModal(); return; }
  state.screen = 'home';
  render();
});
topbarRoomBtn.addEventListener('click', openInviteModal);
statsBtn.addEventListener('click', () => { void openStatsModal('stats'); });
rulesBtn.addEventListener('click', openRulesModal);

modalEl.addEventListener('close', stopReplayTimer);

modalEl.addEventListener('input', event => {
  if (event.target.id === 'replay-slider' && state.activeMatch) {
    stopReplayTimer();
    state.replayStep = Number(event.target.value) || 0;
    drawReplayBoard();
  }
});

modalEl.addEventListener('click', event => {
  if (event.target === modalEl || event.target.closest('[data-modal-close]')) {
    stopReplayTimer();
    modalEl.close();
    return;
  }
  const tabBtn = event.target.closest('[data-modal-tab]');
  if (tabBtn) { void openStatsModal(tabBtn.dataset.modalTab); return; }

  const matchBtn = event.target.closest('[data-match-id]');
  if (matchBtn) { void openMatchDetail(matchBtn.dataset.matchId); return; }

  if (event.target.closest('[data-copy-match]') && state.activeMatch) {
    void copyText(buildRecordCopyText(state.activeMatch), '棋谱战报已复制，去微信群粘贴吧');
    return;
  }

  const jump = event.target.closest('[data-replay-jump]');
  if (jump && state.activeMatch) {
    stopReplayTimer();
    state.replayStep = Number(jump.dataset.replayJump) || 0;
    drawReplayBoard();
    return;
  }

  const replayBtn = event.target.closest('[data-replay]');
  if (replayBtn && state.activeMatch) {
    const maxStep = state.activeMatch.moves.length;
    const act = replayBtn.dataset.replay;
    if (act === 'first') { stopReplayTimer(); state.replayStep = 0; drawReplayBoard(); }
    else if (act === 'prev') { stopReplayTimer(); state.replayStep = Math.max(0, state.replayStep - 1); drawReplayBoard(); }
    else if (act === 'next') { stopReplayTimer(); state.replayStep = Math.min(maxStep, state.replayStep + 1); drawReplayBoard(); }
    else if (act === 'last') { stopReplayTimer(); state.replayStep = maxStep; drawReplayBoard(); }
    else if (act === 'toggle') {
      if (state.replayTimer) {
        stopReplayTimer();
        drawReplayBoard();
      } else {
        if (state.replayStep >= maxStep) state.replayStep = 0;
        drawReplayBoard();
        state.replayTimer = setInterval(() => {
          if (!state.activeMatch || state.replayStep >= state.activeMatch.moves.length) {
            stopReplayTimer();
            drawReplayBoard();
            return;
          }
          state.replayStep += 1;
          drawReplayBoard();
          playStoneSound(state.replayStep === state.activeMatch.moves.length);
        }, 650);
        drawReplayBoard();
      }
    }
    return;
  }

  const copyCode = event.target.closest('[data-copy-code]');
  if (copyCode) void copyText(copyCode.dataset.copyCode, '已复制房间号');
  const copyUrl = event.target.closest('[data-copy-url]');
  if (copyUrl) void copyText(copyUrl.dataset.copyUrl, '已复制邀请链接，去微信群粘贴吧');
});

document.addEventListener('input', event => {
  if (event.target.id === 'create-name' || event.target.id === 'join-name') {
    state.nickname = event.target.value;
  } else if (event.target.id === 'join-code') {
    state.requestedRoom = normalizeCode(event.target.value);
  }
});

document.addEventListener('submit', async event => {
  const form = event.target;
  if (form.id !== 'create-form' && form.id !== 'join-form') return;
  event.preventDefault();
  if (state.sending) return;

  const fd = new FormData(form);
  const name = String(fd.get('name') ?? '').trim();
  if (!name) { showToast('请填写你的昵称。', true); return; }
  state.nickname = name;
  saveString(NICK_KEY, name);

  const isJoin = form.id === 'join-form';
  const code = isJoin ? normalizeCode(fd.get('room')) : '';
  if (isJoin && !ROOM_CODE_RE.test(code)) { showToast('请输入正确的 6 位房间号。', true); return; }

  state.sending = true;
  render();
  try {
    const existingToken = isJoin ? getRoomToken(code) : '';
    const data = isJoin
      ? await apiRequest(`/api/rooms/${code}/join`, { name }, existingToken)
      : await apiRequest('/api/rooms', { name, rule: state.createRule, hostColor: state.createColor });
    state.token = data.token;
    state.requestedRoom = '';
    saveRoomSession(data.room.id, data.token);
    setUrlRoom(data.room.id);
    applyRoomSnapshot(data.room);
    schedulePoll();
  } catch (err) {
    showToast(err.message || '连接房间失败，请重试。', true);
  } finally {
    state.sending = false;
    render();
  }
});

document.addEventListener('click', async event => {
  const copyCode = event.target.closest('[data-copy-code]');
  if (copyCode && !modalEl.contains(copyCode)) { void copyText(copyCode.dataset.copyCode, '已复制房间号'); return; }
  const copyUrl = event.target.closest('[data-copy-url]');
  if (copyUrl && !modalEl.contains(copyUrl)) { void copyText(copyUrl.dataset.copyUrl, '已复制邀请链接，去微信群粘贴吧'); return; }

  const btn = event.target.closest('[data-action]');
  if (!btn || btn.disabled) return;
  const action = btn.dataset.action;

  switch (action) {
    case 'pick-create-color': state.createColor = btn.dataset.val; render(); break;
    case 'pick-create-rule': state.createRule = btn.dataset.val; render(); break;
    case 'pick-ai-diff': state.aiDifficulty = btn.dataset.val; render(); break;
    case 'pick-ai-color': state.aiHumanColor = Number(btn.dataset.val); render(); break;
    case 'toggle-ai-rule': state.aiRule = state.aiRule === 'renju' ? 'standard' : 'renju'; render(); break;
    case 'start-ai': startLocalOrAi('ai'); break;
    case 'start-local': startLocalOrAi('local'); break;
    case 'restart-local': startLocalOrAi(state.playMode); break;
    case 'go-home': state.screen = 'home'; state.localGame = null; render(); break;
    case 'open-invite': openInviteModal(); break;
    case 'open-history': void openStatsModal('history'); break;

    case 'resume-room': {
      const ok = await tryResumeRoom(btn.dataset.code);
      if (!ok) { clearRoomSession(); showToast('上次房间已过期或结束。', true); render(); }
      break;
    }

    case 'leave-room': await postRoom('leave', {}); break;
    case 'swap-colors': await postRoom('swap', {}); break;
    case 'room-rule': await postRoom('config', { rule: btn.dataset.val }); break;
    case 'start-online': await postRoom('start', {}); break;
    case 'rematch': await postRoom('rematch', {}); break;

    case 'toggle-numbers': state.showNumbers = !state.showNumbers; render(); break;
    case 'toggle-confirm-tap':
      state.confirmTap = !state.confirmTap;
      state.pendingSpot = null;
      render();
      break;
    case 'confirm-move':
      if (state.pendingSpot) await submitBoardMove(state.pendingSpot.r, state.pendingSpot.c);
      break;
    case 'cancel-move': state.pendingSpot = null; render(); break;

    case 'req-undo': await postRoom('action', { action: { type: 'REQUEST_UNDO' } }); break;
    case 'req-draw': await postRoom('action', { action: { type: 'REQUEST_DRAW' } }); break;
    case 'respond-req': {
      const type = btn.dataset.type === 'undo' ? 'RESPOND_UNDO' : 'RESPOND_DRAW';
      await postRoom('action', { action: { type, accept: btn.dataset.accept === 'true' } });
      break;
    }
    case 'resign':
      if (window.confirm('确定投子认输吗？')) {
        await postRoom('action', { action: { type: 'RESIGN' } });
      }
      break;

    case 'local-undo':
      if (state.localGame && !state.localGame.isGameOver) {
        try {
          const reqColor = state.playMode === 'ai' ? state.aiHumanColor : (state.localGame.turn === BLACK ? WHITE : BLACK);
          state.localGame = applyUndo(state.localGame, reqColor);
          state.pendingSpot = null;
          render();
        } catch (err) {
          showToast(err.message, true);
        }
      }
      break;
  }
});

window.addEventListener('resize', () => {
  if (state.screen === 'game') drawMainBoard();
  if (modalEl.open && state.activeMatch) drawReplayBoard();
});

document.addEventListener('visibilitychange', () => {
  if (!document.hidden && state.room) void pollRoom();
});

async function init() {
  const params = new URLSearchParams(location.search);
  const urlCode = normalizeCode(params.get('room'));
  const wantStats = params.get('stats') === '1';
  const wantHistory = params.get('history') === '1';
  if (ROOM_CODE_RE.test(urlCode)) state.requestedRoom = urlCode;
  render();
  await checkServerHealth();
  if (state.onlineAvailable && state.requestedRoom) {
    const resumed = await tryResumeRoom(state.requestedRoom);
    if (resumed) return;
  }
  if (state.screen === 'home') render();
  if (state.onlineAvailable && (wantHistory || wantStats)) {
    void openStatsModal(wantHistory ? 'history' : 'stats');
  }
}

void init();
