// Game analysis: runs the engine over every position of a game, then classifies and explains moves.

import { Chess } from '../vendor/chess.js/chess.js';
import { CONFIG } from './config.js';
import {
  classifyLoss, engineScoreToWhite, moveAccuracy, sideAccuracy, winChance, winChanceLoss,
} from './classify.js';
import { detectPhase, explainMove, uciToSan } from './explain.js';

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
  const moves = game.moves.map((mv, i) => {
    const before = positions[i];
    const after = positions[i + 1];
    const color = mv.color;
    const loss = winChanceLoss(
      { evalBefore: before.score, evalAfter: after.score, color, playedUci: mv.uci, bestUci: before.best },
      cfg,
    );
    const cat = classifyLoss(loss, cfg);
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
    const o = { best: 0, good: 0, inaccuracy: 0, mistake: 0, blunder: 0 };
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
  const seen = new Map(); // positions can repeat (e.g. repetitions); search each only once
  const positions = [];
  let minDepth = Infinity;

  for (let i = 0; i < total; i++) {
    const fen = fens[i];
    const turn = fen.split(' ')[1];
    let entry = seen.get(fen);
    if (!entry) {
      const term = terminalScore(fen);
      if (term) {
        entry = { score: term, best: null, pv: [], depth: 0, terminal: true };
      } else {
        const r = await engine.analyze(fen, preset);
        entry = {
          score: engineScoreToWhite(r.score, turn),
          best: r.bestmove,
          pv: r.pv,
          depth: r.depth,
        };
        minDepth = Math.min(minDepth, r.depth);
      }
      seen.set(fen, entry);
    }
    positions.push(entry);
    onProgress({ done: i + 1, total });
  }

  return buildResult(game, positions, {
    preset: presetKey,
    targetDepth: preset.depth,
    minDepthReached: Number.isFinite(minDepth) ? minDepth : 0,
    engine: 'Stockfish 19 lite (single-threaded WASM)',
    analyzedAt: Date.now(),
  }, cfg);
}
