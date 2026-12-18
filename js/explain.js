// Rule-based, template-driven explanations. No AI service involved.
//
// Every rule looks at facts that can be checked: the engine's evaluation, its best move and its main
// line (principal variation) before and after the move, plus plain chess.js board queries (who attacks
// which square, what material is on the board). If nothing matches, the explanation says only what the
// engine found and does not guess a reason.
//
// Certainty labels:
//   'engine'  - a direct statement of engine output (best move, forced mate, evaluation)
//   'pattern' - a rule matched on the engine's main line; the engine does not "explain" itself, so the
//               wording is hedged ("the engine's line suggests ...")
//   'none'    - no rule matched

import { Chess } from '../vendor/chess.js/chess.js';
import { CONFIG } from './config.js';
import { atLeast, formatScore, winChance } from './classify.js';

export const PIECE_NAMES = { p: 'pawn', n: 'knight', b: 'bishop', r: 'rook', q: 'queen', k: 'king' };
const SIDE_NAMES = { w: 'White', b: 'Black' };
const other = (c) => (c === 'w' ? 'b' : 'w');
const article = (name) => (/^[aeiou]/.test(name) ? 'an' : 'a');

export const MISTAKE_TYPE_LABELS = {
  'missed-mate': 'Missed a forced checkmate',
  'allowed-mate': 'Allowed a forced checkmate',
  'hanging-piece': 'Left a piece hanging',
  'fork-or-check': 'Walked into a fork or check',
  'missed-capture': 'Missed a capture',
  'material-loss': 'Lost material to a short tactic',
  'threw-advantage': 'Gave away a winning position',
  unclassified: 'Other (no simple pattern found)',
};

/** Play a UCI move ("e2e4", "e7e8q") on a chess.js instance. Throws if illegal. */
export function applyUci(chess, uci) {
  if (typeof uci !== 'string' || uci.length < 4) throw new Error('bad uci');
  return chess.move({ from: uci.slice(0, 2), to: uci.slice(2, 4), promotion: uci[4] });
}

export function uciToSan(fen, uci) {
  try {
    return applyUci(new Chess(fen), uci).san;
  } catch {
    return null;
  }
}

/** Convert the first `max` moves of a UCI principal variation to SAN, stopping at the first illegal move. */
export function pvToSan(fen, pv, max = 6) {
  const out = [];
  let chess;
  try {
    chess = new Chess(fen);
  } catch {
    return out;
  }
  for (const u of (pv || []).slice(0, max)) {
    try {
      out.push(applyUci(chess, u).san);
    } catch {
      break;
    }
  }
  return out;
}

/** Total material (pawn=1, minor=3, rook=5, queen=9) for a colour. */
export function material(chess, color, cfg = CONFIG) {
  let sum = 0;
  for (const row of chess.board()) for (const p of row) if (p && p.color === color) sum += cfg.pieceValues[p.type];
  return sum;
}

/** Non-pawn, non-king material of both sides combined (used for phase detection). */
export function nonPawnMaterial(chess, cfg = CONFIG) {
  let sum = 0;
  for (const row of chess.board()) for (const p of row) if (p && p.type !== 'p' && p.type !== 'k') sum += cfg.pieceValues[p.type];
  return sum;
}

/** 'opening' | 'middlegame' | 'endgame' for the position BEFORE the move at `ply`. */
export function detectPhase(fen, cfg = CONFIG) {
  const chess = new Chess(fen);
  if (nonPawnMaterial(chess, cfg) <= cfg.phases.endgameMaxNonPawnMaterial) return 'endgame';
  const fullmove = Number(fen.split(' ')[5]) || 1;
  return fullmove <= cfg.phases.openingMaxFullmove ? 'opening' : 'middlegame';
}

function capturedSquare(m) {
  return m.flags.includes('e') ? m.to[0] + m.from[1] : m.to;
}

/**
 * Material the mover loses (positive number) over the first plies of `pv`, starting from `fen`.
 * `color` is the mover whose point of view is used.
 */
export function materialDropAlongPv(fen, pv, color, maxPlies, cfg = CONFIG) {
  const chess = new Chess(fen);
  const baseline = material(chess, color, cfg) - material(chess, other(color), cfg);
  let plies = Math.min(maxPlies, pv.length);
  let played = 0;
  for (let i = 0; i < plies; i++) {
    try {
      applyUci(chess, pv[i]);
      played++;
    } catch {
      break;
    }
  }
  const after = material(chess, color, cfg) - material(chess, other(color), cfg);
  return { drop: baseline - after, plies: played };
}

// ---------------------------------------------------------------------------------------------
// Rules. Each returns null or { type, certainty, headline, lines }.
// ---------------------------------------------------------------------------------------------

function ruleMissedMate(ctx) {
  const { evalBefore, evalAfter, color, bestSan, pvBeforeSan } = ctx;
  if (evalBefore.mate == null || evalBefore.side !== color || evalBefore.mate < 1) return null;
  if (evalAfter.mate != null && evalAfter.side === color) return null;
  const n = evalBefore.mate;
  return {
    type: 'missed-mate',
    certainty: 'engine',
    headline: `You had a forced checkmate in ${n}.`,
    lines: [
      `The engine's winning line starts with ${bestSan ?? 'its best move'}${pvBeforeSan.length > 1 ? ` (${pvBeforeSan.join(' ')})` : ''}.`,
      `After ${ctx.move.san} the engine no longer finds a forced mate.`,
    ],
  };
}

function ruleAllowedMate(ctx) {
  const { evalBefore, evalAfter, color, replySan } = ctx;
  const opp = other(color);
  if (evalAfter.mate == null || evalAfter.side !== opp || evalAfter.mate < 1) return null;
  if (evalBefore.mate != null && evalBefore.side === opp) return null; // it was already lost
  return {
    type: 'allowed-mate',
    certainty: 'engine',
    headline: `After ${ctx.move.san}, the engine sees a forced checkmate against you in ${evalAfter.mate}.`,
    lines: [replySan ? `It starts with ${SIDE_NAMES[opp]}'s reply ${replySan}.` : ''].filter(Boolean),
  };
}

function ruleHanging(ctx) {
  const { chessAfter, color, cfg, pvAfter, move, drop } = ctx;
  if (!pvAfter.length) return null;
  const opp = other(color);
  const probe = new Chess(chessAfter.fen());
  let m;
  try {
    m = applyUci(probe, pvAfter[0]);
  } catch {
    return null;
  }
  if (!m.captured) return null;
  const value = cfg.pieceValues[m.captured];
  if (value < cfg.explain.hangingMinValue || drop < 1) return null;
  const sq = capturedSquare(m);
  const defenders = chessAfter.attackers(sq, color).length;
  const capturerValue = cfg.pieceValues[m.piece];
  const undefended = defenders === 0;
  const byLesser = capturerValue < value;
  if (!undefended && !byLesser) return null;
  const name = PIECE_NAMES[m.captured];
  const own = sq === move.to ? `the ${name} you just moved to ${sq}` : `your ${name} on ${sq}`;
  const capturer = PIECE_NAMES[m.piece];
  const text = undefended
    ? `The engine's line suggests ${own} was left undefended and can be captured (${m.san}).`
    : `The engine's line suggests ${own} can be captured by ${article(capturer)} ${capturer} (${m.san}), a less valuable piece.`;
  return {
    type: 'hanging-piece',
    certainty: 'pattern',
    headline: `A piece may have been left hanging: ${name} on ${sq}.`,
    lines: [text],
  };
}

function ruleForkOrCheck(ctx) {
  const { chessAfter, color, cfg, pvAfter, drop } = ctx;
  if (!pvAfter.length || drop < 1) return null;
  const opp = other(color);
  const probe = new Chess(chessAfter.fen());
  let m;
  try {
    m = applyUci(probe, pvAfter[0]);
  } catch {
    return null;
  }
  if (m.piece === 'k') return null;
  const s = m.to;
  const targets = [];
  const board = probe.board();
  for (const row of board) {
    for (const p of row) {
      if (!p || p.color !== color || p.type === 'k') continue;
      if (!probe.attackers(p.square, opp).includes(s)) continue;
      const worth = cfg.pieceValues[p.type];
      const undefended = probe.attackers(p.square, color).length === 0;
      if (worth > cfg.pieceValues[m.piece] || undefended) targets.push(p);
    }
  }
  const check = probe.isCheck();
  const count = targets.length + (check ? 1 : 0);
  if (count >= 2) {
    const names = targets.slice(0, 2).map((p) => `your ${PIECE_NAMES[p.type]} on ${p.square}`);
    const what = check ? ['your king (check)', ...names].slice(0, 2) : names;
    return {
      type: 'fork-or-check',
      certainty: 'pattern',
      headline: `This may have allowed a fork: ${m.san}.`,
      lines: [
        `The engine's best reply, ${m.san}, attacks ${what[0]} and ${what[1]} at the same time, so one of them is likely to be lost.`,
      ],
    };
  }
  if (check && drop >= cfg.explain.materialDropMin) {
    return {
      type: 'fork-or-check',
      certainty: 'pattern',
      headline: `This may have walked into a check: ${m.san}.`,
      lines: [`The engine's best reply, ${m.san}, is a check, and the line that follows costs you about ${fmtPts(drop)} of material.`],
    };
  }
  return null;
}

function ruleMissedCapture(ctx) {
  const { chessBefore, color, cfg, bestUci, bestSan, move } = ctx;
  if (!bestUci) return null;
  const opp = other(color);
  const best = chessBefore.moves({ verbose: true }).find((m) => m.from + m.to + (m.promotion || '') === bestUci);
  if (!best || !best.captured) return null;
  if (move.captured && move.uci === bestUci) return null;
  const sq = capturedSquare(best);
  const name = PIECE_NAMES[best.captured];
  const undefended = chessBefore.attackers(sq, opp).length === 0;
  return {
    type: 'missed-capture',
    certainty: 'pattern',
    headline: `A capture was available: ${bestSan}.`,
    lines: [
      `The engine's best move was ${bestSan}, taking the ${name} on ${sq}${undefended ? ', which was undefended' : ''}. You played ${move.san} instead.`,
    ],
  };
}

function ruleMaterialLoss(ctx) {
  const { cfg, drop, plies, pvAfterSan } = ctx;
  if (drop < cfg.explain.materialDropMin) return null;
  return {
    type: 'material-loss',
    certainty: 'pattern',
    headline: 'This may lose material to a short tactic.',
    lines: [
      `In the engine's main reply line (${pvAfterSan.slice(0, plies).join(' ')}) you end up about ${fmtPts(drop)} of material down within ${plies} plies.`,
    ],
  };
}

function ruleThrewAdvantage(ctx) {
  const { cfg, cat, evalBefore, evalAfter, color } = ctx;
  if (!atLeast(cat, 'mistake')) return null;
  const before = winChance(evalBefore, color, cfg);
  const after = winChance(evalAfter, color, cfg);
  if (before < cfg.explain.winningBefore || after >= cfg.explain.winningAfterBelow) return null;
  return {
    type: 'threw-advantage',
    certainty: 'engine',
    headline: 'You were clearly winning, and this move gave most of that away.',
    lines: [
      `The engine rated your position ${formatScore(evalBefore, color)} before this move and ${formatScore(evalAfter, color)} afterwards.`,
    ],
  };
}

function fmtPts(n) {
  return n === 1 ? '1 point' : `${n} points`;
}

const RULES = [ruleMissedMate, ruleAllowedMate, ruleHanging, ruleForkOrCheck, ruleMissedCapture, ruleMaterialLoss, ruleThrewAdvantage];

/**
 * Explain one move. Returns null when the move is not bad enough to need an explanation.
 *
 * input: {
 *   move:   { san, uci, color, fenBefore, fenAfter, captured },
 *   cat, evalBefore, evalAfter (white-POV scores), bestUci, pvBefore, pvAfter (UCI arrays), depth
 * }
 */
export function explainMove(input, cfg = CONFIG) {
  const { move, cat, evalBefore, evalAfter, bestUci, pvBefore = [], pvAfter = [] } = input;
  if (!atLeast(cat, cfg.explain.minCategory)) return null;
  const color = move.color;

  const chessBefore = new Chess(move.fenBefore);
  const chessAfter = new Chess(move.fenAfter);
  const bestSan = bestUci ? uciToSan(move.fenBefore, bestUci) : null;
  const pvBeforeSan = pvToSan(move.fenBefore, pvBefore, 6);
  const pvAfterSan = pvToSan(move.fenAfter, pvAfter, 6);
  let drop = 0;
  let plies = 0;
  if (pvAfter.length) {
    try {
      // Measured from the position BEFORE the move, so an even trade (you capture, they recapture)
      // does not count as lost material.
      ({ drop, plies } = materialDropAlongPv(move.fenBefore, [move.uci, ...pvAfter], color, cfg.explain.pvPlies + 1, cfg));
      plies = Math.max(0, plies - 1);
    } catch {
      /* ignore: rules that need material will simply not match */
    }
  }

  const ctx = {
    move, cat, color, cfg, evalBefore, evalAfter, bestUci, bestSan, pvAfter,
    pvBeforeSan, pvAfterSan, replySan: pvAfterSan[0] ?? null,
    chessBefore, chessAfter, drop, plies,
  };

  const matches = [];
  for (const rule of RULES) {
    let r = null;
    try {
      r = rule(ctx);
    } catch {
      r = null; // a rule failing must never break the analysis
    }
    if (r) matches.push(r);
  }

  const best = bestSan ? `The engine preferred ${bestSan}.` : '';
  if (!matches.length) {
    return {
      type: 'unclassified',
      tags: [],
      certainty: 'none',
      headline: 'The engine found a better move.',
      lines: [
        `${best} This tool did not detect a simple reason (a hanging piece, fork, missed capture or mate), so it does not guess why.`.trim(),
      ],
      bestSan,
      replySan: pvAfterSan[0] ?? null,
      bestLine: pvBeforeSan,
      replyLine: pvAfterSan,
    };
  }
  const primary = matches[0];
  return {
    type: primary.type,
    tags: matches.map((m) => m.type),
    certainty: primary.certainty,
    headline: primary.headline,
    lines: [...primary.lines, ...matches.slice(1).filter((m) => m.type === 'threw-advantage').flatMap((m) => m.lines)],
    bestSan,
    replySan: pvAfterSan[0] ?? null,
    bestLine: pvBeforeSan,
    replyLine: pvAfterSan,
  };
}

export const CERTAINTY_TEXT = {
  engine: 'Direct engine result',
  pattern: 'Detected pattern - a hint, not a proof',
  none: 'No pattern detected',
};
