// Brilliant / Great / Miss detection and the estimated game rating. Pure functions.
//
// These are MoveCoach's own approximations. Chess.com's exact algorithm is not public.

import { Chess } from '../vendor/chess.js/chess.js';
import { CONFIG } from './config.js';
import { winChance } from './classify.js';

/**
 * Static exchange evaluation: how much material (pawn units) the side to move can win by
 * capturing on `square`, if both sides keep recapturing only while it pays off.
 */
export function exchangeGain(chess, square, cfg = CONFIG) {
  const captures = chess.moves({ verbose: true }).filter((m) => m.to === square && m.captured);
  if (!captures.length) return 0;
  const v = cfg.pieceValues;
  const cost = (m) => (m.piece === 'k' ? 100 : v[m.piece]);
  captures.sort((a, b) => cost(a) - cost(b));
  const m = captures[0];
  chess.move({ from: m.from, to: m.to, promotion: m.promotion });
  const gain = Math.max(0, v[m.captured] - exchangeGain(chess, square, cfg));
  chess.undo();
  return gain;
}

export function loadWithTurn(fen, turn) {
  const parts = fen.split(' ');
  parts[1] = turn;
  parts[3] = '-';
  try {
    return new Chess(parts.join(' '));
  } catch {
    return null; // e.g. the other side would be in an impossible check
  }
}

/** Material (pawn units) this move newly offers to the opponent, net of what it captured. */
export function sacrificeValue(move, cfg = CONFIG) {
  if (move.uci.length > 4) return 0; // promotions are not treated as sacrifices
  const v = cfg.pieceValues;
  const captured = new Chess(move.fenBefore).get(move.to)?.type;
  const after = new Chess(move.fenAfter);
  const threatBefore = loadWithTurn(move.fenBefore, move.color === 'w' ? 'b' : 'w');
  let best = 0;
  for (const row of after.board()) {
    for (const p of row) {
      if (!p || p.color !== move.color || !'nbrq'.includes(p.type)) continue;
      const gain = exchangeGain(after, p.square, cfg);
      if (gain <= 0) continue;
      // a different piece that was already hanging is not something this move gave up
      if (p.square !== move.to && threatBefore && exchangeGain(threatBefore, p.square, cfg) > 0) continue;
      best = Math.max(best, gain - (captured ? v[captured] : 0));
    }
  }
  return best;
}

const hasChoice = (fen) => new Chess(fen).moves().length > 1;

export function isBrilliant({ move, loss, evalBefore, evalAfter }, cfg = CONFIG) {
  const s = cfg.special.brilliant;
  if (loss > s.maxLoss) return false;
  if (winChance(evalAfter, move.color, cfg) < s.minWinAfter) return false;
  if (evalBefore.mate == null && winChance(evalBefore, move.color, cfg) > s.maxWinBefore) return false;
  return hasChoice(move.fenBefore) && sacrificeValue(move, cfg) >= s.minSacrifice;
}

/**
 * Cheap checks before spending an extra engine search on "is this the only good move?".
 * Obvious moves (recaptures, simply taking a free piece) never count as Great.
 */
export function isGreatCandidate({ move, prevMove, evalBefore }, cfg = CONFIG) {
  const s = cfg.special.great;
  const wc = winChance(evalBefore, move.color, cfg);
  if (wc < s.minWinBefore || wc > s.maxWinBefore) return false;
  if (!hasChoice(move.fenBefore)) return false;
  const victim = new Chess(move.fenBefore).get(move.to)?.type;
  if (victim) {
    if (prevMove && prevMove.to === move.to) return false;
    const after = new Chess(move.fenAfter);
    if (cfg.pieceValues[victim] - exchangeGain(after, move.to, cfg) >= 2) return false;
  }
  return true;
}

/** `gap` = win-chance points between the best and second-best move. */
export function isGreat({ move, gap, evalAfter }, cfg = CONFIG) {
  const s = cfg.special.great;
  return gap != null && gap >= s.minGap && winChance(evalAfter, move.color, cfg) >= s.minWinAfter;
}

/** The opponent just slipped and offered a winning chance, and this move did not take it. */
export function isMiss({ color, loss, prevCat, evalBefore, evalAfter }, cfg = CONFIG) {
  if (!['mistake', 'miss', 'blunder'].includes(prevCat) || loss <= cfg.classification.inaccuracy) return false;
  const s = cfg.special.miss;
  return winChance(evalBefore, color, cfg) >= s.minWinBefore && winChance(evalAfter, color, cfg) < s.maxWinAfter;
}
/** Rough rating estimate from one side's accuracy. Null when the game is too short to say anything. */
export function estimateRating(accuracy, moveCount, playerRating = null, cfg = CONFIG) {
  const r = cfg.rating;
  if (accuracy == null || moveCount < r.minMoves) return null;
  const known = Number(playerRating);
  if (known > 0) {
    const shift = (accuracy - (r.typicalBase + known / r.typicalPer)) * r.perPoint;
    const value = known + Math.max(-r.maxShift, Math.min(r.maxShift, shift));
    return Math.max(100, Math.round(value / r.roundTo) * r.roundTo);
  }
  const pts = r.points;
  let value = pts[0][1];
  for (let i = 1; i < pts.length; i++) {
    const [a0, r0] = pts[i - 1];
    const [a1, r1] = pts[i];
    if (accuracy >= a0) value = r0 + ((Math.min(accuracy, a1) - a0) / (a1 - a0)) * (r1 - r0);
  }
  return Math.round(value / r.roundTo) * r.roundTo;
}
