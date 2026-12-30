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
import { explainMove, detectPhase, materialDropAlongPv, pvToSan, settleLine, tradeText } from '../js/explain.js';
import { parseInfoLine, parseBestMove, CancelledError } from '../js/engine.js';
import { buildResult, analyzeGame, terminalScore, isLowTime } from '../js/analyzer.js';
import { buildOpenings, buildReport, buildTrend, pickFocus } from '../js/report.js';
import { resultCache } from '../js/cache.js';
import { SAMPLE_PGN } from '../js/sample.js';
import { fenToPieces, pieceChanges } from '../js/board.js';
import { soundForSan, soundUrl, SOUNDS } from '../js/sound.js';
import { sacrificeValue, isBrilliant, isGreat, isGreatCandidate, isMiss, estimateRating } from '../js/special.js';
import { isBookPosition } from '../js/book.js';
import { gameToPgn, encodeShare, decodeShare, shareCodeFromHash } from '../js/share.js';
import { EnginePool } from '../js/engine.js';
import * as CG from '../js/coach-game.js';
import { speakable, casual, withoutLines, forListening, sentences, splitForSpeech, phonemeIds } from '../js/voice-text.js';
import { asksAboutMove, findMove, planText, whatIfText } from '../js/coach-talk.js';
import { moveTarget, castleProblem } from '../js/board-input.js';
import { SPAR, goalText, moveVerdict, passed, resultText } from '../js/spar.js';
import { analyzeGame as analyzeWith, endsInRepetition } from '../js/analyzer.js';
import { scanGames, scanGame, openingName } from '../js/scan.js';
import { emptyStore, addScan, grade, streak, pickSession, profile, coachReply, saveStore, loadStore, addDays, parseBackup, visibleStore } from '../js/training.js';
import { gameType } from '../js/types.js';
import { bookmarkCode, gameFromPath, isNewer, isWanted, wantedFromHash } from '../js/quick.js';
import { fetchHistory } from '../js/chesscom.js';
import { fetchArchiveMonths } from '../js/chesscom.js';
import { chatReply } from '../js/chat.js';
import { VOICES, canTryKokoro, kokoroIds, kokoroSounds } from '../js/voices.js';
import { prepareModel } from '../js/kokoro-model.js';
import { gameDate, gameEnding, gameSubtitle, prettyOpening, sideOf } from '../js/gameinfo.js';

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
  // calibrated: a straight line through the average, running to zero below the sampled range
  assert.near(sideAccuracy([{ accuracy: 80 }, { accuracy: 100 }]), 2.05 * 90 - 105.7);
  assert.near(sideAccuracy([{ accuracy: 100 }]), 99.3);
  assert.equal(sideAccuracy([{ accuracy: 0 }]), 0);
  assert.ok(sideAccuracy([{ accuracy: 60 }]) < sideAccuracy([{ accuracy: 75 }]));
  assert.ok(sideAccuracy([{ accuracy: 60 }]) > 0);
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
  const r = explainMove({ move: mk(fen, 'a3'), cat: 'inaccuracy', evalBefore: { cp: 30 }, evalAfter: { cp: -20 }, bestUci: 'h2h3', pvBefore: ['h2h3'], pvAfter: ['a7a6'] });
  assert.equal(r.type, 'unclassified');
  assert.equal(r.certainty, 'none');
  assert.match(r.lines[0], /The engine preferred h3/);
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
  assert.equal(new Set(calls).size, 33); // final checkmate position is not sent to the engine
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
test('soundForSan: picks the right sound and tolerates missing input', async () => {
  const cases = { e4: 'move', 'O-O': 'castle', 'O-O-O': 'castle', Nxf3: 'capture', exd5: 'capture', 'e8=Q': 'promote', 'dxe8=N': 'promote', 'Bb5+': 'check', 'Qxf7+': 'check', 'Qh7#': 'check', 'O-O-O+': 'check', 'e8=Q+': 'check' };
  for (const [san, want] of Object.entries(cases)) assert.equal(soundForSan(san), want, san);
  assert.equal(soundForSan(undefined), 'move');
  if (typeof document !== 'undefined') for (const s of SOUNDS) assert.ok((await fetch(soundUrl(s), { cache: 'no-store' })).ok, `${s} is missing`);
});

test('pieceChanges: finds what travelled for every kind of move', () => {
  const after = (fen, ...moves) => {
    const c = new Chess(fen);
    const a = fenToPieces(c.fen());
    for (const m of moves) c.move(m);
    const go = (x, y) => {
      const r = pieceChanges(x, y);
      return [r.moved.map((m) => m.from + m.to).sort().join(), r.gone.map((p) => p.sq).join(), r.added.map((p) => p.sq).join()].join('|');
    };
    return [go(a, fenToPieces(c.fen())), go(fenToPieces(c.fen()), a)];
  };
  assert.deepEqual(after(new Chess().fen(), 'e4'), ['e2e4||', 'e4e2||']);
  assert.deepEqual(after(new Chess().fen(), 'e4', 'd5'), ['d7d5,e2e4||', 'd5d7,e4e2||']);
  assert.deepEqual(after('4k3/8/8/3p4/4P3/8/8/4K3 w - - 0 1', 'exd5'), ['e4d5|d5|', 'd5e4||d5']);
  assert.deepEqual(after('r3k2r/8/8/8/8/8/8/R3K2R w KQkq - 0 1', 'O-O'), ['e1g1,h1f1||', 'f1h1,g1e1||']);
  assert.deepEqual(after('4k3/8/8/3pP3/8/8/8/4K3 w - d6 0 1', 'exd6'), ['e5d6|d5|', 'd6e5||d5']);
  assert.deepEqual(after('3r1k2/4P3/8/8/8/8/8/4K3 w - - 0 1', 'exd8=Q'), ['e7d8|d8|', 'd8e7||d8']);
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
// ------------------------------------------------------------------ full-history scan and coach
// A fake engine: every position is equal, except that after 3. Qf3 Black is suddenly much better.
const scanEngine = () => ({
  calls: 0,
  async analyze(fen) {
    this.calls++;
    const c = new Chess(fen);
    const m = c.moves({ verbose: true })[0];
    const best = m.from + m.to + (m.promotion || '');
    const bad = fen.startsWith('rnbqkbnr/pppp1ppp/8/4p3/4P3/5Q2/PPPP1PPP/RNB1KBNR b');
    return { score: { cp: bad ? 400 : 0 }, bestmove: best, pv: [best], depth: 9 };
  },
});
const scanPgn = '[White "Me"]\n[Black "You"]\n[Date "2026.01.05"]\n[Result "0-1"]\n\n1. e4 e5 2. Qf3 d6 3. a3 Nf6 0-1';

test('scan: finds only the chosen player\'s mistakes, and skips book moves', async () => {
  const g = parsePgn('[White "Me"]\n[Black "You"]\n[Result "0-1"]\n\n1. e4 e5 2. Qf3 d6 0-1').games[0];
  const engine = scanEngine();
  const r = await scanGame(g, 'b', engine, new Map());
  assert.deepEqual(r.mistakes.map((m) => m.san), ['d6']); // Black's error, never White's Qf3
  assert.equal(r.game.score, 1);
  assert.ok(engine.calls <= 5, `too many searches: ${engine.calls}`); // 3 quick + 2 deeper checks
  const w = await scanGame(g, 'w', scanEngine(), new Map());
  assert.equal(w.mistakes.length, 1);
  assert.equal(w.mistakes[0].san, 'Qf3');
  assert.equal(w.mistakes[0].cat, 'blunder');
});

test('scan: many games share positions, report progress, and can be cancelled', async () => {
  const games = [parsePgn(scanPgn).games[0], parsePgn(scanPgn.replace('01.05', '01.06')).games[0]];
  const engine = scanEngine();
  const seen = [];
  await scanGames(games, 'me', [engine], { onGame: (r, done, total) => seen.push(`${done}/${total}`) });
  assert.deepEqual(seen, ['1/2', '2/2']);
  const once = scanEngine();
  await scanGames([games[0]], 'me', [once]);
  assert.equal(engine.calls, once.calls);
  let name = '';
  await scanGames(games, 'me', [scanEngine()], { signal: { cancelled: true } }).catch((e) => { name = e.name; });
  assert.equal(name, 'CancelledError');
});

test('training: spaced repetition, streak and session picking', () => {
  const store = emptyStore('me');
  const mk = (n, type) => ({ id: `g:${n}`, type, cat: 'blunder', loss: 30, phase: 'opening' });
  addScan(store, {
    game: { id: 'g', date: '2026-01-05', color: 'w', score: 0, opening: 'X', moves: 10, accuracy: 70, mistakes: 0, blunders: 14 },
    mistakes: Array.from({ length: 14 }, (_, n) => mk(n, n < 10 ? 'hanging-piece' : 'missed-capture')),
  });
  assert.equal(pickSession(store, { today: '2026-02-01' }).length, 10);
  assert.equal(new Set(pickSession(store, { today: '2026-02-01' })).size, 10);
  assert.equal(pickSession(store, { area: 'missed-capture', today: '2026-02-01' }).length, 4);
  grade(store, 'g:0', true, '2026-02-01');
  assert.equal(store.items['g:0'].due, '2026-02-02');
  grade(store, 'g:0', true, '2026-02-02');
  assert.equal(store.items['g:0'].due, '2026-02-05');
  grade(store, 'g:0', false, '2026-02-03');
  assert.equal(store.items['g:0'].box, 0);
  assert.equal(streak(store, '2026-02-03'), 3);
  assert.equal(streak(store, '2026-02-05'), 0);
  assert.equal(pickSession(store, { today: '2026-02-03' })[0], 'g:0');
  assert.equal(addDays('2026-12-31', 1), '2027-01-01');
  assert.equal(profile(store).areas[0].key, 'hanging-piece');
  assert.ok(coachReply('focus', store)[0].includes('hanging'));
  assert.ok(coachReply('hello', emptyStore()).length);
  const vague = structuredClone(store);
  for (const i of Object.values(vague.items)) i.type = 'unclassified';
  for (const topic of ['hello', 'focus', 'losing']) assert.ok(!/no simple pattern/i.test(coachReply(topic, vague).join(' ')), topic);
  const memory = new Map();
  const fake = { getItem: (k) => memory.get(k) ?? null, setItem: (k, v) => memory.set(k, v) };
  assert.ok(saveStore(store, fake));
  assert.equal(loadStore(fake).items['g:0'].tries, 3);
  assert.equal(loadStore({ getItem: () => 'junk' }).user, '');
});

test('scan helpers: opening names and the archive list', async () => {
  assert.equal(openingName({ ECOUrl: 'https://www.chess.com/openings/Sicilian-Defense-Open-Dragon-6.Be3' }), 'Sicilian Defense');
  assert.equal(openingName({}), 'Other');
  const months = await fetchArchiveMonths('someone', {
    fetchImpl: async () => ({ ok: true, status: 200, json: async () => ({ archives: ['x/games/2025/01', 'x/games/2026/03', 'junk'] }) }),
  });
  assert.deepEqual(months, [{ year: 2026, month: 3 }, { year: 2025, month: 1 }]);
});

test('chatbot: understands questions, follow-ups and requests to practise', () => {
  const store = emptyStore('me');
  addScan(store, {
    game: { id: 'g', date: '2026-01-05', color: 'w', score: 0, opponent: 'Bob', opening: 'X', moves: 20, accuracy: 70, mistakes: 0, blunders: 2 },
    mistakes: [
      { id: 'g:5', ply: 5, color: 'w', san: 'Qh5', bestSan: 'Nf3', type: 'hanging-piece', cat: 'blunder', loss: 40, phase: 'opening', why: 'The queen was left undefended.' },
      { id: 'g:61', ply: 61, color: 'w', san: 'Kg1', bestSan: 'Kf2', type: 'fork-or-check', cat: 'blunder', loss: 25, phase: 'endgame', why: '' },
    ],
  });
  const ask = (q, ctx) => chatReply(q, store, ctx);
  const hanging = ask('how do I stop hanging pieces?');
  assert.equal(hanging.topic, 'hanging-piece');
  assert.ok(hanging.lines.join(' ').includes('Qh5'));
  assert.deepEqual(ask('practice that', { topic: hanging.topic }).start, ['g:5']);
  assert.deepEqual(ask('drill my endgames').start, ['g:61']);
  assert.deepEqual(ask('show my worst blunder').actions[0].ids, ['g:5']);
  assert.ok(ask('What is a pin?').lines[0].startsWith('A pin'));
  assert.ok(ask('why do I keep losing').lines[0].includes('per game'));
  assert.equal(ask('start training').start.length, 2);
  assert.ok(ask('are you an AI?').lines[0].includes('not a general AI'));
  assert.ok(ask('purple monkey dishwasher').lines[0].startsWith('I did not understand'));
  assert.ok(chatReply('why do I lose', emptyStore()).lines[0].includes('not seen your games'));
});

test('training: a full browser still saves, dropping unpractised positions last', () => {
  const store = emptyStore('me');
  for (let i = 0; i < 1000; i++) store.items[`g:${i}`] = { id: `g:${i}`, date: '2026-01-01', box: i < 10 ? 1 : null };
  let freed = 0;
  let saved = '';
  const small = { setItem: (k, v) => { if (v.length > 30000) throw new Error('full'); saved = v; } };
  assert.ok(saveStore(store, small, () => { freed++; return 0; }));
  assert.equal(freed, 1);
  const kept = Object.values(JSON.parse(saved).items);
  assert.equal(kept.filter((i) => i.box === 1).length, 10);
  assert.ok(kept.length < 1000);
  assert.ok(!saveStore(store, { setItem: () => { throw new Error('private mode'); } }, () => 0));
});

test('chatbot: questions are not mistaken for commands, and "improve" means advice', () => {
  const store = emptyStore('me');
  addScan(store, {
    game: { id: 'g', date: '2026-01-05', color: 'w', score: 0, opening: 'X', moves: 20, accuracy: 70, mistakes: 0, blunders: 1, clocks: false },
    mistakes: [{ id: 'g:5', ply: 5, color: 'w', san: 'Qh5', bestSan: 'Nf3', type: 'hanging-piece', cat: 'blunder', loss: 40, phase: 'opening', why: '' }],
  });
  assert.equal(chatReply('how do i start my openings better?', store).start, undefined);
  assert.ok(chatReply('how can i improve?', store).lines[0].startsWith('1.'));
  assert.ok(!chatReply('am i improving?', store).lines[0].startsWith('1.'));
  assert.ok(chatReply('sometimes i feel sad', store).lines[0].startsWith('I did not understand'));
});

test('backup: a saved file restores, and junk is rejected or left out', () => {
  const store = emptyStore('me');
  const good = { id: 'g:5', fen: 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1', uci: 'e2e3', best: 'e2e4', cat: 'blunder', color: 'w', date: '2026-01-05', loss: 30, ply: 1 };
  store.items = { 'g:5': good, bad: { id: 'bad', fen: '<img>' } };
  store.games = { g: { date: '2026-01-05' } };
  const out = parseBackup(JSON.stringify(store));
  assert.deepEqual(Object.keys(out.items), ['g:5']);
  assert.equal(out.user, 'me');
  for (const junk of ['not json', '{}', '[1]', '{"v":2}', 'null']) {
    let message = '';
    try { parseBackup(junk); } catch (e) { message = e.message; }
    assert.ok(message.includes('not a MoveCoach backup'), junk);
  }
});

test('game types: worked out from the clock, and excluded ones are hidden but kept', async () => {
  const of = (tc) => gameType({ headers: { TimeControl: tc } });
  assert.deepEqual(['60', '120+1', '180', '300+5', '600', '1/86400', '-'].map(of), ['bullet', 'bullet', 'blitz', 'blitz', 'rapid', 'daily', null]);
  assert.equal(gameType({ meta: { timeClass: 'rapid' }, headers: { TimeControl: '60' } }), 'rapid');
  const store = emptyStore('me');
  store.games = { a: { type: 'bullet' }, b: { type: 'rapid' }, c: {} };
  store.items = { 'a:1': { gameId: 'a' }, 'b:1': { gameId: 'b' }, 'c:1': { gameId: 'c' } };
  const shown = visibleStore(store, new Set(['bullet']));
  assert.deepEqual(Object.keys(shown.items), ['b:1', 'c:1']);
  assert.ok(shown.items['b:1'] === store.items['b:1']);
  assert.equal(Object.keys(store.games).length, 3);
});

test('analysis: the best move stored for every position is possible in that position', async () => {
  const game = parsePgn('1. e4 e5 2. Nf3 Nc6 3. Bb5 a6 4. Bxc6 dxc6 5. O-O f6 *').games[0];
  // fake engine: the last legal move is always "best"
  const engine = {
    analyze: async (fen) => {
      const m = new Chess(fen).moves({ verbose: true }).pop();
      const best = m.from + m.to + (m.promotion || '');
      return { score: { cp: 10 }, bestmove: best, pv: [best], depth: 10 };
    },
  };
  const r = await analyzeWith(game, engine, { presetKey: 'fast' });
  const fens = [game.moves[0].fenBefore, ...game.moves.map((m) => m.fenAfter)];
  r.positions.forEach((p, i) => {
    assert.ok(new Chess(fens[i]).moves({ verbose: true }).some((m) => m.from + m.to + (m.promotion || '') === p.best), `position ${i}`);
  });
});

test('analysis: a draw by repetition ends at 0.00', async () => {
  const pgn = (res) => `[Result "${res}"]\n\n1. Nf3 Nf6 2. Ng1 Ng8 3. Nf3 Nf6 4. Ng1 Ng8 ${res}`;
  const engine = { analyze: async (fen) => ({ score: { cp: fen.includes(' w ') ? 500 : -500 }, bestmove: 'a2a3', pv: ['a2a3'], depth: 10 }) };
  const drawn = parsePgn(pgn('1/2-1/2')).games[0];
  assert.ok(endsInRepetition([drawn.moves[0].fenBefore, ...drawn.moves.map((m) => m.fenAfter)]));
  assert.deepEqual((await analyzeWith(drawn, engine, { presetKey: 'fast' })).positions.at(-1).score, { cp: 0 });
  const won = parsePgn(pgn('1-0')).games[0];
  assert.deepEqual((await analyzeWith(won, engine, { presetKey: 'fast' })).positions.at(-1).score, { cp: 500 });
});

test('explain: an even trade is not called a missed capture', () => {
  // Nxd5 would be recaptured by the pawn: knight for knight
  const fen = '4k3/8/4p3/3n4/8/2N5/8/4K3 w - - 0 20';
  const r = explain(fen, 'Kf2', { evalBefore: { cp: 0 }, evalAfter: { cp: -120 }, bestUci: 'c3d5', pvBefore: ['c3d5', 'e6d5', 'e1e2'], pvAfter: ['d5c3', 'f2f3'] });
  assert.ok(r.type !== 'missed-capture' && r.type !== 'missed-tactic', r.type);
  assert.equal(r.type, 'hanging-piece'); // Nxc3 simply wins the knight
});

test('explain: material is counted when the captures settle', () => {
  const fen = '4k3/8/4p3/3n4/8/2N5/8/4K3 w - - 0 20';
  const even = settleLine(fen, ['c3d5', 'e6d5', 'e1e2', 'e8e7'], 'w', 9);
  assert.equal(even.delta, 0);
  assert.equal(settleLine(fen, ['c3d5'], 'w', 9).delta, 0); // the line stops early: the recapture is still counted
  assert.equal(tradeText(['r', 'n'], ['b']), 'a rook');
  assert.equal(tradeText(['r'], ['n']), 'a rook for a knight');
  assert.equal(tradeText(['p', 'p'], []), 'two pawns');
  assert.equal(tradeText(['n'], ['b']), null);
});

test('explain: a collapse with pieces around the king is not blamed on a pawn', () => {
  const fen = 'r4rk1/pp2qpp1/4p3/4N1Pp/b1P5/bP1B4/P3QP1P/1K1R2R1 b - - 2 20';
  const r = explain(fen, 'Qb4', { evalBefore: { cp: 0 }, evalAfter: { cp: 1872 }, bestUci: 'g7g6', pvBefore: ['g7g6', 'b3a4'], pvAfter: ['e2h5', 'g7g6', 'e5g6', 'f7f5', 'g5f6', 'f8f6'] });
  assert.equal(r.type, 'king-attack');
});

test('explain: quiet mistakes mention facts from the board', () => {
  const fen = 'rnbqkbnr/pppp1ppp/8/4p3/4P3/8/PPPP1PPP/RNBQKBNR w KQkq - 0 2';
  const r = explain(fen, 'h4', { evalBefore: { cp: 30 }, evalAfter: { cp: -60 }, bestUci: 'g1f3', pvBefore: ['g1f3', 'b8c6'], pvAfter: ['g8f6', 'b1c3'] });
  assert.equal(r.type, 'positional');
  assert.match(r.lines[0], /Nf3 would have brought a new piece into the game/);
});

test('analysis: suspected mistakes are searched again deeper before they are judged', async () => {
  const game = parsePgn('1. a3 a6 2. h3 h6 *').games[0];
  const bad = game.moves[1].fenAfter; // looks lost for Black at first, fine on a closer look
  const depths = [];
  const engine = {
    analyze: async (fen, { depth }) => {
      if (fen === bad) depths.push(depth);
      return { score: { cp: fen === bad && depth === CONFIG.depthPresets.fast.depth ? 400 : 0 }, bestmove: null, pv: [], depth };
    },
  };
  const r = await analyzeWith(game, engine, { presetKey: 'fast' });
  assert.deepEqual(depths, [CONFIG.depthPresets.fast.depth, CONFIG.depthPresets.fast.verify.depth]);
  assert.equal(r.moves[1].cat, 'best');
  assert.ok(r.meta.verified >= 2);
});

test('play the engine: verdicts on your moves', () => {
  const v = (o) => moveVerdict({ san: 'Qd2', loss: 0, isBest: false, isGameMove: false, bestSan: 'Re1', ...o });
  assert.equal(v({ isBest: true }).stop, false);
  assert.match(v({ isBest: true }).text, /best move/);
  assert.match(v({ loss: 3 }).text, /good move/);
  assert.match(v({ loss: 8 }).text, /Re1 was better/);
  assert.equal(v({ loss: SPAR.warnLoss }).stop, false);
  assert.equal(v({ loss: SPAR.warnLoss + 0.1 }).stop, true);
  assert.match(v({ loss: 30, isGameMove: true }).text, /mistake from your game/);
});

test('play the engine: goal and result', () => {
  assert.match(goalText(85), /winning/);
  assert.match(goalText(50), /balanced/);
  assert.match(goalText(20), /worse/);
  assert.equal(passed(80, 70), true);
  assert.equal(passed(80, 69), false);
  assert.equal(resultText({ startWc: 80, endWc: 100, ending: 'win', helped: false }).solved, true);
  assert.equal(resultText({ startWc: 80, endWc: 85, ending: null, helped: true }).solved, false); // help was used
  assert.equal(resultText({ startWc: 80, endWc: 50, ending: 'draw', helped: false }).ok, false); // a win thrown away
  assert.equal(resultText({ startWc: 30, endWc: 50, ending: 'draw', helped: false }).ok, true); // a draw saved
  assert.equal(resultText({ startWc: 50, endWc: 0, ending: 'loss', helped: false }).ok, false);
});

// ------------------------------------------------------------------ the coach you play against
const rec = (o) => ({ san: 'Nf3', uci: 'g1f3', best: 'e2e4', bestSan: 'e4', loss: 0, cat: 'good', stop: false, isBest: false, type: 'unclassified', why: [], wcBefore: 50, gain: 0, fen: new Chess().fen(), ...o });

test('voice: notation, short forms and sentences', () => {
  const cases = { 'Nxd5+ wins': 'knight takes D5, check wins', 'O-O-O was better.': 'castling queenside was better.', 'exd5 or e4.': 'E-pawn takes D5 or E4.', 'e8=Q#': 'E8, promoting to a queen, checkmate', 'Rae1 is fine': 'rook to E1 is fine', 'Your accuracy was 83%.': 'Your accuracy was 83%.' };
  for (const [from, to] of Object.entries(cases)) assert.equal(speakable(from), to);
  assert.equal(casual('You are better, and I would play Nf3. It does not lose.'), "You're better, and I'd play Nf3. It doesn't lose.");
  assert.equal(casual('I have no threat. That is how it is.'), "I have no threat. That's how it is.");
  assert.equal(withoutLines('You lose a pawn: g4 e5 h4 Nc6 Bxh4+.'), 'You lose a pawn.');
  assert.equal(forListening(['1. Forks: 3 positions.', '2026-12: 2.5 mistakes (good).']), 'First, forks: 3 positions. December: 2.5 mistakes good.');
  assert.equal(withoutLines('Try this: Nf3.'), 'Try this: Nf3.');
  assert.equal(sentences('Wait. Is it safe? Look!').length, 3);
  assert.equal(splitForSpeech('Wait, are you sure?').map((p) => p.words ?? p.mark).join('|'), 'Wait|, |are you sure|? ');
  assert.equal(phonemeIds('ab!', { '^': [1], _: [0], $: [2], a: [5], b: [6] }).join(), '1,0,5,0,6,0,2'); // unknown sounds are skipped
});

test('coach: finds the move you ask about', () => {
  const fen = 'r1bqkbnr/pppp1ppp/2n5/4p3/2B1P3/5N2/PPPP1PPP/RNBQK2R w KQkq - 2 3';
  const found = (q) => { const f = findMove(q, fen); return f?.move?.san ?? f?.illegal ?? null; };
  const cases = { 'what if I play Ng5?': 'Ng5', 'nxe5?': 'Nxe5', 'knight takes e5': 'Nxe5', 'can I take with knight takes pawn on e5': 'Nxe5', 'should I castle?': 'O-O', 'what about castling queenside': 'castling', 'is d4 good?': 'd4', 'bishop to b5': 'Bb5', 'Bb5': 'Bb5', 'b4?': 'b4', 'b1 to c3': 'Nc3', 'e1g1': 'O-O', 'should I play Qh7?': 'Qh7', 'how am I doing?': null, 'is my knight on f3 good?': null, 'what is a fork?': null };
  for (const [q, want] of Object.entries(cases)) assert.equal(found(q), want, q);
  assert.equal(asksAboutMove('why was Nf3 bad?'), false);
  assert.match(whatIfText({ san: 'Qh5', cat: 'blunder', replySan: 'Nxh5', why: ['It loses the queen.'] }).join(' '), /would not play Qh5.*Nxh5.*loses/);
  assert.match(planText(fen, 'w', ['O-O', 'd4']).join(' '), /at home.*castling.*start with O-O, and then think about d4/);
  assert.equal(CG.gameIntent('what is the plan here?'), 'plan');
  assert.equal(CG.gameIntent('say that again'), 'repeat');
});

test('coach: understands questions during a game', () => {
  const cases = {
    'give me a hint': 'hint', 'what should I do?': 'hint', 'Why was that bad?': 'why', 'what are you threatening?': 'threat', 'am I winning?': 'score',
    'how am I doing': 'score', 'take back': 'takeback', 'I resign': 'resign', 'what is the best move': 'best', 'is my knight safe?': 'threat', 'new game please': 'new',
  };
  for (const [q, want] of Object.entries(cases)) assert.equal(CG.gameIntent(q), want, q);
  for (const q of ['what is a fork?', 'what should I work on?', 'why do I keep losing?', 'thanks']) {
    const got = CG.gameIntent(q);
    assert.ok(got === null || (q.startsWith('why') && got === 'why'), `${q}: ${got}`);
  }
});

test('coach: speaks up on mistakes and respects the comment setting', () => {
  const bad = rec({ stop: true, cat: 'blunder', loss: 30, type: 'hanging-piece' });
  assert.match(CG.moveComment(bad, []).join(' '), /are you sure about Nf3.*can be taken/);
  assert.ok(!CG.moveComment(bad, []).join(' ').includes('e4')); // does not give the answer away
  assert.match(CG.moveComment(bad, [bad]).join(' '), /same kind of slip/);
  const items = Object.fromEntries([1, 2, 3].map((i) => [i, { type: 'hanging-piece' }]));
  assert.match(CG.moveComment(bad, [], { store: { items } }).join(' '), /3 times/);
  assert.equal(CG.moveComment(bad, [], { help: 'after' }), null);
  assert.equal(CG.moveComment(rec({ cat: 'inaccuracy' }), [], { help: 'mistakes' }), null);
  assert.match(CG.moveComment(rec({ cat: 'inaccuracy' }), [], { help: 'all' })[0], /e4 was better/);
});

test('coach: points at threats and gives hints from the board', () => {
  const fen = '4k3/8/8/3q4/8/2N5/8/4K3 b - - 0 1'; // the knight attacks the queen
  assert.equal(CG.pieceInDanger(fen, 'b').type, 'q');
  assert.equal(CG.pieceInDanger(new Chess().fen(), 'w'), null);
  assert.match(CG.hintText('4k3/8/8/3q4/8/2N5/8/4K3 w - - 0 1', 'c3d5'), /good capture.*knight on c3/);
  assert.match(CG.scoreText(new Chess().fen(), 'w', 50), /about equal\. Material is level/);
});

test('coach: review, level changes and saved games', () => {
  const good = Array.from({ length: 10 }, () => rec({ cat: 'best', isBest: true }));
  const win = CG.reviewGame(good, { result: 'win', level: 3 });
  assert.equal(win.nextLevel, 4);
  assert.match(win.lines.join(' '), /no serious mistakes/);
  const slip = rec({ stop: true, cat: 'blunder', loss: 40, type: 'hanging-piece', takenBack: true });
  const loss = CG.reviewGame([...good, slip], { result: 'loss', level: 3 });
  assert.equal(loss.nextLevel, 2);
  assert.equal(loss.focus, 'hanging-piece');
  assert.equal(loss.takebacks, 1);
  assert.equal(CG.practiceItems(loss.slips, 'w').length, 1);
  assert.equal(CG.reviewGame([], { result: 'loss', level: 3, resigned: true }).nextLevel, 3); // too short to count
  const mem = { data: {}, getItem(k) { return this.data[k] ?? null; }, setItem(k, v) { this.data[k] = v; } };
  assert.equal(CG.loadCoach(mem).level, 3);
  CG.saveCoach({ ...CG.emptyCoach(), level: 5 }, mem);
  assert.equal(CG.loadCoach(mem).level, 5);
  mem.data[CG.COACH_KEY] = '{"v":1,"games":[],"level":3,"help":"mistakes","voice":true}'; // saved before the coach had a voice
  assert.equal(CG.loadCoach(mem).help, 'all');
  assert.equal(CG.loadCoach(mem).speaker, 'heart');
  const speaker = (saved) => {
    mem.data[CG.COACH_KEY] = JSON.stringify({ v: 1, games: [], ...saved });
    return CG.loadCoach(mem).speaker;
  };
  assert.equal(speaker({ speaker: 'kristin' }), 'heart'); // the old default moves to the natural voice
  assert.equal(speaker({ speaker: 'john' }), 'john'); // a choice is kept
  assert.equal(speaker({ speaker: 'kristin', voices: 2 }), 'kristin');
  assert.equal(speaker({ speaker: 'gone', voices: 2 }), 'heart');
  mem.data[CG.COACH_KEY] = '{"v":1,"games":[],"level":99,"current":{"moves":1}}';
  assert.equal(CG.loadCoach(mem).level, 3);
  assert.equal(CG.loadCoach(mem).current, null);
});

test('coach: its moves are legal and the game can be analyzed', () => {
  const fen = new Chess().fen();
  assert.ok(new Chess(fen).moves({ verbose: true }).some((m) => m.lan === CG.bookMove(fen, () => 0)));
  assert.equal(CG.bookMove('4k3/8/8/8/8/8/8/R3K3 w - - 0 1'), null);
  assert.equal(CG.slipMove(fen, 8, () => 0), null);
  assert.ok(CG.slipMove(fen, 1, () => 0));
  const pgn = CG.coachPgn(['e4', 'e5', 'Nf3'], { color: 'b', level: 3, name: 'Ann', result: 'win', date: '2026-12-29' });
  const game = parsePgn(pgn).games[0];
  assert.equal(game.valid, true);
  assert.equal(game.black, 'Ann');
  assert.equal(game.result, '0-1');
});

test('castling: king two squares or onto the rook, and a reason when it is not allowed', () => {
  const open = new Chess('r3k2r/8/8/8/8/8/8/R3K2R w KQkq - 0 1');
  for (const [sq, to] of [['g1', 'g1'], ['h1', 'g1'], ['c1', 'c1'], ['a1', 'c1'], ['e5', null]]) assert.equal(moveTarget(open, 'e1', sq), to);
  assert.equal(moveTarget(new Chess('r3k2r/8/8/8/8/8/8/R3K2R b KQkq - 0 1'), 'e8', 'h8'), 'g8');
  assert.equal(castleProblem(open, 'e1', 'h1'), null);
  const why = (fen, sq) => castleProblem(new Chess(fen), 'e1', sq);
  assert.match(why(new Chess().fen(), 'g1'), /piece between/);
  assert.match(why('4k3/8/8/8/8/8/8/R3K2R w - - 0 1', 'g1'), /already moved/);
  assert.match(why('4r1k1/8/8/8/8/8/8/R3K2R w KQ - 0 1', 'h1'), /in check/);
  assert.match(why('5rk1/8/8/8/8/8/8/R3K2R w KQ - 0 1', 'g1'), /attacked square/);
  assert.equal(why('1r4k1/8/8/8/8/8/8/R3K2R w KQ - 0 1', 'c1'), null); // an attacked b1 does not matter
  assert.equal(castleProblem(open, 'a1', 'c1'), null);
});

// ------------------------------------------------------------------ one-click opening
test('bookmark: which game a Chess.com address means', () => {
  assert.deepEqual(gameFromPath('/game/live/123456789'), { id: '123456789', kind: 'live' });
  assert.deepEqual(gameFromPath('https://www.chess.com/game/daily/555555?move=3'), { id: '555555', kind: 'daily' });
  assert.deepEqual(gameFromPath('/game/140012345678'), { id: '140012345678', kind: null });
  assert.deepEqual(gameFromPath('/analysis/game/live/123456789/review'), { id: '123456789', kind: 'live' });
  assert.equal(gameFromPath('/game/computer/123456').kind, 'computer');
  for (const no of ['/home', '/play/online', '/member/user123456', '/analysis/game/pgn/3kF12345ab', '', null]) assert.equal(gameFromPath(no), null, String(no));
  assert.deepEqual(wantedFromHash('#game=' + encodeURIComponent('/game/live/123456789')), { id: '123456789', kind: 'live' });
  for (const no of ['#game=%', '#game=', '#game=%2Fhome', '#coach', '']) assert.equal(wantedFromHash(no), null, no);
  const url = 'https://www.chess.com/game/live/123456789';
  assert.ok(isWanted(url, { id: '123456789', kind: null }));
  assert.ok(!isWanted(url, { id: '123456789', kind: 'daily' }));
  assert.ok(!isWanted(null, { id: '123456789', kind: null }));
  assert.ok(isNewer({ id: '123456790', kind: 'live' }, [url, 'https://www.chess.com/game/daily/999999999999']));
  assert.ok(!isNewer({ id: '99999', kind: null }, [url]));
  assert.ok(!isNewer({ id: '99999', kind: 'live' }, [])); // nothing to compare with: search instead of waiting
});

test('bookmark: the code opens the site with the page address', () => {
  const run = (hostname, pathname) => {
    let opened = null;
    const code = decodeURIComponent(bookmarkCode('https://example.org/MoveCoach/').slice('javascript:'.length));
    new Function('open', 'location', code)((...a) => { opened = a; }, { hostname, pathname });
    return opened[0];
  };
  assert.equal(run('www.chess.com', '/game/live/123456789'), 'https://example.org/MoveCoach/#game=%2Fgame%2Flive%2F123456789');
  assert.equal(run('notchess.com', '/game/live/123456789'), 'https://example.org/MoveCoach/');
  assert.equal(run('example.org', '/secret'), 'https://example.org/MoveCoach/');
});

test('fetchHistory stops at the month that has the wanted game', async () => {
  const asked = [];
  const fetchImpl = async (url) => {
    asked.push(url);
    const body = url.endsWith('archives')
      ? { archives: ['01', '02', '03'].map((m) => `https://x/games/2026/${m}`) }
      : { games: [{ url: `https://www.chess.com/game/live/1000${url.slice(-2)}`, pgn: '1. e4 *' }] };
    return { ok: true, status: 200, json: async () => body };
  };
  const keep = (g) => isWanted(g.url, { id: '100002', kind: 'live' });
  const got = await fetchHistory('erik', 1, { fetchImpl, sleep: async () => {}, keep });
  assert.equal(got.find(keep).url, 'https://www.chess.com/game/live/100002');
  assert.equal(asked.length, 3); // archives, March, February
});

test('analyzeGame: quick look first, and it does not change the real result', async () => {
  const g = parsePgn(SAMPLE_PGN).games[0];
  const depths = [];
  const fake = { async analyze(fen, p) { depths.push(p.depth); return { score: { cp: 0 }, bestmove: null, pv: [], depth: p.depth }; } };
  const order = [];
  const onPreview = (r) => order.push(['quick', depths.length, r.meta.quick, r.moves.length]);
  const res = await analyzeGame(g, fake, { presetKey: 'normal', onPreview });
  assert.deepEqual(order, [['quick', 33, true, 33]]);
  assert.ok(depths.slice(0, 33).every((d) => d === CONFIG.quickLook.depth));
  assert.equal(res.meta.minDepthReached, CONFIG.depthPresets.normal.depth);
  assert.ok(!res.meta.quick);
  depths.length = 0;
  await analyzeGame(g, fake, { presetKey: 'normal' });
  assert.ok(!depths.includes(CONFIG.quickLook.depth)); // nobody is watching: no quick look
});

// ------------------------------------------------------------------ game list, report cards, site files
test('gameDate, sideOf, gameEnding and gameSubtitle read like a person wrote them', () => {
  const now = new Date(2026, 11, 30, 15);
  const at = (d) => gameDate({ headers: { Date: d } }, now);
  assert.equal(at('2026.12.30'), 'Today');
  assert.equal(at('2026.12.29'), 'Yesterday');
  assert.ok(/Dec/.test(at('2026.12.20')) && !/2026/.test(at('2026.12.20')));
  assert.ok(/2025/.test(at('2025.12.20')));
  assert.ok(!at('????.??.??'));
  const g = { white: 'Ann', black: 'Bob' };
  assert.equal(sideOf(g, 'ann'), 'w');
  assert.equal(sideOf(g, 'bob'), 'b');
  assert.equal(sideOf(g, 'carl'), null);
  assert.equal(gameEnding({ headers: { Termination: 'Ann won on time' } }), 'on time');
  assert.equal(gameEnding({ headers: { Termination: 'Ann won by checkmate' } }), 'by checkmate');
  assert.equal(gameEnding({ headers: {} }), null);
  const real = parsePgn('[White "Ann"]\n[Black "Bob"]\n[Date "2026.12.30"]\n[TimeControl "600"]\n[Termination "Ann won by resignation"]\n[Result "1-0"]\n\n1. e4 e5 2. Nf3 1-0').games[0];
  assert.equal(gameSubtitle(real, now), 'Today · Rapid · 2 moves · by resignation');
});

test('openings and accuracy trend are from the player\'s side, newest game last', () => {
  const game = (id, white, black, result, eco) => ({ id, valid: true, white, black, result, headers: { White: white, Black: black, Result: result, ECOUrl: `https://www.chess.com/openings/${eco}` } });
  const games = [
    game('3', 'Ann', 'X', '1-0', 'Italian-Game'), game('2', 'Y', 'Ann', '1-0', 'Italian-Game'), game('1', 'Ann', 'Z', '1/2-1/2', 'Italian-Game'),
  ];
  const rows = buildOpenings(games, 'ann');
  assert.deepEqual(rows.map((r) => [r.color, r.games, r.win, r.draw, r.loss]), [['w', 2, 1, 1, 0], ['b', 1, 0, 0, 1]]);
  assert.deepEqual(buildOpenings(games, ''), []);
  const entries = games.map((g, i) => ({ game: g, result: { accuracy: { w: 90 - i, b: 50 - i } } }));
  assert.deepEqual(buildTrend(entries, 'Ann').map((p) => [p.id, p.accuracy, p.outcome, p.opponent]), [['1', 88, 'draw', 'Z'], ['2', 49, 'loss', 'Y'], ['3', 90, 'win', 'X']]);
});

test('prettyOpening puts hyphens and apostrophes back', () => {
  assert.equal(prettyOpening('Caro Kann Defense'), 'Caro-Kann Defense');
  assert.equal(prettyOpening('Kings Indian Defense'), "King's Indian Defense");
  assert.equal(prettyOpening('Queens Gambit'), "Queen's Gambit");
  assert.equal(prettyOpening('Nimzo Indian Defense'), 'Nimzo-Indian Defense');
  assert.equal(prettyOpening('Scandinavian Defense'), 'Scandinavian Defense');
});

test('engine count: one per real core, less on small or low-memory devices', () => {
  const n = (hardwareConcurrency, deviceMemory) => EnginePool.defaultSize({ hardwareConcurrency, deviceMemory });
  assert.deepEqual([n(1, 8), n(2, 8), n(4, 8), n(8, 8), n(16, 8), n(64, 8)], [1, 1, 3, 4, 8, 8]);
  assert.equal(n(16, 4), 4);
});

test('the page names files that exist, and preloads every script it imports', async () => {
  if (typeof document === 'undefined') return; // needs a web server
  const read = async (path) => {
    const r = await fetch(new URL(`../${path}`, import.meta.url), { cache: 'no-store' });
    assert.ok(r.ok, `${path} is missing`);
    return r.text();
  };
  const page = new DOMParser().parseFromString(await read('index.html'), 'text/html');
  const manifest = JSON.parse(await read('manifest.webmanifest'));
  for (const i of manifest.icons) await read(i.src);
  for (const l of page.querySelectorAll('link[rel="icon"], link[rel="apple-touch-icon"]')) await read(l.getAttribute('href'));
  await read('assets/icons/preview.png');
  const preloaded = [...page.querySelectorAll('link[rel="modulepreload"]')].map((l) => l.getAttribute('href')).sort();
  const needed = new Set();
  const walk = async (path) => {
    if (needed.has(path)) return;
    needed.add(path);
    const base = new URL(path, 'http://x/');
    for (const m of (await read(path)).matchAll(/^(?:import|export)\b[^'"]*?\bfrom\s*'(\.[^']+)'/gm)) await walk(new URL(m[1], base).pathname.slice(1));
  };
  for (const s of page.querySelectorAll('script[type="module"][src]')) await walk(s.getAttribute('src'));
  assert.deepEqual(preloaded, [...needed].sort());
});

// ------------------------------------------------------------------ natural voices
test('voices: every natural voice has a simple spare, and only computers try the big model', () => {
  for (const v of Object.values(VOICES)) if (v.engine === 'kokoro') assert.equal(VOICES[v.spare].engine, 'piper');
  const nav = (userAgent, more) => ({ gpu: {}, userAgent, maxTouchPoints: 0, ...more });
  assert.equal(canTryKokoro(nav('Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/140')), true);
  assert.equal(canTryKokoro(nav('Mozilla/5.0 (Windows NT 10.0; Win64; x64)', { maxTouchPoints: 10 })), true); // laptop with a touch screen
  assert.equal(canTryKokoro(nav('Mozilla/5.0 (Windows NT 10.0)', { gpu: undefined })), false);
  assert.equal(canTryKokoro(nav('Mozilla/5.0 (Linux; Android 15) Mobile')), false);
  assert.equal(canTryKokoro(nav('Mozilla/5.0 (Macintosh; Intel Mac OS X)', { maxTouchPoints: 5 })), false); // iPad
});

test('voices: sounds and numbers for Kokoro', () => {
  assert.equal(kokoroSounds('nˈaɪnti r'), 'nˈaɪndi ɹ');
  assert.equal(kokoroSounds('nˈaɪnti r', true), 'nˈaɪnti ɹ');
  assert.deepEqual(kokoroIds('ab?a', { a: 5, b: 6 }), [0, 5, 6, 5, 0]);
  assert.equal(kokoroIds('a'.repeat(900), { a: 5 }).length, 511);
});

test('prepareModel: cuts the voice model in two and replaces the slow steps', () => {
  const bytes = (s) => [...new TextEncoder().encode(s)];
  const field = (id, b) => [id * 8 + 2, ...(b.length > 127 ? [(b.length % 128) | 128, b.length >> 7] : [b.length]), ...b];
  const node = (op, inputs, outputs) => field(1, [...inputs.flatMap((s) => field(1, bytes(s))), ...outputs.flatMap((s) => field(2, bytes(s))), ...field(4, bytes(op))]);
  const weights = (name) => field(5, field(8, bytes(name)));
  const [words, melody, loudness] = ['/encoder/MatMul_1_output_0', '/encoder/Reshape_output_0', '/encoder/Reshape_1_output_0'];
  const graph = [
    node('Gather', ['table', 'input_ids'], ['g']), node('DequantizeLinear', ['g', 'gs', 'gz'], [words]),
    node('Relu', ['style'], [melody]), node('Relu', ['speed'], [loudness]),
    node('DynamicQuantizeLinear', [words], ['xq', 'xs', 'xz']), node('Mul', ['xs', 'ws'], ['scale']),
    node('ConvInteger', ['xq', 'w', 'xz', 'wz'], ['c']), node('Cast', ['c'], ['cf']), node('Mul', ['cf', 'scale'], ['y']),
    node('Sum', ['y', melody, loudness, 'style'], ['waveform']),
    ...['table', 'gs', 'gz', 'ws', 'w', 'wz'].map(weights),
  ].flat();
  const model = Uint8Array.from([...field(7, graph), ...field(8, [16, 20])]);
  const { plan, sound, replaced } = prepareModel(model);
  const has = (part, word) => new TextDecoder('latin1').decode(part).includes(word);
  assert.equal(replaced, 1);
  assert.ok(has(plan, 'Gather') && has(plan, 'table') && !has(plan, 'Conv'));
  assert.ok(has(sound, 'Conv') && has(sound, 'waveform') && !has(sound, 'Gather') && !has(sound, 'table'));
  for (const part of [plan, sound]) assert.ok(!has(part, 'ConvInteger') && !has(part, 'DequantizeLinear') && !has(part, 'DynamicQuantize'));
});
