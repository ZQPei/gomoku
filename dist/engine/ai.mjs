import {
  BLACK,
  BOARD_SIZE,
  EMPTY,
  WHITE,
  boardFromMoves,
  checkRenjuForbidden,
  findWinningLine,
  inBounds,
} from './game.mjs';

const DIRS = [
  [0, 1],
  [1, 0],
  [1, 1],
  [1, -1],
];

// Pattern score for a single stone placement at (r,c) for `color`
function scorePointForColor(board, r, c, color) {
  let total = 0;
  let openThrees = 0;
  let fours = 0;

  for (const [dr, dc] of DIRS) {
    let count = 1;
    let openEnds = 0;

    // Forward
    let nr = r + dr;
    let nc = c + dc;
    while (inBounds(nr, nc) && board[nr][nc] === color) {
      count += 1;
      nr += dr;
      nc += dc;
    }
    if (inBounds(nr, nc) && board[nr][nc] === EMPTY) openEnds += 1;

    // Backward
    nr = r - dr;
    nc = c - dc;
    while (inBounds(nr, nc) && board[nr][nc] === color) {
      count += 1;
      nr -= dr;
      nc -= dc;
    }
    if (inBounds(nr, nc) && board[nr][nc] === EMPTY) openEnds += 1;

    if (count >= 5) {
      total += 1000000;
    } else if (count === 4) {
      if (openEnds === 2) {
        total += 120000;
        fours += 2;
      } else if (openEnds === 1) {
        total += 14000;
        fours += 1;
      }
    } else if (count === 3) {
      if (openEnds === 2) {
        total += 11000;
        openThrees += 1;
      } else if (openEnds === 1) {
        total += 900;
      }
    } else if (count === 2) {
      if (openEnds === 2) total += 750;
      else if (openEnds === 1) total += 120;
    } else if (count === 1 && openEnds === 2) {
      total += 25;
    }
  }

  // Fork bonuses (double-four / four-three / double-three)
  if (fours >= 2) total += 90000;
  else if (fours >= 1 && openThrees >= 1) total += 70000;
  else if (openThrees >= 2) total += 35000;

  // Mild center preference
  const centerDist = Math.abs(r - 7) + Math.abs(c - 7);
  total += Math.max(0, 14 - centerDist) * 3;
  return total;
}

function getCandidates(board, rule, color, maxCount = 14) {
  let hasStone = false;
  const near = new Set();

  for (let r = 0; r < BOARD_SIZE; r++) {
    for (let c = 0; c < BOARD_SIZE; c++) {
      if (board[r][c] === EMPTY) continue;
      hasStone = true;
      for (let dr = -2; dr <= 2; dr++) {
        for (let dc = -2; dc <= 2; dc++) {
          const nr = r + dr;
          const nc = c + dc;
          if (inBounds(nr, nc) && board[nr][nc] === EMPTY) {
            near.add(nr * BOARD_SIZE + nc);
          }
        }
      }
    }
  }

  if (!hasStone) return [{ r: 7, c: 7, score: 100 }];

  const opp = color === BLACK ? WHITE : BLACK;
  const list = [];
  for (const key of near) {
    const r = Math.floor(key / BOARD_SIZE);
    const c = key % BOARD_SIZE;
    if (rule === 'renju' && color === BLACK && checkRenjuForbidden(board, r, c)) {
      continue;
    }
    const atk = scorePointForColor(board, r, c, color);
    const def = scorePointForColor(board, r, c, opp);
    list.push({ r, c, atk, def, score: atk * 1.08 + def });
  }

  list.sort((a, b) => b.score - a.score);
  return list.slice(0, maxCount);
}

function evaluateBoard(board, aiColor) {
  const opp = aiColor === BLACK ? WHITE : BLACK;
  let score = 0;
  // Scan all occupied cells and immediate frontier cheaply
  for (let r = 0; r < BOARD_SIZE; r++) {
    for (let c = 0; c < BOARD_SIZE; c++) {
      const cell = board[r][c];
      if (cell === EMPTY) continue;
      const val = scorePointForColor(board, r, c, cell);
      if (cell === aiColor) score += val;
      else score -= val * 1.06;
    }
  }
  return score;
}

function minimax(board, depth, alpha, beta, maximizing, aiColor, rule) {
  const current = maximizing ? aiColor : (aiColor === BLACK ? WHITE : BLACK);
  const candidates = getCandidates(board, rule, current, depth >= 2 ? 10 : 8);
  if (candidates.length === 0) return { score: 0, move: null };

  // Immediate win check
  for (const cand of candidates) {
    if (cand.atk >= 900000) {
      return { score: maximizing ? 5000000 + depth * 100 : -5000000 - depth * 100, move: cand };
    }
  }

  if (depth === 0) {
    return { score: evaluateBoard(board, aiColor), move: candidates[0] };
  }

  let bestMove = candidates[0];
  if (maximizing) {
    let best = -Infinity;
    for (const cand of candidates) {
      board[cand.r][cand.c] = current;
      const res = minimax(board, depth - 1, alpha, beta, false, aiColor, rule);
      board[cand.r][cand.c] = EMPTY;
      if (res.score > best) {
        best = res.score;
        bestMove = cand;
      }
      alpha = Math.max(alpha, best);
      if (beta <= alpha) break;
    }
    return { score: best, move: bestMove };
  } else {
    let best = Infinity;
    for (const cand of candidates) {
      board[cand.r][cand.c] = current;
      const res = minimax(board, depth - 1, alpha, beta, true, aiColor, rule);
      board[cand.r][cand.c] = EMPTY;
      if (res.score < best) {
        best = res.score;
        bestMove = cand;
      }
      beta = Math.min(beta, best);
      if (beta <= alpha) break;
    }
    return { score: best, move: bestMove };
  }
}

/**
 * Choose next move for AI ('easy' | 'medium' | 'hard').
 */
export function chooseAiMove(game, difficulty = 'medium') {
  const board = boardFromMoves(game.moves);
  const aiColor = game.turn;
  const opp = aiColor === BLACK ? WHITE : BLACK;
  const rule = game.rule;

  if (game.moves.length === 0) return { r: 7, c: 7 };

  const candidates = getCandidates(board, rule, aiColor, 16);
  if (candidates.length === 0) {
    for (let r = 0; r < BOARD_SIZE; r++) {
      for (let c = 0; c < BOARD_SIZE; c++) {
        if (board[r][c] === EMPTY) return { r, c };
      }
    }
    return null;
  }

  // 1. Always take an immediate winning move
  for (const cand of candidates) {
    board[cand.r][cand.c] = aiColor;
    const win = findWinningLine(board, cand.r, cand.c, aiColor, rule === 'renju' && aiColor === BLACK);
    board[cand.r][cand.c] = EMPTY;
    if (win) return { r: cand.r, c: cand.c };
  }

  // 2. Always block an immediate opponent 5-in-a-row threat (even on easy, except tiny slip)
  for (const cand of candidates) {
    board[cand.r][cand.c] = opp;
    const oppWin = findWinningLine(board, cand.r, cand.c, opp, rule === 'renju' && opp === BLACK);
    board[cand.r][cand.c] = EMPTY;
    if (oppWin) return { r: cand.r, c: cand.c };
  }

  if (difficulty === 'easy') {
    const pool = candidates.slice(0, Math.min(4, candidates.length));
    const pick = pool[Math.floor(Math.random() * pool.length)];
    return { r: pick.r, c: pick.c };
  }

  if (difficulty === 'medium') {
    // Take immediate open-four / strong double threat, else pick top heuristic with light 1-ply lookahead
    if (candidates[0].atk >= 70000 || candidates[0].def >= 70000) {
      return { r: candidates[0].r, c: candidates[0].c };
    }
    const res = minimax(board, 1, -Infinity, Infinity, true, aiColor, rule);
    const chosen = res.move || candidates[0];
    return { r: chosen.r, c: chosen.c };
  }

  // Hard (棋圣): depth 2 alpha-beta minimax over top tactical candidates
  if (candidates[0].atk >= 100000) {
    return { r: candidates[0].r, c: candidates[0].c };
  }
  const res = minimax(board, 2, -Infinity, Infinity, true, aiColor, rule);
  const chosen = res.move || candidates[0];
  return { r: chosen.r, c: chosen.c };
}
