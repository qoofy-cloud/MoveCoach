// Game analysis: runs the engine over every position of a game, then classifies and explains moves.

import { Chess } from '../vendor/chess.js/chess.js';
import { CONFIG, CATEGORIES } from './config.js';
import {
  classifyLoss, engineScoreToWhite, moveAccuracy, sideAccuracy, winChance, winChanceLoss,
} from './classify.js';
import { detectPhase, explainMove, uciToSan } from './explain.js';
import { isBookPosition } from './book.js';
import { isBrilliant, isGreat, isGreatCandidate, isMiss } from './special.js';

const other = (c) => (c === 'w' ? 'b' : 'w');

/** Score of a finished position (checkmate / draw) or null if the game goes on. */
export function terminalScore(fen) {
  const c = new Chess(fen);
  if (!c.isGameOver()) return null;
  if (c.isCheckmate()) return { mate: 0, side: other(c.turn()) };
  return { cp: 0 };
}

/** Is the player who just moved short on time? */
export function isLowTime(clock, game, cfg = CONFIG) {
  if (clock == null) return false;
  const tp = cfg.timePressure;
  const base = game.timeControl?.base ?? 0;
  return clock <= Math.max(tp.absoluteSeconds, tp.fractionOfBase * base);
}

/**
 * Turn raw per-position engine results into classified, explained move records.
 * `positions[i]` = { score (white POV), best, pv, depth } for the position BEFORE move i (and the last one = final position).
 * Separated from the engine loop so it can be unit-tested with fake engine data.
 */
export function buildResult(game, positions, meta = {}, cfg = CONFIG) {
  // book moves only count while the game is still following known opening lines
  let inBook = true;
  let prevCat = null;
  const moves = game.moves.map((mv, i) => {
    const before = positions[i];
    const after = positions[i + 1];
    const color = mv.color;
    const loss = winChanceLoss(
      { evalBefore: before.score, evalAfter: after.score, color, playedUci: mv.uci, bestUci: before.best },
      cfg,
    );
    let cat = classifyLoss(loss, cfg);
    inBook = inBook && loss <= cfg.classification.inaccuracy && isBookPosition(mv.fenAfter);
    const judged = { move: mv, color, loss, gap: before.gap, evalBefore: before.score, evalAfter: after.score };
    if (inBook) cat = 'book';
    else if (isBrilliant(judged, cfg)) cat = 'brilliant';
    else if (mv.uci === before.best && isGreat(judged, cfg)) cat = 'great';
    else if (isMiss({ ...judged, prevCat }, cfg)) cat = 'miss';
    prevCat = cat;
    const explanation = explainMove(
      {
        move: mv, cat, evalBefore: before.score, evalAfter: after.score,
        bestUci: before.best, pvBefore: before.pv, pvAfter: after.pv,
      },
      cfg,
    );
    return {
      ply: mv.ply,
      color,
      san: mv.san,
      uci: mv.uci,
      clock: mv.clock,
      phase: detectPhase(mv.fenBefore, cfg),
      lowTime: isLowTime(mv.clock, game, cfg),
      evalBefore: before.score,
      evalAfter: after.score,
      bestUci: before.best,
      bestSan: before.best ? uciToSan(mv.fenBefore, before.best) : null,
      loss,
      cat,
      accuracy: moveAccuracy(loss, cfg),
      explanation,
    };
  });

  const side = (c) => moves.filter((m) => m.color === c);
  const counts = (c) => {
    const o = Object.fromEntries(CATEGORIES.map((k) => [k, 0]));
    for (const m of side(c)) o[m.cat]++;
    return o;
  };
  return {
    version: cfg.cache.logicVersion,
    gameId: game.id,
    meta,
    positions: positions.map((p) => ({ score: p.score, best: p.best, depth: p.depth })),
    moves,
    accuracy: { w: sideAccuracy(side('w')), b: sideAccuracy(side('b')) },
    counts: { w: counts('w'), b: counts('b') },
    winChances: positions.map((p) => winChance(p.score, 'w', cfg)),
  };
}

/**
 * Analyze one game with the engine. Rejects with CancelledError if engine.cancel() is called.
 * onProgress({done, total}) is called after every position.
 */
export async function analyzeGame(game, engine, { presetKey, onProgress = () => {}, cfg = CONFIG } = {}) {
  if (!game.valid) throw new Error(game.error || 'Game is not valid');
  const preset = cfg.depthPresets[presetKey];
  if (!preset) throw new Error(`Unknown depth preset: ${presetKey}`);

  const fens = [game.moves[0].fenBefore, ...game.moves.map((m) => m.fenAfter)];
  const total = fens.length;
  // Positions can repeat (e.g. repetitions): search each distinct one only once.
  const firstIndex = new Map();
  const occurrences = new Map();
  fens.forEach((fen, i) => {
    if (!firstIndex.has(fen)) firstIndex.set(fen, i);
    occurrences.set(fen, (occurrences.get(fen) ?? 0) + 1);
  });
  const unique = [...firstIndex.keys()];
  const entries = new Map();
  let done = 0;
  let minDepth = Infinity;
  let failed = false;
  let next = 0;

  const searchOne = async (fen) => {
    const i = firstIndex.get(fen);
    const turn = fen.split(' ')[1];
    const term = terminalScore(fen);
    if (term) return { score: term, best: null, pv: [], depth: 0, terminal: true };
    const r = await engine.analyze(fen, preset);
    const entry = { score: engineScoreToWhite(r.score, turn), best: r.bestmove, pv: r.pv, depth: r.depth };
    minDepth = Math.min(minDepth, r.depth);
    // A second search (two best lines) only where the played move could be a "Great Move".
    const mv = game.moves[i];
    if (mv && mv.uci === entry.best && !isBookPosition(mv.fenAfter)
      && isGreatCandidate({ move: mv, prevMove: game.moves[i - 1], evalBefore: entry.score }, cfg)) {
      const r2 = await engine.analyze(fen, { ...preset, multipv: 2 });
      entry.gap = r2.second && r2.pv[0] === mv.uci
        ? winChance(engineScoreToWhite(r2.score, turn), mv.color, cfg)
          - winChance(engineScoreToWhite(r2.second.score, turn), mv.color, cfg)
        : null;
    }
    return entry;
  };

  // `engine.size` parallel lanes (1 for a plain Engine); a failure stops the other lanes from starting new work.
  const lane = async () => {
    while (!failed && next < unique.length) {
      const fen = unique[next++];
      entries.set(fen, await searchOne(fen));
      done += occurrences.get(fen);
      onProgress({ done, total });
    }
  };
  try {
    await Promise.all(Array.from({ length: Math.min(Math.max(1, engine.size ?? 1), unique.length) }, lane));
  } catch (e) {
    failed = true;
    throw e;
  }
  const positions = fens.map((fen) => entries.get(fen));
  return buildResult(game, positions, {
    preset: presetKey,
    targetDepth: preset.depth,
    minDepthReached: Number.isFinite(minDepth) ? minDepth : 0,
    engine: `Stockfish 19 lite (WASM, ${Math.max(1, engine.size ?? 1)} engine${(engine.size ?? 1) > 1 ? 's' : ''} in parallel)`,
    analyzedAt: Date.now(),
  }, cfg);
}
