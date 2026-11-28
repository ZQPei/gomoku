export const BOARD_SIZE = 15;
export const EMPTY = 0;
export const BLACK = 1;
export const WHITE = 2;

export const COL_LABELS = 'ABCDEFGHIJKLMNO';
const DIRS = [
  [0, 1],   // horizontal
  [1, 0],   // vertical
  [1, 1],   // diag down-right
  [1, -1],  // diag down-left
];

export class EngineError extends Error {
  constructor(message, status = 400) {
    super(message);
    this.status = status;
  }
}

export function inBounds(r, c) {
  return r >= 0 && r < BOARD_SIZE && c >= 0 && c < BOARD_SIZE;
}

export function coordLabel(r, c) {
  if (!inBounds(r, c)) return '';
  return `${COL_LABELS[c]}${BOARD_SIZE - r}`;
}

export function createEmptyBoard() {
  return Array.from({ length: BOARD_SIZE }, () => new Array(BOARD_SIZE).fill(EMPTY));
}

export function boardFromMoves(moves, upTo = moves.length) {
  const board = createEmptyBoard();
  const limit = Math.max(0, Math.min(moves.length, upTo));
  for (let i = 0; i < limit; i++) {
    const m = moves[i];
    if (inBounds(m.r, m.c)) board[m.r][m.c] = m.color;
  }
  return board;
}

function collectLine(board, r, c, dr, dc, color) {
  const cells = [[r, c]];
  let nr = r - dr;
  let nc = c - dc;
  while (inBounds(nr, nc) && board[nr][nc] === color) {
    cells.unshift([nr, nc]);
    nr -= dr;
    nc -= dc;
  }
  nr = r + dr;
  nc = c + dc;
  while (inBounds(nr, nc) && board[nr][nc] === color) {
    cells.push([nr, nc]);
    nr += dr;
    nc += dc;
  }
  return cells;
}

export function findWinningLine(board, r, c, color, exactFiveOnly = false) {
  for (const [dr, dc] of DIRS) {
    const line = collectLine(board, r, c, dr, dc, color);
    if (exactFiveOnly ? line.length === 5 : line.length >= 5) {
      return line;
    }
  }
  return null;
}

// --- Renju forbidden-move detection for BLACK (overline, double-four, double-three) ---
function lineString(board, r, c, dr, dc, color) {
  // Build 9-cell window centered at (r,c), 'X' = color, '.' = empty, 'O' = opponent/wall
  let s = '';
  for (let k = -4; k <= 4; k++) {
    const nr = r + dr * k;
    const nc = c + dc * k;
    if (!inBounds(nr, nc)) s += 'O';
    else if (board[nr][nc] === color) s += 'X';
    else if (board[nr][nc] === EMPTY) s += '.';
    else s += 'O';
  }
  return s;
}

function countFoursInDirection(board, r, c, dr, dc) {
  // Check how many distinct empty cells along this line (within distance 4) would make an exact 5 for BLACK
  let winPoints = 0;
  for (let k = -4; k <= 4; k++) {
    if (k === 0) continue;
    const nr = r + dr * k;
    const nc = c + dc * k;
    if (!inBounds(nr, nc) || board[nr][nc] !== EMPTY) continue;
    board[nr][nc] = BLACK;
    const line = collectLine(board, nr, nc, dr, dc, BLACK);
    board[nr][nc] = EMPTY;
    if (line.length === 5) winPoints += 1;
  }
  if (winPoints >= 2) {
    // Open four has 2 winning points on one line, counts as 1 four unless two separate broken fours (rarely >2)
    // Check if there is a contiguous XXXX (.XXXX.)
    const s = lineString(board, r, c, dr, dc, BLACK);
    if (s.includes('.XXXX.')) return 1;
    // Two disjoint broken fours on the same line (e.g. X.XXX.X) -> 2 fours!
    return 2;
  }
  return winPoints === 1 ? 1 : 0;
}

function isOpenThreeInDirection(board, r, c, dr, dc) {
  // An open three can become an open four (.XXXX.) in 1 move without creating an overline
  for (let k = -4; k <= 4; k++) {
    if (k === 0) continue;
    const nr = r + dr * k;
    const nc = c + dc * k;
    if (!inBounds(nr, nc) || board[nr][nc] !== EMPTY) continue;
    board[nr][nc] = BLACK;
    const s = lineString(board, nr, nc, dr, dc, BLACK);
    const len = collectLine(board, nr, nc, dr, dc, BLACK).length;
    board[nr][nc] = EMPTY;
    if (len === 4 && s.includes('.XXXX.')) {
      // Ensure it is not already a four before placing that stone
      if (countFoursInDirection(board, r, c, dr, dc) === 0) {
        return true;
      }
    }
  }
  return false;
}

export function checkRenjuForbidden(board, r, c) {
  if (board[r][c] !== EMPTY) return null;
  board[r][c] = BLACK;

  let exactFive = false;
  let overline = false;
  for (const [dr, dc] of DIRS) {
    const len = collectLine(board, r, c, dr, dc, BLACK).length;
    if (len === 5) exactFive = true;
    else if (len > 5) overline = true;
  }
  if (exactFive) {
    board[r][c] = EMPTY;
    return null; // Exact five overrides all forbidden moves in Renju!
  }
  if (overline) {
    board[r][c] = EMPTY;
    return '长连禁手（六子及以上）';
  }

  let fours = 0;
  let openThrees = 0;
  for (const [dr, dc] of DIRS) {
    const f = countFoursInDirection(board, r, c, dr, dc);
    fours += f;
    if (f === 0 && isOpenThreeInDirection(board, r, c, dr, dc)) {
      openThrees += 1;
    }
  }
  board[r][c] = EMPTY;

  if (fours >= 2) return '四四禁手';
  if (openThrees >= 2) return '三三禁手';
  return null;
}

export function createGame({
  blackPlayer,
  whitePlayer,
  rule = 'standard', // 'standard' | 'renju'
  mode = 'online', // 'online' | 'ai' | 'local'
  aiDifficulty = null,
}) {
  if (!['standard', 'renju'].includes(rule)) {
    throw new EngineError('无效的五子棋规则模式。', 400);
  }
  return {
    mode,
    rule,
    aiDifficulty,
    startedAt: Date.now(),
    players: {
      [BLACK]: { id: blackPlayer.id, name: blackPlayer.name, color: BLACK },
      [WHITE]: { id: whitePlayer.id, name: whitePlayer.name, color: WHITE },
    },
    turn: BLACK,
    moves: [], // Array<{ step, r, c, color, coord }>
    winningLine: null, // Array<[r, c]> | null
    winner: null, // BLACK | WHITE | 'draw' | null
    winReason: null, // 'five' | 'resign' | 'draw_full' | 'draw_agreed'
    pendingRequest: null, // { type: 'undo' | 'draw', fromColor: 1|2 } | null
    isGameOver: false,
    lastEvent: `对局开始！黑方「${blackPlayer.name}」先行。`,
  };
}

export function applyMove(prevGame, r, c, actorColor) {
  if (!prevGame || prevGame.isGameOver) {
    throw new EngineError('当前对局已结束。', 409);
  }
  if (prevGame.turn !== actorColor) {
    throw new EngineError('还没轮到你落子。', 409);
  }
  if (!Number.isInteger(r) || !Number.isInteger(c) || !inBounds(r, c)) {
    throw new EngineError('落子坐标超出棋盘范围。', 400);
  }

  const board = boardFromMoves(prevGame.moves);
  if (board[r][c] !== EMPTY) {
    throw new EngineError('该位置已有棋子。', 400);
  }

  if (prevGame.rule === 'renju' && actorColor === BLACK) {
    const forbidden = checkRenjuForbidden(board, r, c);
    if (forbidden) {
      throw new EngineError(`黑棋禁手：${forbidden}，请选择其他落点。`, 400);
    }
  }

  const game = structuredClone(prevGame);
  const move = {
    step: game.moves.length + 1,
    r,
    c,
    color: actorColor,
    coord: coordLabel(r, c),
  };
  game.moves.push(move);
  game.pendingRequest = null;

  board[r][c] = actorColor;
  const exactFive = game.rule === 'renju' && actorColor === BLACK;
  const winLine = findWinningLine(board, r, c, actorColor, exactFive);
  const actorName = game.players[actorColor].name;
  const colorName = actorColor === BLACK ? '黑方' : '白方';

  if (winLine) {
    game.isGameOver = true;
    game.winner = actorColor;
    game.winReason = 'five';
    game.winningLine = winLine;
    game.lastEvent = `${colorName}「${actorName}」落子 ${move.coord} 达成五连，获得胜利！`;
    return game;
  }

  if (game.moves.length >= BOARD_SIZE * BOARD_SIZE) {
    game.isGameOver = true;
    game.winner = 'draw';
    game.winReason = 'draw_full';
    game.lastEvent = '棋盘已落满，双方握手言和！';
    return game;
  }

  game.turn = actorColor === BLACK ? WHITE : BLACK;
  const nextName = game.players[game.turn].name;
  const nextColorName = game.turn === BLACK ? '黑方' : '白方';
  game.lastEvent = `${colorName}「${actorName}」落子 ${move.coord}，轮到${nextColorName}「${nextName}」。`;
  return game;
}

export function applyUndo(prevGame, requesterColor) {
  if (!prevGame || prevGame.isGameOver) {
    throw new EngineError('对局已结束，无法悔棋。', 409);
  }
  if (prevGame.moves.length === 0) {
    throw new EngineError('还没有落子，无法悔棋。', 400);
  }
  const game = structuredClone(prevGame);
  // If requester just played (it's opponent's turn), pop 1 move; if it's requester's turn, pop 2 moves (back to requester's previous turn)
  let popCount = game.turn === requesterColor ? 2 : 1;
  if (game.moves.length < popCount) popCount = game.moves.length;
  for (let i = 0; i < popCount; i++) game.moves.pop();
  game.turn = game.moves.length % 2 === 0 ? BLACK : WHITE;
  game.pendingRequest = null;
  const reqName = game.players[requesterColor].name;
  const nextName = game.players[game.turn].name;
  game.lastEvent = `已同意「${reqName}」悔棋（撤回 ${popCount} 手），轮到「${nextName}」落子。`;
  return game;
}

export function applyResign(prevGame, actorColor) {
  if (!prevGame || prevGame.isGameOver) {
    throw new EngineError('对局已经结束。', 409);
  }
  const game = structuredClone(prevGame);
  const winner = actorColor === BLACK ? WHITE : BLACK;
  game.isGameOver = true;
  game.winner = winner;
  game.winReason = 'resign';
  game.pendingRequest = null;
  game.lastEvent = `${actorColor === BLACK ? '黑方' : '白方'}「${game.players[actorColor].name}」投子认输，${winner === BLACK ? '黑方' : '白方'}「${game.players[winner].name}」获胜！`;
  return game;
}

export function applyAgreedDraw(prevGame) {
  if (!prevGame || prevGame.isGameOver) {
    throw new EngineError('对局已经结束。', 409);
  }
  const game = structuredClone(prevGame);
  game.isGameOver = true;
  game.winner = 'draw';
  game.winReason = 'draw_agreed';
  game.pendingRequest = null;
  game.lastEvent = '双方达成一致，本局握手言和！';
  return game;
}
