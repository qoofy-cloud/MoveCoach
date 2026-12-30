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
import { atLeast, formatScore, scoreToCp, winChance } from './classify.js';
import { exchangeGain, loadWithTurn } from './special.js';

export const PIECE_NAMES = { p: 'pawn', n: 'knight', b: 'bishop', r: 'rook', q: 'queen', k: 'king' };
const SIDE_NAMES = { w: 'White', b: 'Black' };
const other = (c) => (c === 'w' ? 'b' : 'w');
const article = (name) => (/^[aeiou]/.test(name) ? 'an' : 'a');

export const MISTAKE_TYPE_LABELS = {
  'missed-mate': 'Missed a forced checkmate',
  'allowed-mate': 'Allowed a forced checkmate',
  'hanging-piece': 'Left a piece hanging',
  'fork-or-check': 'Walked into a fork or check',
  'missed-capture': 'Missed a winning capture',
  'missed-tactic': 'Missed a tactic that wins material',
  'material-loss': 'Lost material to a short tactic',
  promotion: 'Let a pawn promote',
  'king-attack': 'Allowed an attack on the king',
  'threw-advantage': 'Gave away a winning position',
  positional: 'Weaker position, no clear tactic',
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

/**
 * Follow a UCI line from `fen` and find where the captures settle down.
 * Returns { delta, lost, won, promoted, san, checks }: `delta` is the change in material balance for `color`
 * at the last quiet moment (no capture pending), `lost` / `won` are the piece types each side lost by then,
 * `san` is the line up to the moment that balance was first reached for good.
 */
export function settleLine(fen, line, color, maxPlies, cfg = CONFIG) {
  const chess = new Chess(fen);
  const v = cfg.pieceValues;
  const san = [];
  const lost = [];
  const won = [];
  const quiet = [{ n: 0, delta: 0, lost: 0, won: 0 }];
  let delta = 0;
  let promoted = null; // colour that promoted
  let promotedAt = 0;
  let checks = 0; // checks given against `color`
  const n = Math.min(line.length, maxPlies);
  let last = null;
  let played = 0;
  for (let i = 0; i < n; i++) {
    let m;
    try {
      m = applyUci(chess, line[i]);
    } catch {
      break;
    }
    played++;
    last = m;
    san.push(m.san);
    const sign = m.color === color ? 1 : -1;
    if (m.captured) {
      delta += sign * v[m.captured];
      (sign > 0 ? won : lost).push(m.captured);
    }
    if (m.promotion) {
      delta += sign * (v[m.promotion] - v.p);
      if (!promoted) promotedAt = i + 1;
      promoted ??= m.color;
    }
    if (m.color !== color && chess.isCheck()) checks++;
    const next = line[i + 1];
    const pending = !next || chess.get(next.slice(2, 4)) || next.length > 4 || chess.isCheck();
    if (!pending) quiet.push({ n: i + 1, delta, lost: lost.length, won: won.length });
  }
  // The line stopped right after a capture: count the recapture if there is a good one.
  if (played && played === line.length) {
    let end = delta;
    let isQuiet = true;
    if (last.captured && !chess.isGameOver()) {
      const back = exchangeGain(chess, last.to, cfg);
      isQuiet = back === 0;
      end += (chess.turn() === color ? 1 : -1) * back;
    }
    quiet.push({ n: played, delta: end, lost: lost.length, won: won.length, open: !isQuiet });
  }
  const final = quiet[quiet.length - 1];
  let at = quiet.length - 1;
  while (at > 0 && quiet[at - 1].delta === final.delta) at--;
  const q = quiet[at];
  return {
    delta: final.delta,
    lost: q.open ? null : lost.slice(0, q.lost),
    won: q.open ? null : won.slice(0, q.won),
    promoted: promotedAt && promotedAt <= final.n ? promoted : null,
    san: san.slice(0, q.n),
    checks,
  };
}

const listPieces = (types) => {
  const count = new Map();
  for (const p of types) count.set(p, (count.get(p) ?? 0) + 1);
  const words = [...count].sort((x, y) => 'qrbnp'.indexOf(x[0]) - 'qrbnp'.indexOf(y[0]))
    .map(([p, k]) => (k === 1 ? `a ${PIECE_NAMES[p]}` : `${['', '', 'two', 'three', 'four'][k] ?? k} ${PIECE_NAMES[p]}s`));
  return words.length > 1 ? `${words.slice(0, -1).join(', ')} and ${words[words.length - 1]}` : words[0] ?? '';
};

/** "a rook for a knight" from the two lists of captured pieces, equal pieces cancelled out. Null if unclear. */
export function tradeText(gave, got) {
  if (!gave || !got) return null;
  const g = [...gave];
  const r = [];
  const value = (p) => (p === 'b' ? 'n' : p); // bishop and knight count the same
  for (const p of got) {
    const i = g.findIndex((x) => value(x) === value(p));
    if (i >= 0) g.splice(i, 1);
    else r.push(p);
  }
  if (!g.length) return null;
  return r.length ? `${listPieces(g)} for ${listPieces(r)}` : listPieces(g);
}

/** Enemy pieces (not pawns or king) that attack a square next to `color`'s king. */
export function kingAttackers(chess, color) {
  const board = chess.board().flat().filter(Boolean);
  const king = board.find((p) => p.type === 'k' && p.color === color).square;
  const zone = new Set();
  for (const df of [-1, 0, 1]) {
    for (const dr of [-1, 0, 1]) {
      const f = king.charCodeAt(0) + df;
      const r = Number(king[1]) + dr;
      if (f >= 97 && f <= 104 && r >= 1 && r <= 8) for (const s of chess.attackers(String.fromCharCode(f) + r, other(color))) zone.add(s);
    }
  }
  return [...zone].map((s) => chess.get(s)).filter((p) => p && p.type !== 'p' && p.type !== 'k');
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

/** Centipawns the evaluation dropped, for the mover. */
const evalDrop = (ctx) => scoreToCp(ctx.evalBefore, ctx.color, ctx.cfg) - scoreToCp(ctx.evalAfter, ctx.color, ctx.cfg);
/** Material that is really at stake: how much better the engine's line ends than the played one. */
const swing = (ctx) => ctx.best.delta - ctx.played.delta;
/** One pawn is not the reason a position falls apart. */
const tooSmall = (ctx, points) => points <= 1 && evalDrop(ctx) > ctx.cfg.explain.pawnExplainsCp;
/** Did this move cost material compared with the engine's line? */
const costsMaterial = (ctx) => ctx.played.delta <= -1 && swing(ctx) >= 1 && !tooSmall(ctx, swing(ctx));
/** Did the engine's line win material that this move did not, and end up better for it? */
const missedMaterial = (ctx) => ctx.best.delta >= 1 && swing(ctx) >= 1 && !tooSmall(ctx, swing(ctx))
  && scoreToCp(ctx.evalBefore, ctx.color, ctx.cfg) >= ctx.cfg.explain.tacticMinCp;

function replyMove(ctx) {
  if (!ctx.pvAfter.length) return null;
  const probe = new Chess(ctx.move.fenAfter);
  try {
    return { m: applyUci(probe, ctx.pvAfter[0]), probe };
  } catch {
    return null;
  }
}

function ruleHanging(ctx) {
  const { chessAfter, chessBefore, color, cfg, move } = ctx;
  if (!costsMaterial(ctx)) return null;
  const r = replyMove(ctx);
  if (!r?.m.captured) return null;
  const { m } = r;
  const value = cfg.pieceValues[m.captured];
  if (value < cfg.explain.hangingMinValue) return null;
  const sq = capturedSquare(m);
  // the capture must win something by itself (not an even trade)
  if (sq === m.to && exchangeGain(new Chess(move.fenAfter), sq, cfg) < 1) return null;
  if (tooSmall(ctx, value)) return null;
  const opp = other(color);
  const defenders = chessAfter.attackers(sq, color);
  const name = PIECE_NAMES[m.captured];
  const capturer = PIECE_NAMES[m.piece];
  const moved = sq === move.to;
  const own = moved ? `the ${name} you just moved to ${sq}` : `your ${name} on ${sq}`;
  const lines = [];
  if (!defenders.length) lines.push(`The engine's line suggests ${own} was left undefended and can be captured (${m.san}).`);
  else if (cfg.pieceValues[m.piece] < value) lines.push(`The engine's line suggests ${own} can be captured by ${article(capturer)} ${capturer} (${m.san}), a less valuable piece.`);
  else lines.push(`The engine's line suggests ${own} is attacked more often than it is defended, so ${m.san} wins it.`);
  if (!moved) {
    const threat = loadWithTurn(move.fenBefore, opp);
    if (threat && exchangeGain(threat, sq, cfg) > 0) lines.push(`It was already under attack, and ${move.san} did not deal with that.`);
    else if (chessBefore.attackers(sq, color).includes(move.from ?? move.uci.slice(0, 2)) && !defenders.includes(move.uci.slice(2, 4))) {
      lines.push(`The ${PIECE_NAMES[chessBefore.get(move.uci.slice(0, 2)).type]} you moved had been defending it.`);
    }
  }
  return { type: 'hanging-piece', certainty: 'pattern', headline: `A piece may have been left hanging: ${name} on ${sq}.`, lines };
}

function ruleForkOrCheck(ctx) {
  const { color, cfg } = ctx;
  if (!costsMaterial(ctx)) return null;
  const r = replyMove(ctx);
  if (!r || r.m.piece === 'k') return null;
  const { m, probe } = r;
  const opp = other(color);
  const s = m.to;
  // a forking piece that can simply be taken is not a fork
  if (exchangeGain(new Chess(probe.fen()), s, cfg) > 0) return null;
  const board = probe.board().flat().filter(Boolean);
  const targets = board.filter((p) => {
    if (p.color !== color || p.type === 'k' || !probe.attackers(p.square, opp).includes(s)) return false;
    return cfg.pieceValues[p.type] > cfg.pieceValues[m.promotion ?? m.piece] || probe.attackers(p.square, color).length === 0;
  });
  const king = board.find((p) => p.type === 'k' && p.color === color);
  const forksKing = probe.isCheck() && probe.attackers(king.square, opp).includes(s); // not a discovered check
  if (targets.length + (forksKing ? 1 : 0) < 2) return null;
  const names = targets.sort((x, y) => cfg.pieceValues[y.type] - cfg.pieceValues[x.type]).map((p) => `your ${PIECE_NAMES[p.type]} on ${p.square}`);
  const what = forksKing ? ['your king (check)', ...names] : names;
  return {
    type: 'fork-or-check',
    certainty: 'pattern',
    headline: `This may have allowed a fork: ${m.san}.`,
    lines: [`The engine's best reply, ${m.san}, attacks ${what[0]} and ${what[1]} at the same time, so one of them is likely to be lost.`],
  };
}

function rulePromotion(ctx) {
  const opp = other(ctx.color);
  if (ctx.played.promoted === opp && ctx.best.promoted !== opp) {
    return {
      type: 'promotion', certainty: 'pattern',
      headline: 'This may let a pawn promote.',
      lines: [`In the engine's line your opponent gets a new queen: ${ctx.playedText}.`],
    };
  }
  if (ctx.best.promoted === ctx.color && ctx.played.promoted !== ctx.color) {
    return {
      type: 'promotion', certainty: 'pattern',
      headline: 'You could have promoted a pawn.',
      lines: [`The engine's line gets a pawn through: ${ctx.bestText}.`],
    };
  }
  return null;
}

function ruleMissedCapture(ctx) {
  const { chessBefore, color, cfg, bestUci, bestSan, move } = ctx;
  if (!bestUci || move.uci === bestUci || !missedMaterial(ctx)) return null;
  const best = chessBefore.moves({ verbose: true }).find((m) => m.from + m.to + (m.promotion || '') === bestUci);
  if (!best?.captured) return null;
  const sq = capturedSquare(best);
  // only captures that win something by themselves; an even trade is not a "missed capture"
  if (sq === best.to && exchangeGain(new Chess(move.fenBefore), sq, cfg) < 1) return null;
  if (tooSmall(ctx, cfg.pieceValues[best.captured])) return null;
  const undefended = chessBefore.attackers(sq, other(color)).length === 0;
  return {
    type: 'missed-capture',
    certainty: 'pattern',
    headline: `You could have won material: ${bestSan}.`,
    lines: [`The engine's best move was ${bestSan}, taking the ${PIECE_NAMES[best.captured]} on ${sq}${undefended ? ', which was undefended' : ''}. You played ${move.san} instead.`],
  };
}

function ruleMissedTactic(ctx) {
  if (!ctx.bestUci || ctx.move.uci === ctx.bestUci || !missedMaterial(ctx)) return null;
  const what = tradeText(ctx.best.won, ctx.best.lost);
  return {
    type: 'missed-tactic',
    certainty: 'pattern',
    headline: `You may have missed a tactic: ${ctx.bestSan}.`,
    lines: [`In the engine's line you win ${what ?? `about ${fmtPts(ctx.best.delta)} of material`}: ${ctx.bestText}.`],
  };
}

function ruleMaterialLoss(ctx) {
  if (!costsMaterial(ctx)) return null;
  const what = tradeText(ctx.played.lost, ctx.played.won);
  return {
    type: 'material-loss',
    certainty: 'pattern',
    headline: 'This may lose material.',
    lines: [`In the engine's line you lose ${what ?? `about ${fmtPts(-ctx.played.delta)} of material`}: ${ctx.playedText}.`],
  };
}

/** The evaluation fell far more than the material explains, and the enemy pieces are around the king. */
function ruleKingAttack(ctx) {
  const { cfg, color } = ctx;
  if (detectPhase(ctx.move.fenBefore, cfg) === 'endgame' || !ctx.pvAfter.length) return null;
  if (evalDrop(ctx) - Math.max(0, swing(ctx)) * 100 < cfg.explain.kingAttackCp) return null;
  if (scoreToCp(ctx.evalAfter, color, cfg) > -100) return null;
  const r = replyMove(ctx);
  if (!r) return null;
  const near = kingAttackers(r.probe, color);
  const { checks } = ctx.played;
  if (!(near.length >= 2 && near.some((p) => p.type === 'q' || p.type === 'r')) && checks < 2) return null;
  const facts = [];
  if (near.length) facts.push(`after ${r.m.san} ${near.length === 1 ? 'one enemy piece attacks' : `${near.length} enemy pieces attack`} the squares around your king`);
  if (checks) facts.push(`the engine's line contains ${checks} check${checks === 1 ? '' : 's'} against you`);
  return {
    type: 'king-attack',
    certainty: 'pattern',
    headline: 'Your king may be in danger after this.',
    lines: [`The problem looks like king safety more than material: ${facts.join(', and ')}. The line: ${ctx.playedText}.`],
  };
}

const HOME = { w: '1', b: '8' };
const developsMinor = (m) => (m.piece === 'n' || m.piece === 'b') && m.from[1] === HOME[m.color] && m.to[1] !== HOME[m.color];

function isPassed(chess, sq, color) {
  const dir = color === 'w' ? 1 : -1;
  for (const p of chess.board().flat()) {
    if (!p || p.type !== 'p' || p.color === color) continue;
    if (Math.abs(p.square.charCodeAt(0) - sq.charCodeAt(0)) <= 1 && (Number(p.square[1]) - Number(sq[1])) * dir > 0) return false;
  }
  return true;
}

/** Biggest enemy target the piece on `sq` attacks after a move: worth more than it, or undefended. Pawns ignored. */
export function threatFrom(chess, sq, cfg) {
  const p = chess.get(sq);
  if (!p || p.type === 'k') return null;
  // the attacker must not be free to take
  if (exchangeGain(new Chess(chess.fen()), sq, cfg) > 0) return null;
  return chess.board().flat()
    .filter((x) => x && x.color !== p.color && x.type !== 'k' && x.type !== 'p' && chess.attackers(x.square, p.color).includes(sq)
      && (cfg.pieceValues[x.type] > cfg.pieceValues[p.type] || !chess.attackers(x.square, x.color).length))
    .sort((x, y) => cfg.pieceValues[y.type] - cfg.pieceValues[x.type])[0] ?? null;
}

/** Things that are true on the board and commonly matter when no material changes hands. At most two. */
function positionalFacts(ctx) {
  const { cfg, color, move, chessBefore, bestUci, bestSan } = ctx;
  const facts = [];
  const phase = detectPhase(move.fenBefore, cfg);
  const played = chessBefore.moves({ verbose: true }).find((m) => m.from + m.to + (m.promotion || '') === move.uci);
  const best = chessBefore.moves({ verbose: true }).find((m) => m.from + m.to + (m.promotion || '') === bestUci);
  if (!played || !best) return facts;
  const castles = (m) => m.flags.includes('k') || m.flags.includes('q');
  const rights = (fen) => fen.split(' ')[2].replace(color === 'w' ? /[^KQ]/g : /[^kq]/g, '').length;

  if (castles(best) && !castles(played)) facts.push(`${bestSan} would have brought your king to safety.`);
  else if (phase !== 'endgame' && !castles(played) && rights(move.fenBefore) && !rights(move.fenAfter)) facts.push(`${move.san} gives up your right to castle.`);

  // even trades: same square, wrong piece / traded too early / should have traded
  const even = (m) => {
    if (!m.captured || m.captured === 'p') return false;
    const c = new Chess(move.fenBefore);
    applyUci(c, m.from + m.to + (m.promotion || ''));
    return exchangeGain(c, m.to, cfg) >= cfg.pieceValues[m.captured];
  };
  if (played.captured && best.captured && played.to === best.to) facts.push(`Taking on ${best.to} was right, but with the ${PIECE_NAMES[best.piece]} instead of the ${PIECE_NAMES[played.piece]}.`);
  else if (even(best)) facts.push(`${bestSan} would have traded pieces first.`);
  else if (even(played)) facts.push(`${move.san} trades pieces, and the engine preferred to wait with that.`);

  const r = replyMove(ctx);
  if (r) {
    const hit = threatFrom(r.probe, r.m.to, cfg);
    if (hit) facts.push(`${r.m.san} now attacks your ${PIECE_NAMES[hit.type]} on ${hit.square}, so you have to react to it.`);
  }
  const afterBest = new Chess(move.fenBefore);
  applyUci(afterBest, bestUci);
  const target = threatFrom(afterBest, best.to, cfg);
  if (target) facts.push(`${bestSan} would have attacked the ${PIECE_NAMES[target.type]} on ${target.square}.`);

  if (phase !== 'endgame') {
    if (developsMinor(best) && !developsMinor(played) && !castles(played)) facts.push(`${bestSan} would have brought a new piece into the game.`);
    else if (best.piece === 'p' && 'de'.includes(best.to[0]) && '45'.includes(best.to[1]) && played.to !== best.to) facts.push(`${bestSan} would have fought for the centre.`);
    if (played.piece === 'n' && 'ah'.includes(played.to[0]) && !(best.piece === 'n' && 'ah'.includes(best.to[0]))) facts.push(`On ${played.to}, at the edge of the board, your knight reaches fewer squares.`);
  }
  if (phase !== 'endgame' && played.piece === 'p' && !played.captured) {
    const king = chessBefore.board().flat().find((p) => p?.type === 'k' && p.color === color).square;
    const castled = king[1] === HOME[color] && !'de'.includes(king[0]);
    if (castled && Math.abs(king.charCodeAt(0) - played.from.charCodeAt(0)) <= 1 && played.from[1] === (color === 'w' ? '2' : '7')) facts.push(`${move.san} moves a pawn that was sheltering your king.`);
  }
  if (best.piece === 'p' && isPassed(chessBefore, best.from, color)) facts.push(`${bestSan} would have pushed your passed pawn.`);
  if (r?.m.piece === 'p' && isPassed(ctx.chessAfter, r.m.from, other(color))) facts.push(`${r.m.san} pushes your opponent's passed pawn.`);
  if (phase === 'endgame' && best.piece === 'k' && played.piece !== 'k' && !chessBefore.isCheck()) facts.push(`${bestSan} would have used your king, which is a strong piece in the endgame.`);
  return facts.slice(0, 2);
}

function rulePositional(ctx) {
  const facts = positionalFacts(ctx);
  if (!facts.length) return null;
  return {
    type: 'positional',
    certainty: 'pattern',
    headline: `${ctx.bestSan} was more useful here.`,
    lines: [`${ctx.played.delta >= 0 && swing(ctx) <= 0 ? 'No material is lost, but the' : 'The'} engine likes your position less after ${ctx.move.san}. What may matter: ${facts.join(' ')}`],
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

// Most concrete reason first. Two rules can both be true; the first one becomes the headline.
const RULES = [
  ruleMissedMate, ruleAllowedMate, rulePromotion, ruleKingAttack, ruleHanging, ruleForkOrCheck, ruleMaterialLoss,
  ruleMissedCapture, ruleMissedTactic, ruleThrewAdvantage, rulePositional,
];
// Extra sentences worth adding under another headline.
const ALSO = {
  'missed-capture': ['hanging-piece', 'fork-or-check', 'material-loss'],
  'missed-tactic': ['hanging-piece', 'fork-or-check', 'material-loss'],
  'threw-advantage': null, // under any headline
  positional: ['threw-advantage'],
};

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
  const maxPlies = cfg.explain.settlePlies;
  const none = { delta: 0, lost: [], won: [], promoted: null, san: [], checks: 0 };
  let played = none;
  let bestEnd = none;
  try {
    played = settleLine(move.fenBefore, [move.uci, ...pvAfter], color, maxPlies, cfg);
    if (bestUci) bestEnd = settleLine(move.fenBefore, pvBefore[0] === bestUci ? pvBefore : [bestUci], color, maxPlies, cfg);
  } catch {
    /* ignore: rules that need material will simply not match */
  }
  // enough of each line to see the point, starting with the first move
  const upTo = (line, n) => line.slice(0, Math.max(2, Math.min(n, 8))).join(' ');

  const ctx = {
    move, cat, color, cfg, evalBefore, evalAfter, bestUci, bestSan, pvAfter,
    pvBeforeSan, pvAfterSan, replySan: pvAfterSan[0] ?? null,
    chessBefore, chessAfter, played, best: bestEnd,
    playedText: upTo([move.san, ...pvToSan(move.fenAfter, pvAfter, 8)], played.san.length || 6),
    bestText: upTo(pvToSan(move.fenBefore, pvBefore.length ? pvBefore : [bestUci], 8), bestEnd.san.length || 6),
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
        `${best} This tool did not detect a simple reason, so it does not guess why. Compare the two engine lines below.`.trim(),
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
    lines: [
      ...primary.lines,
      ...matches.slice(1).filter((m) => m.type in ALSO && (ALSO[m.type] === null || ALSO[m.type].includes(primary.type)))
        .slice(0, 2).flatMap((m) => m.lines),
    ],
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
