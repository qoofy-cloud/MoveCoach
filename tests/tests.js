import { test, assert } from './harness.js';
import { Chess } from '../vendor/chess.js/chess.js';
import { CONFIG } from '../js/config.js';
import {
  classifyLoss, winChance, winChanceLoss, moveAccuracy, engineScoreToWhite, formatScore, sideAccuracy, atLeast,
} from '../js/classify.js';
import { parsePgn, parseClock, parseTimeControl, tokenizeMovetext, splitGames, PgnError } from '../js/pgn.js';
import {
  validateUsername, monthUrl, monthsBack, parseMonthResponse, fetchMonth, fetchMonths, ApiError, parseMonthValue,
} from '../js/chesscom.js';
import { explainMove, detectPhase, materialDropAlongPv, pvToSan } from '../js/explain.js';
import { parseInfoLine, parseBestMove, CancelledError } from '../js/engine.js';
import { buildResult, analyzeGame, terminalScore, isLowTime } from '../js/analyzer.js';
import { buildReport, pickFocus } from '../js/report.js';
import { resultCache } from '../js/cache.js';
import { SAMPLE_PGN } from '../js/sample.js';
import { soundForSan } from '../js/sound.js';
import { sacrificeValue, isBrilliant, isGreat, isGreatCandidate, isMiss, estimateRating } from '../js/special.js';
import { isBookPosition } from '../js/book.js';
import { gameToPgn, encodeShare, decodeShare, shareCodeFromHash } from '../js/share.js';
import { EnginePool } from '../js/engine.js';

// ------------------------------------------------------------------ classification
test('winChance: 50% at 0 cp, symmetric, monotonic, mate near 100', () => {
  assert.near(winChance({ cp: 0 }), 50);
  assert.near(winChance({ cp: 300 }) + winChance({ cp: -300 }), 100, 1e-9);
  assert.ok(winChance({ cp: 100 }) < winChance({ cp: 200 }));
  assert.ok(winChance({ mate: 3, side: 'w' }) > 99);
  assert.ok(winChance({ mate: 3, side: 'w' }, 'b') < 1);
});

test('classifyLoss: threshold boundaries from config', () => {
  const t = CONFIG.classification;
  assert.equal(classifyLoss(0), 'best');
  assert.equal(classifyLoss(t.best), 'best');
  assert.equal(classifyLoss(t.best + 0.01), 'excellent');
  assert.equal(classifyLoss(t.excellent + 0.01), 'good');
  assert.equal(classifyLoss(t.good), 'good');
  assert.equal(classifyLoss(t.good + 0.01), 'inaccuracy');
  assert.equal(classifyLoss(t.inaccuracy), 'inaccuracy');
  assert.equal(classifyLoss(t.inaccuracy + 0.01), 'mistake');
  assert.equal(classifyLoss(t.mistake), 'mistake');
  assert.equal(classifyLoss(t.mistake + 0.01), 'blunder');
  assert.equal(classifyLoss(100), 'blunder');
});

test('classifyLoss: rejects invalid input', () => {
  assert.throws(() => classifyLoss(-1), /non-negative/);
  assert.throws(() => classifyLoss(NaN), /non-negative/);
  assert.throws(() => classifyLoss(undefined), /non-negative/);
});

test('winChanceLoss: best move is zero loss, never negative, uses mover POV', () => {
  const base = { evalBefore: { cp: 0 }, evalAfter: { cp: -300 }, color: 'w', playedUci: 'e2e4', bestUci: 'd2d4' };
  assert.ok(winChanceLoss(base) > 15);
  assert.equal(winChanceLoss({ ...base, bestUci: 'e2e4' }), 0);
  assert.equal(winChanceLoss({ ...base, evalAfter: { cp: 500 } }), 0);
  // same eval swing is a loss for Black only if it goes the other way
  assert.equal(winChanceLoss({ ...base, color: 'b' }), 0);
});

test('winChanceLoss: missing a forced mate is a large loss; keeping equal mate is none', () => {
  const miss = winChanceLoss({ evalBefore: { mate: 2, side: 'w' }, evalAfter: { cp: 100 }, color: 'w', playedUci: 'a2a3', bestUci: 'h5f7' });
  assert.ok(miss > 20);
  const keep = winChanceLoss({ evalBefore: { mate: 2, side: 'w' }, evalAfter: { mate: 4, side: 'w' }, color: 'w', playedUci: 'a2a3', bestUci: 'h5f7' });
  assert.equal(keep, 0);
});

test('moveAccuracy: 100 at no loss, decreasing, clamped 0..100', () => {
  assert.ok(moveAccuracy(0) > 99.9 && moveAccuracy(0) <= 100);
  assert.ok(moveAccuracy(10) < moveAccuracy(5));
  assert.equal(moveAccuracy(100), 0);
  assert.equal(sideAccuracy([]), null);
  // plain mean 90, harmonic mean 88.89, blended
  assert.near(sideAccuracy([{ accuracy: 80 }, { accuracy: 100 }]), (90 + 2 / (1 / 80 + 1 / 100)) / 2);
});

test('engineScoreToWhite / formatScore', () => {
  assert.deepEqual(engineScoreToWhite({ cp: 50 }, 'b'), { cp: -50 });
  assert.deepEqual(engineScoreToWhite({ mate: 3 }, 'b'), { mate: 3, side: 'b' });
  assert.deepEqual(engineScoreToWhite({ mate: -2 }, 'b'), { mate: 2, side: 'w' });
  assert.equal(engineScoreToWhite(null, 'w'), null);
  assert.equal(engineScoreToWhite({ cp: 'abc' }, 'w'), null);
  assert.equal(formatScore({ cp: 35 }), '+0.35');
  assert.equal(formatScore({ cp: 35 }, 'b'), '-0.35');
  assert.equal(formatScore({ mate: 3, side: 'w' }), 'M3');
  assert.equal(formatScore({ mate: 3, side: 'w' }, 'b'), '-M3');
  assert.equal(formatScore({ mate: 0, side: 'w' }), '#');
  assert.ok(atLeast('blunder', 'mistake') && !atLeast('good', 'inaccuracy'));
});

// ------------------------------------------------------------------ PGN
test('parsePgn: sample game parses fully', () => {
  const { games, errors } = parsePgn(SAMPLE_PGN);
  assert.equal(errors.length, 0);
  assert.equal(games.length, 1);
  assert.equal(games[0].moves.length, 33);
  assert.equal(games[0].white, 'Morphy, Paul');
  assert.equal(games[0].moves.at(-1).san, 'Rd8#');
});

test('parsePgn: clocks, comments, NAGs, variations and annotations', () => {
  const pgn = `[White "A"]\n[Black "B"]\n[TimeControl "600+5"]\n\n1. e4 {[%clk 0:09:58.3]} e5! {[%clk 0:09:55]} 2. Nf3 $1 (2. f4 exf4 {x}) 2... Nc6 ; line comment\n3. Bb5 {[%clk 0:00:09]} 1-0`;
  const g = parsePgn(pgn).games[0];
  assert.deepEqual(g.moves.map((m) => m.san), ['e4', 'e5', 'Nf3', 'Nc6', 'Bb5']);
  assert.near(g.moves[0].clock, 598.3);
  assert.equal(g.moves[1].clock, 595);
  assert.equal(g.moves[2].clock, null);
  assert.equal(g.moves[4].clock, 9);
  assert.ok(g.hasClocks);
  assert.deepEqual(g.timeControl, { base: 600, inc: 5 });
  assert.equal(g.result, '1-0');
});

test('parsePgn: several games, one broken', () => {
  const pgn = `[White "A"]\n[Black "B"]\n\n1. e4 e5 *\n\n[White "C"]\n[Black "D"]\n\n1. e4 e4 *\n`;
  const { games, errors } = parsePgn(pgn);
  assert.equal(games.length, 2);
  assert.equal(games[0].valid, true);
  assert.equal(games[1].valid, false);
  assert.equal(errors.length, 1);
  assert.match(errors[0].message, /Illegal or unreadable move "e4"/);
});

test('parsePgn: malformed input gives clear errors', () => {
  assert.throws(() => parsePgn(''), /empty/);
  assert.throws(() => parsePgn('   \n  '), /empty/);
  assert.throws(() => parsePgn(null), /empty/);
  assert.throws(() => parsePgn('hello world, this is not chess'), /could not be read/);
  assert.throws(() => parsePgn('1. e4 e5 2. Ke4'), /Illegal or unreadable move "Ke4" \(move 2, ply 3\)/);
  assert.throws(() => parsePgn('1. e4 {never closed e5'), /Unterminated/);
  assert.throws(() => parsePgn('1. e4 (1. d4 e5'), /Unbalanced|could not be read/);
  assert.throws(() => parsePgn('[White "A"]\n[Black "B"]\n\n*'), /No moves/);
  assert.throws(() => parsePgn('[Variant "Crazyhouse"]\n\n1. e4 e5'), /Unsupported variant/);
  assert.throws(() => parsePgn('[FEN "not a fen"]\n[SetUp "1"]\n\n1. e4'), /FEN/);
});

test('parsePgn: custom FEN start', () => {
  const g = parsePgn('[FEN "4k3/8/8/8/8/8/4P3/4K3 w - - 0 1"]\n[SetUp "1"]\n\n1. e4 Kd7 2. e5').games[0];
  assert.equal(g.valid, true);
  assert.equal(g.moves.length, 3);
});

test('tokenizer helpers', () => {
  assert.equal(parseClock('1:02:03.5'), 3723.5);
  assert.equal(parseClock('garbage'), null);
  assert.equal(parseTimeControl('1/86400'), null);
  assert.equal(parseTimeControl('180+2').inc, 2);
  assert.equal(parseTimeControl(undefined), null);
  assert.equal(tokenizeMovetext('1.e4 e5 2.Nf3').tokens.length, 3);
  assert.throws(() => tokenizeMovetext('1. e4 )'), PgnError ? /Unexpected/ : /./);
  assert.equal(splitGames('').length, 0);
});

// ------------------------------------------------------------------ Chess.com API
test('validateUsername', () => {
  assert.equal(validateUsername('  Hikaru '), 'Hikaru');
  for (const bad of ['', '   ', 'a', 'bad name', 'x/../y', '<script>', null]) {
    const e = assert.throws(() => validateUsername(bad), /./);
    assert.equal(e.kind, 'invalid_username');
  }
});

test('monthUrl / monthsBack / parseMonthValue', () => {
  assert.equal(monthUrl('Hikaru', 2024, 3), 'https://api.chess.com/pub/player/hikaru/games/2024/03');
  assert.throws(() => monthUrl('a', 2024, 13), /Invalid month/);
  assert.throws(() => monthUrl('a', 1999, 1), /Invalid year/);
  assert.deepEqual(monthsBack(2024, 1, 2), [{ year: 2024, month: 1 }, { year: 2023, month: 12 }, { year: 2023, month: 11 }]);
  assert.deepEqual(parseMonthValue('2024-03'), { year: 2024, month: 3 });
  assert.throws(() => parseMonthValue(''), /pick a month/);
});

test('parseMonthResponse: good, skipped and malformed', () => {
  const r = parseMonthResponse({
    games: [
      { pgn: '1. e4 e5', end_time: 5, white: { username: 'a' }, black: { username: 'b' }, rules: 'chess', time_class: 'blitz' },
      { pgn: '1. e4 e5', end_time: 9, rules: 'chess' },
      { pgn: '', rules: 'chess' },
      { rules: 'chess' },
      { pgn: '1. e4', rules: 'chess960' },
      null,
      'junk',
    ],
  });
  assert.equal(r.games.length, 2);
  assert.equal(r.skipped, 5);
  assert.equal(r.games[0].endTime, 9); // newest first
  assert.equal(r.games[1].white.username, 'a');
  for (const bad of [null, undefined, 5, 'x', {}, { games: 'no' }]) {
    const e = assert.throws(() => parseMonthResponse(bad), /unexpected format/);
    assert.equal(e.kind, 'bad_response');
  }
});

const resp = (status, body, headers = {}) => ({
  status, ok: status >= 200 && status < 300,
  headers: { get: (k) => headers[k] ?? null },
  json: async () => { if (body === undefined) throw new SyntaxError('bad json'); return body; },
});
const quick = { sleep: async () => {}, api: { ...CONFIG.api, rateLimitRetries: 2, delayMs: 0 } };

test('fetchMonth: HTTP errors map to clear messages', async () => {
  const kind = async (r) => (await assert.rejects(fetchMonth('someone', 2024, 3, { ...quick, fetchImpl: async () => r }))).kind;
  assert.equal(await kind(resp(404, {})), 'not_found');
  assert.equal(await kind(resp(410, {})), 'gone');
  assert.equal(await kind(resp(500, {})), 'bad_response');
  assert.equal(await kind(resp(200, undefined)), 'bad_response');
  assert.equal(await kind(resp(200, { nope: 1 })), 'bad_response');
  const e = await assert.rejects(fetchMonth('ghost', 2024, 3, { ...quick, fetchImpl: async () => resp(404, {}) }));
  assert.match(e.message, /no player named "ghost"/);
  const net = await assert.rejects(fetchMonth('x1', 2024, 3, { ...quick, fetchImpl: async () => { throw new TypeError('Failed to fetch'); } }));
  assert.equal(net.kind, 'network');
});

test('fetchMonth: rate limit retries then succeeds, or gives up with a clear message', async () => {
  let n = 0;
  const waits = [];
  const ok = await fetchMonth('someone', 2024, 3, {
    api: quick.api, sleep: async (ms) => waits.push(ms),
    fetchImpl: async () => (++n < 3 ? resp(429, {}, { 'Retry-After': '2' }) : resp(200, { games: [] })),
  });
  assert.equal(n, 3);
  assert.deepEqual(waits, [2000, 2000]);
  assert.equal(ok.games.length, 0);
  n = 0;
  const e = await assert.rejects(fetchMonth('someone', 2024, 3, { ...quick, fetchImpl: async () => { n++; return resp(429, {}); } }));
  assert.equal(e.kind, 'rate_limited');
  assert.match(e.message, /rate-limiting/);
  assert.equal(n, 3);
});

test('fetchMonths: sequential with delay; empty month gives no_games error', async () => {
  const log = [];
  let active = 0;
  let maxActive = 0;
  const deps = {
    api: { ...CONFIG.api, delayMs: 123 },
    sleep: async (ms) => log.push(`sleep ${ms}`),
    fetchImpl: async (url) => {
      active++; maxActive = Math.max(maxActive, active);
      await Promise.resolve();
      log.push(url.slice(-7));
      active--;
      return resp(200, { games: url.endsWith('03') ? [{ pgn: '1. e4 e5', rules: 'chess', end_time: 1 }] : [] });
    },
  };
  const r = await fetchMonths('someone', monthsBack(2024, 3, 1), deps);
  assert.equal(maxActive, 1);
  assert.deepEqual(log, ['2024/03', 'sleep 123', '2024/02']);
  assert.equal(r.games.length, 1);
  const e = await assert.rejects(fetchMonths('someone', [{ year: 2020, month: 1 }], { ...deps, fetchImpl: async () => resp(200, { games: [] }) }));
  assert.equal(e.kind, 'no_games');
  assert.match(e.message, /No standard-chess games found/);
});

// ------------------------------------------------------------------ explanations
function mk(fen, san, extra = {}) {
  const c = new Chess(fen);
  const m = c.move(san);
  return {
    san: m.san, uci: m.from + m.to + (m.promotion || ''), color: m.color, from: m.from, to: m.to,
    captured: m.captured || null, fenBefore: fen, fenAfter: c.fen(), ...extra,
  };
}
const explain = (fen, san, o) => explainMove({ move: mk(fen, san), cat: 'blunder', pvBefore: [], pvAfter: [], ...o });

test('explain: nothing for good moves', () => {
  const r = explainMove({ move: mk(new Chess().fen(), 'e4'), cat: 'good', evalBefore: { cp: 0 }, evalAfter: { cp: 0 } });
  assert.equal(r, null);
});

test('explain: missed forced mate', () => {
  const fen = '7k/8/6K1/8/8/8/8/R7 w - - 0 1';
  const r = explain(fen, 'Kf6', { evalBefore: { mate: 2, side: 'w' }, evalAfter: { cp: 900 }, bestUci: 'a1a8', pvBefore: ['a1a8'] });
  assert.equal(r.type, 'missed-mate');
  assert.equal(r.certainty, 'engine');
  assert.match(r.headline, /checkmate in 2/);
  assert.match(r.lines.join(' '), /Ra8/);
});

test('explain: allowed forced mate against the mover', () => {
  const fen = '6k1/5ppp/8/8/8/8/5PPP/3R2K1 w - - 0 1';
  const r = explain(fen, 'Rd2', { evalBefore: { cp: 300 }, evalAfter: { mate: 1, side: 'b' }, pvAfter: ['g8f8'] });
  assert.equal(r.type, 'allowed-mate');
  assert.match(r.headline, /checkmate against you in 1/);
});

test('explain: hanging piece captured by a pawn', () => {
  const fen = '4k3/8/3p4/8/8/8/4Q3/4K3 w - - 0 1';
  const r = explain(fen, 'Qe5', { evalBefore: { cp: 900 }, evalAfter: { cp: -100 }, bestUci: 'e2e5', pvAfter: ['d6e5'] });
  assert.equal(r.type, 'hanging-piece');
  assert.match(r.lines.join(' '), /queen/);
  assert.match(r.lines.join(' '), /e5/);
  assert.equal(r.certainty, 'pattern');
  assert.match(r.lines.join(' ') + r.headline, /may|suggests/); // hedged wording
});

test('explain: fork (knight check + attacked rook)', () => {
  const fen = '4k3/8/8/8/1n6/8/7P/R3K3 w - - 0 1';
  const r = explain(fen, 'h3', { evalBefore: { cp: 0 }, evalAfter: { cp: -400 }, bestUci: 'e1d1', pvAfter: ['b4c2', 'e1d1', 'c2a1'] });
  assert.equal(r.type, 'fork-or-check');
  assert.match(r.lines[0], /Nc2\+/);
  assert.match(r.headline, /may have allowed a fork/);
});

test('explain: missed capture of an undefended piece', () => {
  const fen = '4k3/8/8/3q4/8/8/8/3QK3 w - - 0 1';
  const r = explain(fen, 'Ke2', { evalBefore: { cp: 900 }, evalAfter: { cp: 0 }, bestUci: 'd1d5', pvAfter: ['d5d1', 'e2d1'] });
  assert.equal(r.type, 'missed-capture');
  assert.match(r.lines[0], /Qxd5\+?/);
  assert.match(r.lines[0], /undefended/);
});

test('explain: gave away a winning position, no tactic found', () => {
  const fen = new Chess().fen();
  const r = explain(fen, 'a3', { evalBefore: { cp: 800 }, evalAfter: { cp: 100 }, bestUci: 'e2e4', pvAfter: ['e7e5'] });
  assert.equal(r.type, 'threw-advantage');
  assert.equal(r.certainty, 'engine');
});

test('explain: unexplained inaccuracy says only what the engine found', () => {
  const fen = new Chess().fen();
  const r = explainMove({ move: mk(fen, 'a3'), cat: 'inaccuracy', evalBefore: { cp: 30 }, evalAfter: { cp: -20 }, bestUci: 'e2e4', pvBefore: ['e2e4'], pvAfter: ['e7e5'] });
  assert.equal(r.type, 'unclassified');
  assert.equal(r.certainty, 'none');
  assert.match(r.lines[0], /The engine preferred e4/);
  assert.match(r.lines[0], /does not guess/);
});

test('explain: garbage engine data never throws', () => {
  const fen = new Chess().fen();
  const r = explainMove({ move: mk(fen, 'a3'), cat: 'blunder', evalBefore: { cp: 0 }, evalAfter: { cp: -500 }, bestUci: 'zzzz', pvBefore: ['zz', null], pvAfter: ['e2e4', 'xx'] });
  assert.ok(r && r.type);
  const r2 = explainMove({ move: mk(fen, 'a3'), cat: 'blunder', evalBefore: { cp: 0 }, evalAfter: { cp: -500 }, bestUci: undefined });
  assert.ok(r2);
});

test('explain helpers: phase, material drop, pv to SAN', () => {
  assert.equal(detectPhase(new Chess().fen()), 'opening');
  assert.equal(detectPhase('r1bq1rk1/pp2bppp/2n1pn2/2pp4/3P4/2PBPN2/PP1N1PPP/R1BQ1RK1 w - - 0 12'), 'middlegame');
  assert.equal(detectPhase('4k3/8/8/8/8/8/4P3/R3K2R w - - 0 40'), 'endgame');
  const { drop, plies } = materialDropAlongPv('4k3/8/3p4/8/8/8/4Q3/4K3 b - - 0 1', ['e8d8'], 'w', 4);
  assert.equal(drop, 0);
  assert.equal(plies, 1);
  assert.deepEqual(pvToSan(new Chess().fen(), ['e2e4', 'e7e5', 'bad']), ['e4', 'e5']);
  assert.deepEqual(pvToSan('garbage', ['e2e4']), []);
});

// ------------------------------------------------------------------ engine parsing
test('engine output parsing', () => {
  const i = parseInfoLine('info depth 12 seldepth 18 multipv 1 score cp -34 nodes 5000 nps 100000 time 50 pv e2e4 e7e5 g1f3');
  assert.equal(i.depth, 12);
  assert.deepEqual(i.score, { cp: -34 });
  assert.deepEqual(i.pv, ['e2e4', 'e7e5', 'g1f3']);
  assert.deepEqual(parseInfoLine('info depth 5 score mate -2 pv a1a2').score, { mate: -2 });
  assert.equal(parseInfoLine('info depth 5 score cp 10 lowerbound pv a1a2'), null);
  assert.equal(parseInfoLine('info depth 5 multipv 2 score cp 10 pv a1a2'), null);
  assert.equal(parseInfoLine('info string NNUE evaluation using nn.nnue'), null);
  assert.equal(parseInfoLine('readyok'), null);
  assert.equal(parseInfoLine(undefined), null);
  assert.equal(parseBestMove('bestmove e2e4 ponder e7e5'), 'e2e4');
  assert.equal(parseBestMove('bestmove (none)'), null);
  assert.equal(parseBestMove('info foo'), null);
});

// ------------------------------------------------------------------ analyzer
test('terminalScore and low-time detection', () => {
  const g = parsePgn(SAMPLE_PGN).games[0];
  assert.deepEqual(terminalScore(g.moves.at(-1).fenAfter), { mate: 0, side: 'w' });
  assert.equal(terminalScore(g.moves[0].fenBefore), null);
  assert.deepEqual(terminalScore('7k/5Q2/6K1/8/8/8/8/8 b - - 0 1'), { cp: 0 }); // stalemate
  assert.equal(isLowTime(null, {}), false);
  assert.equal(isLowTime(10, {}), true);
  assert.equal(isLowTime(50, { timeControl: { base: 600 } }), true); // 10% of 600 = 60
  assert.equal(isLowTime(70, { timeControl: { base: 600 } }), false);
});

test('buildResult / analyzeGame with a fake engine', async () => {
  const g = parsePgn(SAMPLE_PGN).games[0];
  const calls = [];
  const fake = {
    async analyze(fen, preset) {
      calls.push(fen);
      return { score: { cp: 0 }, bestmove: null, pv: [], depth: preset.depth };
    },
  };
  const progress = [];
  const res = await analyzeGame(g, fake, { presetKey: 'fast', onProgress: (p) => progress.push(p.done) });
  assert.equal(res.moves.length, 33);
  assert.equal(progress.at(-1), 34);
  assert.equal(calls.length, 33); // final checkmate position is not sent to the engine
  assert.ok(res.accuracy.w != null && res.accuracy.b != null);
  assert.equal(Object.values(res.counts.w).reduce((s, n) => s + n, 0), 17);
  assert.equal(res.meta.targetDepth, CONFIG.depthPresets.fast.depth);
  assert.equal(res.winChances.length, 34);
  // Final move delivered mate: engine eval before was 0, after is mate for White -> no loss
  assert.ok(['best', 'brilliant'].includes(res.moves.at(-1).cat), res.moves.at(-1).cat);
});

test('analyzeGame: cancellation and invalid game', async () => {
  const g = parsePgn(SAMPLE_PGN).games[0];
  const eng = { async analyze() { throw new CancelledError(); } };
  await assert.rejects(analyzeGame(g, eng, { presetKey: 'fast' }), (e) => e.name === 'CancelledError');
  await assert.rejects(analyzeGame({ valid: false, error: 'bad' }, eng, { presetKey: 'fast' }), (e) => /bad/.test(e.message));
  await assert.rejects(analyzeGame(g, eng, { presetKey: 'nope' }), (e) => /Unknown depth preset/.test(e.message));
});

test('buildResult classifies a blunder using engine positions', () => {
  const g = parsePgn('1. e4 e5 2. Qh5 Nc6 3. Qxf7+ *').games[0];
  const pos = g.moves.map(() => ({ score: { cp: 20 }, best: null, pv: [], depth: 10 }));
  pos.push({ score: { cp: 20 }, best: null, pv: [], depth: 10 });
  pos[2] = { score: { cp: 30 }, best: 'g1f3', pv: ['g1f3'], depth: 10 }; // before 2.Qh5
  pos[3] = { score: { cp: -350 }, best: 'g8f6', pv: ['g8f6', 'h5e5'], depth: 10 }; // after 2.Qh5
  const res = buildResult(g, pos);
  const m = res.moves[2];
  assert.equal(m.san, 'Qh5');
  assert.equal(m.cat, 'blunder');
  assert.equal(m.bestSan, 'Nf3');
  assert.ok(m.explanation && m.explanation.type);
  assert.ok(res.accuracy.w < 99);
});

// ------------------------------------------------------------------ report
function fakeEntry(white, black, result, moves) {
  return {
    game: { id: white + black + Math.random(), white, black, result },
    result: { moves: moves.map((m, i) => ({ ply: i + 1, accuracy: 100, loss: 0, cat: 'best', phase: 'middlegame', lowTime: false, clock: null, explanation: null, ...m })) },
  };
}
const bad = (color, type, extra = {}) => ({ color, cat: 'blunder', accuracy: 10, explanation: { type, tags: [type] }, ...extra });

test('report: focus detection', () => {
  const games = [{ white: 'Me', black: 'A' }, { white: 'B', black: 'me' }, { white: 'Me', black: 'C' }];
  assert.equal(pickFocus(games, ''), 'me');
  assert.equal(pickFocus(games, ' Zed '), 'zed');
  assert.equal(pickFocus([{ white: 'A', black: 'B' }, { white: 'C', black: 'D' }], ''), null);
  assert.equal(pickFocus([{ white: 'A', black: 'B' }], ''), null);
});

test('report: aggregates phases, colours, time pressure, types and gives at most three recommendations', () => {
  const entries = [];
  for (let i = 0; i < 4; i++) {
    const moves = [];
    for (let k = 0; k < 20; k++) moves.push({ color: 'w', phase: 'opening' });
    for (let k = 0; k < 20; k++) moves.push({ color: 'w', phase: 'middlegame', clock: 100 });
    moves.push(bad('w', 'hanging-piece', { phase: 'middlegame', clock: 5, lowTime: true }));
    moves.push(bad('w', 'hanging-piece', { phase: 'middlegame', clock: 4, lowTime: true }));
    for (let k = 0; k < 4; k++) moves.push({ color: 'w', phase: 'middlegame', clock: 6, lowTime: true });
    moves.push(bad('w', 'fork-or-check', { phase: 'endgame' }));
    for (let k = 0; k < 20; k++) moves.push({ color: 'w', phase: 'endgame', clock: 50 });
    for (let k = 0; k < 30; k++) moves.push({ color: 'b', phase: 'middlegame' }); // opponent moves are ignored
    entries.push(fakeEntry('Me', 'Opp' + i, i % 2 ? '1-0' : '0-1', moves));
  }
  const r = buildReport(entries, 'me');
  assert.equal(r.games, 4);
  assert.equal(r.pooled, false);
  assert.equal(r.overall.moves, 4 * 67);
  assert.equal(r.phases.opening.mistakes, 0);
  assert.equal(r.phases.middlegame.mistakes, 8);
  assert.equal(r.types[0].type, 'hanging-piece');
  assert.equal(r.types[0].count, 8);
  assert.equal(r.colors.w.record.win + r.colors.w.record.loss, 4);
  assert.equal(r.colors.b.games, 0);
  assert.ok(r.time.hasClocks && r.time.enough);
  assert.ok(r.time.ratio > 1.5);
  assert.ok(r.recommendations.length >= 1 && r.recommendations.length <= 3);
  assert.ok(r.recommendations.every((x) => x.title && x.advice && x.evidence));
  const ids = r.recommendations.map((x) => x.id);
  assert.ok(ids.includes('hanging-piece') && ids.includes('time'), 'got ' + ids);
  assert.ok(!r.smallSample);
});

test('report: no clock data, tiny sample and no mistakes are reported honestly', () => {
  const r = buildReport([fakeEntry('A', 'B', '1-0', [{ color: 'w' }, { color: 'b' }, { color: 'w' }])], 'a');
  assert.equal(r.time.hasClocks, false);
  assert.ok(r.smallSample);
  assert.equal(r.types.length, 0);
  assert.ok(r.recommendations.length >= 1);
  assert.ok(r.recommendations.some((x) => x.id === 'more-games' || x.id === 'few-mistakes'));
  const empty = buildReport([], '');
  assert.equal(empty.games, 0);
  assert.equal(empty.overall.accuracy, null);
});

test('report: games without the focus player are left out; no focus pools both sides', () => {
  const e1 = fakeEntry('A', 'B', '1-0', [{ color: 'w' }, { color: 'b' }]);
  const e2 = fakeEntry('C', 'D', '1-0', [{ color: 'w' }, { color: 'b' }]);
  const r = buildReport([e1, e2], 'a');
  assert.equal(r.games, 1);
  assert.equal(r.skippedGames, 1);
  const pooled = buildReport([e1, e2], '');
  assert.equal(pooled.pooled, true);
  assert.equal(pooled.overall.moves, 4);
});

// ------------------------------------------------------------------ cache
test('cache: round trip, version check, corrupt data, LRU limit', () => {
  const real = CONFIG.cache.keyPrefix;
  const realMax = CONFIG.cache.maxEntries;
  CONFIG.cache.keyPrefix = 'movecoach-test:';
  CONFIG.cache.maxEntries = 3;
  try {
    resultCache.clear();
    const v = CONFIG.cache.logicVersion;
    assert.equal(resultCache.get('movecoach-test:missing'), null);
    for (let i = 0; i < 5; i++) assert.ok(resultCache.set('movecoach-test:k' + i, { version: v, n: i }));
    assert.equal(resultCache.size(), 3);
    assert.equal(resultCache.get('movecoach-test:k0'), null);
    assert.equal(resultCache.get('movecoach-test:k4').n, 4);
    resultCache.set('movecoach-test:old', { version: v + 1 });
    assert.equal(resultCache.get('movecoach-test:old'), null);
    localStorage.setItem('movecoach-test:bad', '{not json');
    assert.equal(resultCache.get('movecoach-test:bad'), null);
    localStorage.removeItem('movecoach-test:bad');
  } finally {
    resultCache.clear();
    CONFIG.cache.keyPrefix = real;
    CONFIG.cache.maxEntries = realMax;
  }
});

// ------------------------------------------------------------------ sound
test('soundForSan: picks the right cue and tolerates missing input', () => {
  assert.equal(soundForSan('e4'), 'move');
  assert.equal(soundForSan('Nxf3'), 'capture');
  assert.equal(soundForSan('exd5'), 'capture');
  assert.equal(soundForSan('Bb5+'), 'check');
  assert.equal(soundForSan('Qxf7+'), 'check');
  assert.equal(soundForSan('Qh7#'), 'mate');
  assert.equal(soundForSan('O-O'), 'castle');
  assert.equal(soundForSan('O-O-O+'), 'check');
  assert.equal(soundForSan(undefined), 'move');
});

// ------------------------------------------------------------------ special labels and rating
test('brilliant: the Opera game queen sacrifice counts, a quiet move does not', () => {
  const g = parsePgn(SAMPLE_PGN).games[0];
  const qb8 = g.moves.find((m) => m.san === 'Qb8+');
  assert.ok(sacrificeValue(qb8) >= 5);
  const mate = { mate: 2, side: 'w' };
  assert.ok(isBrilliant({ move: qb8, loss: 0, evalBefore: mate, evalAfter: { mate: 1, side: 'w' } }));
  assert.equal(sacrificeValue(g.moves[0]), 0);
  assert.ok(!isBrilliant({ move: g.moves[0], loss: 0, evalBefore: { cp: 20 }, evalAfter: { cp: 20 } }));
});

test('great: needs a clear gap; recaptures are not candidates', () => {
  const g = parsePgn('1. e4 d5 2. exd5 Qxd5 *').games[0];
  const eq = { cp: 0 };
  assert.ok(isGreat({ move: g.moves[0], gap: 30, evalAfter: eq }));
  assert.ok(!isGreat({ move: g.moves[0], gap: 5, evalAfter: eq }));
  assert.ok(!isGreatCandidate({ move: g.moves[3], prevMove: g.moves[2], evalBefore: eq }));
});

test('miss: only right after an opponent error, when the winning chance is let go', () => {
  const base = { color: 'w', loss: 30, prevCat: 'blunder', evalBefore: { cp: 500 }, evalAfter: { cp: 0 } };
  assert.ok(isMiss(base));
  assert.ok(!isMiss({ ...base, prevCat: 'best' }));
  assert.ok(!isMiss({ ...base, evalBefore: { cp: 0 } }));
  assert.ok(!isMiss({ ...base, loss: 5 }));
});
test('book: main lines are recognised, odd moves are not', () => {
  assert.ok(isBookPosition(parsePgn('1. e4 c5 *').games[0].moves[1].fenAfter));
  assert.ok(!isBookPosition(parsePgn('1. h4 a5 *').games[0].moves[1].fenAfter));
});

test('estimateRating: rises with accuracy, null for very short games', () => {
  assert.equal(estimateRating(90, 5), null);
  assert.equal(estimateRating(null, 30), null);
  assert.ok(estimateRating(95, 30) > estimateRating(75, 30));
  assert.equal(estimateRating(100, 30), 2900);
  assert.equal(estimateRating(0, 30), 100);
  // a known player rating anchors the estimate
  assert.equal(estimateRating(77, 30, '1200'), 1200);
  assert.ok(estimateRating(90, 30, '1200') > 1200 && estimateRating(90, 30, '1200') <= 1600);
});
// ------------------------------------------------------------------ share links
test('share: a game survives PGN -> link -> PGN unchanged', async () => {
  const g = parsePgn(SAMPLE_PGN).games[0];
  const pgn = gameToPgn(g);
  const again = parsePgn(pgn).games[0];
  assert.ok(again.valid);
  assert.deepEqual(again.moves.map((m) => m.san), g.moves.map((m) => m.san));
  assert.equal(again.white, g.white);
  const code = await encodeShare({ pgn, ply: 7, preset: 'fast', me: 'Morphy, Paul' });
  assert.match(code, /^[zr][A-Za-z0-9_-]+$/);
  assert.ok(code.length < 1500, `link too long: ${code.length}`);
  const data = await decodeShare(code);
  assert.equal(data.pgn, pgn);
  assert.equal(data.ply, 7);
  assert.equal(data.preset, 'fast');
  assert.equal(data.me, 'Morphy, Paul');
});

test('share: games that start from a custom position or with Black to move', async () => {
  const g = parsePgn('[SetUp "1"]\n[FEN "7k/8/6K1/8/8/8/8/R7 b - - 0 40"]\n\n40... Kg8 41. Ra8# 1-0').games[0];
  assert.ok(g.valid);
  const again = parsePgn(gameToPgn(g)).games[0];
  assert.ok(again.valid);
  assert.deepEqual(again.moves.map((m) => m.san), ['Kg8', 'Ra8#']);
});

test('share: damaged, wrong-shaped and oversized links are rejected, not crashed on', async () => {
  assert.equal(await decodeShare(''), null);
  assert.equal(await decodeShare('z'), null);
  assert.equal(await decodeShare('zNOT*BASE64'), null);
  assert.equal(await decodeShare('zAAAA'), null);
  assert.equal(await decodeShare('xabc'), null);
  const code = await encodeShare({ pgn: '1. e4 *', ply: 1, preset: 'fast', me: '' });
  assert.equal(await decodeShare(code.slice(0, -6)), null);
  // valid link, wrong shape (no pgn)
  const bytes = new TextEncoder().encode(JSON.stringify({ v: 1, ply: 1 }));
  const raw = 'r' + btoa(String.fromCharCode(...bytes)).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '');
  assert.equal(await decodeShare(raw), null);
  // a huge PGN would expand past the limit
  const big = await encodeShare({ pgn: '1. e4 e5 '.repeat(60000), ply: 0, preset: 'fast', me: '' });
  assert.equal(await decodeShare(big), null);
});

test('share: only a clean #share= hash counts', () => {
  assert.equal(shareCodeFromHash('#share=zAbC_-1'), 'zAbC_-1');
  assert.equal(shareCodeFromHash('#demo'), null);
  assert.equal(shareCodeFromHash('#share=<script>'), null);
  assert.equal(shareCodeFromHash(''), null);
});

// ------------------------------------------------------------------ engine pool
test('engine pool: runs searches side by side but never more than its size, and cancel stops queued work', async () => {
  let running = 0;
  let peak = 0;
  const pool = new EnginePool(3, { WorkerImpl: class { postMessage() {} terminate() {} } });
  // replace the real engines with fakes that just take a little time
  pool.engines.forEach((e) => {
    e.analyze = async () => { running++; peak = Math.max(peak, running); await new Promise((r) => setTimeout(r, 15)); running--; return 'ok'; };
    e.cancel = () => {};
  });
  const results = await Promise.all(Array.from({ length: 9 }, () => pool.analyze('x', {})));
  assert.equal(results.length, 9);
  assert.equal(peak, 3);
  const queued = Array.from({ length: 6 }, () => pool.analyze('x', {}).then(() => 'done', (e) => e.name));
  pool.cancel();
  const settled = await Promise.all(queued);
  assert.ok(settled.includes('CancelledError'), 'queued searches should be cancelled');
});