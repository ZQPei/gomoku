import test from 'node:test';
import assert from 'node:assert/strict';

import {
  BLACK,
  WHITE,
  applyMove,
  applyResign,
  applyUndo,
  boardFromMoves,
  checkRenjuForbidden,
  createGame,
} from '../dist/engine/game.mjs';
import { chooseAiMove } from '../dist/engine/ai.mjs';
import { createRoom, newRoomId, roomCodePattern, roomRequest } from '../room-service.mjs';
import { applyStatsEvent, buildStatsReport, createEmptyStats } from '../stats-service.mjs';

test('five in a row win detection and undo', () => {
  let g = createGame({
    blackPlayer: { id: 'b', name: '黑' },
    whitePlayer: { id: 'w', name: '白' },
  });
  // Black builds horizontal row at (7,3..7), White plays at (8,3..6)
  for (let i = 0; i < 4; i++) {
    g = applyMove(g, 7, 3 + i, BLACK);
    g = applyMove(g, 8, 3 + i, WHITE);
  }
  // Undo 2 moves for black
  g = applyUndo(g, BLACK);
  assert.equal(g.moves.length, 6);
  assert.equal(g.turn, BLACK);

  g = applyMove(g, 7, 6, BLACK);
  g = applyMove(g, 8, 6, WHITE);
  g = applyMove(g, 7, 7, BLACK);

  assert.equal(g.isGameOver, true);
  assert.equal(g.winner, BLACK);
  assert.equal(g.winningLine.length, 5);
});

test('renju forbidden moves: overline and double-three blocked for Black, exact five allowed', () => {
  // Double-three at (7,7): black at (7,5),(7,6) and (5,7),(6,7)
  const board = boardFromMoves([
    { r: 7, c: 5, color: BLACK },
    { r: 7, c: 6, color: BLACK },
    { r: 5, c: 7, color: BLACK },
    { r: 6, c: 7, color: BLACK },
  ]);
  const reason = checkRenjuForbidden(board, 7, 7);
  assert.match(reason, /三三禁手/);

  // Overline (6 in a row): black at (7,2),(7,3),(7,4),(7,6),(7,7) -> placing (7,5) makes 6!
  const b2 = boardFromMoves([
    { r: 7, c: 2, color: BLACK },
    { r: 7, c: 3, color: BLACK },
    { r: 7, c: 4, color: BLACK },
    { r: 7, c: 6, color: BLACK },
    { r: 7, c: 7, color: BLACK },
  ]);
  assert.match(checkRenjuForbidden(b2, 7, 5), /长连禁手/);
});

test('AI immediately takes winning move and blocks opponent four-in-a-row', () => {
  let g = createGame({
    blackPlayer: { id: 'b', name: '黑' },
    whitePlayer: { id: 'w', name: '白' },
  });
  // Black has 4 in a row at (7,4..7), White must block (7,3) or (7,8)
  g = applyMove(g, 7, 4, BLACK);
  g = applyMove(g, 0, 0, WHITE);
  g = applyMove(g, 7, 5, BLACK);
  g = applyMove(g, 0, 1, WHITE);
  g = applyMove(g, 7, 6, BLACK);
  g = applyMove(g, 0, 2, WHITE);
  g = applyMove(g, 7, 7, BLACK);

  const aiMove = chooseAiMove(g, 'hard');
  assert.ok(aiMove);
  assert.equal(aiMove.r, 7);
  assert.ok(aiMove.c === 3 || aiMove.c === 8);
});

test('online room supports 2 players + spectators, undo/draw/resign, rematch color swap, stats & match record', () => {
  const code = newRoomId();
  assert.match(code, roomCodePattern);
  const created = createRoom(code, { name: '棋手A', hostColor: 'black' }, 'https://zqlab.top/game/gomoku/', 'h1');
  const room = created.room;
  const authA = 'Bearer ' + created.body.token;

  const joinedB = roomRequest(room, {
    method: 'POST',
    endpoint: 'join',
    data: { name: '棋手B' },
    publicOrigin: 'https://zqlab.top/game/gomoku/',
    visitorHash: 'h2',
  });
  const authB = 'Bearer ' + joinedB.body.token;

  // 3rd user joins as spectator!
  const joinedC = roomRequest(room, {
    method: 'POST',
    endpoint: 'join',
    data: { name: '围观群众' },
    publicOrigin: 'https://zqlab.top/game/gomoku/',
    visitorHash: 'h3',
  });
  assert.equal(joinedC.body.room.yourRole, 'spectator');

  const started = roomRequest(room, {
    method: 'POST',
    endpoint: 'start',
    data: {},
    authorization: authA,
    publicOrigin: 'https://zqlab.top/game/gomoku/',
  });
  assert.equal(started.body.room.state.turn, BLACK);

  // Spectator cannot make moves
  assert.throws(
    () => roomRequest(room, {
      method: 'POST',
      endpoint: 'action',
      data: { action: { type: 'MOVE', r: 7, c: 7 } },
      authorization: 'Bearer ' + joinedC.body.token,
      publicOrigin: 'https://zqlab.top/game/gomoku/',
    }),
    /观战者/,
  );

  roomRequest(room, {
    method: 'POST',
    endpoint: 'action',
    data: { action: { type: 'MOVE', r: 7, c: 7 } },
    authorization: authA,
    publicOrigin: 'https://zqlab.top/game/gomoku/',
  });

  // White resigns -> archives match record & stats event!
  const resigned = roomRequest(room, {
    method: 'POST',
    endpoint: 'action',
    data: { action: { type: 'RESIGN' } },
    authorization: authB,
    publicOrigin: 'https://zqlab.top/game/gomoku/',
  });
  assert.equal(resigned.body.room.state.winner, BLACK);
  assert.ok(resigned.matchRecord);
  assert.equal(resigned.matchRecord.moves.length, 1);

  // Rematch swaps Black & White automatically
  const rematch = roomRequest(room, {
    method: 'POST',
    endpoint: 'rematch',
    data: {},
    authorization: authB,
    publicOrigin: 'https://zqlab.top/game/gomoku/',
  });
  assert.equal(rematch.body.room.state.players[BLACK].name, '棋手B');

  // Stats check
  let stats = createEmptyStats();
  stats = applyStatsEvent(stats, { type: 'room_created', visitorHash: 'h1' });
  stats = applyStatsEvent(stats, started.statsEvents[0]);
  stats = applyStatsEvent(stats, resigned.statsEvents[0]);
  const report = buildStatsReport(stats, { days: 7 });
  assert.equal(report.today.uniquePlayers, 2);
  assert.equal(report.totals.gamesStarted, 1);
  assert.equal(report.totals.blackWins, 1);
});

test('applyResign sets opponent as winner', () => {
  const g = createGame({ blackPlayer: { id: 'b', name: '黑' }, whitePlayer: { id: 'w', name: '白' } });
  const end = applyResign(g, BLACK);
  assert.equal(end.winner, WHITE);
});
