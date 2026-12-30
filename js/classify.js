// Move classification. Pure functions, no DOM, no engine.
//
// Score representation (always from WHITE's point of view in stored results):
//   { cp: number }                       centipawns, positive = good for White
//   { mate: number, side: 'w' | 'b' }    `side` delivers checkmate in `mate` moves (0 = already mated)

import { CONFIG, CATEGORIES } from './config.js';

/** Convert an engine score (side-to-move point of view, UCI style) to a white-POV score. */
export function engineScoreToWhite(raw, turn) {
  if (raw == null) return null;
  if (raw.mate != null) {
    const n = Math.abs(raw.mate);
    const stmDelivers = raw.mate > 0;
    const other = turn === 'w' ? 'b' : 'w';
    return { mate: n, side: stmDelivers ? turn : other };
  }
  const cp = Number(raw.cp);
  if (!Number.isFinite(cp)) return null;
  return { cp: turn === 'w' ? cp : -cp };
}

/** Score -> centipawns for the given colour's point of view (mates become +/- mateCp). */
export function scoreToCp(score, color = 'w', cfg = CONFIG) {
  let cp;
  if (score.mate != null) cp = score.side === 'w' ? cfg.winChance.mateCp : -cfg.winChance.mateCp;
  else cp = score.cp;
  return color === 'w' ? cp : -cp;
}

/** Win chance in percent (0-100) for `color`. */
export function winChance(score, color = 'w', cfg = CONFIG) {
  const { k, clampCp } = cfg.winChance;
  const cp = Math.max(-clampCp, Math.min(clampCp, scoreToCp(score, color, cfg)));
  return 50 + 50 * (2 / (1 + Math.exp(-k * cp)) - 1);
}

/** Win-chance points the mover lost by playing `playedUci` instead of the best move. Never negative. */
export function winChanceLoss({ evalBefore, evalAfter, color, playedUci, bestUci }, cfg = CONFIG) {
  if (bestUci && playedUci === bestUci) return 0;
  const before = winChance(evalBefore, color, cfg);
  const after = winChance(evalAfter, color, cfg);
  return Math.max(0, before - after);
}

/** Map a loss (in win-chance points) to a category name. */
export function classifyLoss(loss, cfg = CONFIG) {
  const t = cfg.classification;
  if (!Number.isFinite(loss) || loss < 0) throw new RangeError('loss must be a non-negative number');
  if (loss <= t.best) return 'best';
  if (loss <= t.excellent) return 'excellent';
  if (loss <= t.good) return 'good';
  if (loss <= t.inaccuracy) return 'inaccuracy';
  if (loss <= t.mistake) return 'mistake';
  return 'blunder';
}

/** Per-move accuracy 0-100. */
export function moveAccuracy(loss, cfg = CONFIG) {
  const { a, b, c } = cfg.accuracy;
  const v = a * Math.exp(b * loss) + c;
  return Math.max(0, Math.min(100, v));
}

/** Game accuracy of a list of move records ({accuracy}), calibrated to Chess.com's. Null for an empty list. */
export function sideAccuracy(moves, cfg = CONFIG) {
  if (!moves.length) return null;
  const mean = moves.reduce((s, m) => s + m.accuracy, 0) / moves.length;
  const { scale, offset, knee } = cfg.sideAccuracy;
  const kneeMean = (knee - offset) / scale;
  const v = mean >= kneeMean ? scale * mean + offset : (knee * mean) / kneeMean;
  return Math.max(0, Math.min(100, v));
}

/** True if category `a` is at least as bad as `b`. */
export function atLeast(a, b) {
  return CATEGORIES.indexOf(a) >= CATEGORIES.indexOf(b);
}

/** Human readable score for the given point of view, e.g. "+0.35", "-1.20", "M3", "-M2". */
export function formatScore(score, color = 'w') {
  if (!score) return '?';
  if (score.mate != null) {
    const mine = score.side === color;
    if (score.mate === 0) return mine ? '#' : '-#';
    return (mine ? '' : '-') + 'M' + score.mate;
  }
  const cp = color === 'w' ? score.cp : -score.cp;
  const v = (cp / 100).toFixed(2);
  return (cp > 0 ? '+' : '') + v;
}

export const CATEGORY_LABELS = {
  brilliant: 'Brilliant',
  great: 'Great Move',
  best: 'Best Move',
  excellent: 'Excellent',
  good: 'Good',
  book: 'Book Move',
  inaccuracy: 'Inaccuracy',
  mistake: 'Mistake',
  miss: 'Miss',
  blunder: 'Blunder',
};
