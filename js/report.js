// Pattern report across several analyzed games.
// All numbers come straight from the per-move analysis; the advice is chosen by simple, visible rules
// (see `buildRecommendations`) and always quotes the evidence it is based on.

import { CONFIG } from './config.js';
import { MISTAKE_TYPE_LABELS } from './explain.js';
import { sideAccuracy } from './classify.js';
import { openingName } from './scan.js';

const norm = (s) => String(s ?? '').trim().toLowerCase();
const isBad = (m) => m.cat === 'mistake' || m.cat === 'miss' || m.cat === 'blunder';

/**
 * Whose moves does the report cover? Uses the typed name when given; otherwise the name that appears in
 * at least 60% of the games (and at least 2 games). Returns null when it cannot be decided
 * (then the report pools both sides of every game).
 */
export function pickFocus(games, typedName) {
  const typed = norm(typedName);
  if (typed) return typed;
  if (games.length < 2) return null;
  const counts = new Map();
  for (const g of games) {
    for (const n of new Set([norm(g.white), norm(g.black)])) counts.set(n, (counts.get(n) || 0) + 1);
  }
  let best = null;
  for (const [n, c] of counts) if (!best || c > best.c) best = { n, c };
  return best && best.c >= 2 && best.c / games.length >= 0.6 ? best.n : null;
}

/** Colours the focus player had in this game ([] if absent, both colours when no focus). */
export function sidesFor(game, focus) {
  if (!focus) return ['w', 'b'];
  const sides = [];
  if (norm(game.white) === focus) sides.push('w');
  if (norm(game.black) === focus) sides.push('b');
  return sides;
}

function outcome(game, color) {
  const r = game.result;
  if (r === '1/2-1/2') return 'draw';
  if (r === '1-0') return color === 'w' ? 'win' : 'loss';
  if (r === '0-1') return color === 'b' ? 'win' : 'loss';
  return null;
}

function stats(moves) {
  const bad = moves.filter(isBad).length;
  return {
    moves: moves.length,
    accuracy: sideAccuracy(moves), // same scale as the accuracy shown for each game
    mistakes: bad,
    blunders: moves.filter((m) => m.cat === 'blunder').length,
    mistakeRate: moves.length ? bad / moves.length : null,
  };
}

/** entries: [{ game, result }] where result comes from analyzeGame/buildResult. */
export function buildReport(entries, typedName = '', cfg = CONFIG) {
  const games = entries.map((e) => e.game);
  const focus = pickFocus(games, typedName);
  const rows = []; // one per analysed move by a focus side
  const colorGames = { w: 0, b: 0 };
  const records = { w: { win: 0, draw: 0, loss: 0 }, b: { win: 0, draw: 0, loss: 0 } };
  let usedGames = 0;

  for (const { game, result } of entries) {
    const sides = sidesFor(game, focus);
    if (!sides.length) continue;
    usedGames++;
    for (const c of sides) {
      colorGames[c]++;
      const o = outcome(game, c);
      if (o) records[c][o]++;
    }
    for (const m of result.moves) if (sides.includes(m.color)) rows.push({ ...m, hasClock: m.clock != null });
  }

  const report = {
    focus,
    pooled: !focus,
    games: usedGames,
    skippedGames: entries.length - usedGames,
    smallSample: usedGames < cfg.report.smallSampleGames,
    overall: stats(rows),
    phases: {},
    time: null,
    types: [],
    colors: {},
    recommendations: [],
  };

  for (const p of ['opening', 'middlegame', 'endgame']) report.phases[p] = stats(rows.filter((r) => r.phase === p));

  // Time pressure
  const withClock = rows.filter((r) => r.hasClock);
  const low = withClock.filter((r) => r.lowTime);
  const normal = withClock.filter((r) => !r.lowTime);
  const lowS = stats(low);
  const normS = stats(normal);
  report.time = {
    hasClocks: withClock.length > 0,
    clockMoves: withClock.length,
    low: lowS,
    normal: normS,
    enough: low.length >= cfg.timePressure.minLowTimeMoves && normal.length >= cfg.timePressure.minLowTimeMoves,
    ratio:
      lowS.mistakeRate == null || normS.mistakeRate == null
        ? null
        : normS.mistakeRate > 0
          ? lowS.mistakeRate / normS.mistakeRate
          : lowS.mistakeRate > 0 ? Infinity : null,
  };

  // Mistake types (mistakes and blunders only)
  const bad = rows.filter(isBad);
  const typeCounts = new Map();
  let threwAdvantage = 0;
  for (const r of bad) {
    const t = r.explanation?.type ?? 'unclassified';
    typeCounts.set(t, (typeCounts.get(t) || 0) + 1);
    if (r.explanation?.tags?.includes('threw-advantage') && t !== 'threw-advantage') threwAdvantage++;
  }
  report.types = [...typeCounts.entries()]
    .map(([type, count]) => ({ type, label: MISTAKE_TYPE_LABELS[type] ?? type, count, share: count / bad.length }))
    .sort((a, b) => b.count - a.count);
  report.threwAdvantageExtra = threwAdvantage;

  // Colours
  for (const c of ['w', 'b']) {
    report.colors[c] = { games: colorGames[c], record: records[c], ...stats(rows.filter((r) => r.color === c)) };
  }

  report.recommendations = buildRecommendations(report, cfg);
  return report;
}

/** Results per opening and colour for one player, most played first. Needs no engine, so it covers every loaded game. */
export function buildOpenings(games, focus, limit = 6) {
  const me = norm(focus);
  const rows = new Map();
  for (const g of games) {
    if (!g.valid || !me) continue;
    const name = openingName(g.headers);
    if (name === 'Other') continue;
    for (const c of sidesFor(g, me)) {
      const o = outcome(g, c);
      if (!o) continue;
      const key = `${name}|${c}`;
      if (!rows.has(key)) rows.set(key, { name, color: c, games: 0, win: 0, draw: 0, loss: 0 });
      const r = rows.get(key);
      r.games++;
      r[o]++;
    }
  }
  return [...rows.values()]
    .map((r) => ({ ...r, score: (r.win + r.draw / 2) / r.games }))
    .sort((a, b) => b.games - a.games || b.score - a.score)
    .slice(0, limit);
}

/** One player's accuracy game by game, oldest first. `entries` is newest first, like the game list. */
export function buildTrend(entries, focus) {
  const me = norm(focus);
  const points = [];
  for (const { game, result } of entries) {
    const sides = me ? sidesFor(game, me) : [];
    if (sides.length !== 1 || result.accuracy[sides[0]] == null) continue;
    points.push({
      id: game.id,
      accuracy: result.accuracy[sides[0]],
      outcome: outcome(game, sides[0]),
      opponent: sides[0] === 'w' ? game.black : game.white,
    });
  }
  return points.reverse();
}

const ADVICE = {
  'hanging-piece': {
    title: 'Check what is undefended before every move',
    advice: 'Before you move, list your pieces that nothing protects and ask "can anything attack them now?". Do the same for the piece you are about to move.',
  },
  'fork-or-check': {
    title: 'Look for forks and checks before moving',
    advice: 'For each candidate move, look at your opponent\'s checks and at squares where one piece could attack two of yours (knights are the usual culprits).',
  },
  'missed-capture': {
    title: 'Look at captures first',
    advice: 'When it is your turn, scan every capture and check available to you before you consider quiet moves. Several of your mistakes were a better capture left on the board.',
  },
  'missed-mate': {
    title: 'Practise short checkmate puzzles',
    advice: 'You overlooked forced mates. Mate-in-2 and mate-in-3 puzzles train the habit of checking every forcing move (checks, then captures, then threats).',
  },
  'allowed-mate': {
    title: 'Check your king\'s safety',
    advice: 'Before moving, ask whether your move opens lines to your king or removes a defender. Games ended with the engine seeing a forced mate against you.',
  },
  'material-loss': {
    title: 'Calculate two or three moves deeper in tactical positions',
    advice: 'Several mistakes lost material within a few moves. When there are captures or checks on the board, calculate the forcing lines to the end before choosing.',
  },
  'missed-tactic': {
    title: 'Look for tactics when it is your move',
    advice: 'Several times a short combination would have won material. Before a quiet move, look at every check, capture and threat you have and follow each one for two or three moves.',
  },
  'king-attack': {
    title: 'Notice attacks on your king earlier',
    advice: 'Count how many enemy pieces point at the squares around your king. When there are two or more, bring a defender or trade one of the attackers before doing anything else.',
  },
  promotion: {
    title: 'Watch the passed pawns',
    advice: 'Stop an enemy passed pawn early, with a piece in front of it, and push your own when the path is clear.',
  },
  'threw-advantage': {
    title: 'Convert winning positions carefully',
    advice: 'When you are clearly ahead, prefer simple moves: trade pieces, keep your king safe and double-check that your move does not hang anything.',
  },
};

/**
 * Pick the three most useful things to work on. Each candidate gets a 0-1 score:
 *   mistake type : its share of all mistakes + blunders (needs >= minMistakesForPatterns mistakes)
 *   weak phase   : how much worse its mistake rate is than the average of the other phases
 *   time pressure: how much higher the low-time mistake rate is (needs enough clock data)
 *   colour gap   : accuracy difference between White and Black
 * The three highest scores are shown, with the numbers behind them.
 */
export function buildRecommendations(report, cfg = CONFIG) {
  const cands = [];
  const totalBad = report.overall.mistakes;

  if (totalBad >= cfg.report.minMistakesForPatterns) {
    for (const t of report.types) {
      const a = ADVICE[t.type];
      if (!a || t.count < 2) continue;
      cands.push({
        id: t.type,
        title: a.title,
        advice: a.advice,
        evidence: `${t.count} of your ${totalBad} mistakes and blunders (${Math.round(t.share * 100)}%) were of this kind: "${t.label.toLowerCase()}".`,
        score: t.share,
      });
    }
    const extra = report.threwAdvantageExtra;
    if (extra >= 2 && !cands.some((c) => c.id === 'threw-advantage')) {
      cands.push({
        id: 'threw-advantage',
        ...ADVICE['threw-advantage'],
        evidence: `In ${extra} mistakes or blunders you were already clearly ahead.`,
        score: Math.min(1, extra / totalBad),
      });
    }
  }

  const phases = Object.entries(report.phases).filter(([, s]) => s.moves >= cfg.report.minMovesPerPhase);
  if (phases.length >= 2) {
    for (const [name, s] of phases) {
      const others = phases.filter(([n]) => n !== name).map(([, o]) => o);
      const otherMoves = others.reduce((a, o) => a + o.moves, 0);
      const otherRate = others.reduce((a, o) => a + o.mistakes, 0) / otherMoves;
      if (s.mistakeRate > otherRate * 1.5 && s.mistakes >= 2) {
        cands.push({
          id: `phase-${name}`,
          title: `Strengthen your ${name}`,
          advice: PHASE_ADVICE[name],
          evidence: `Mistake rate in the ${name}: ${(s.mistakeRate * 100).toFixed(1)}% of moves, versus ${(otherRate * 100).toFixed(1)}% in your other phases (accuracy ${s.accuracy.toFixed(0)}%).`,
          score: Math.min(1, (s.mistakeRate - otherRate) / Math.max(s.mistakeRate, 0.01)) * 0.9,
        });
      }
    }
  }

  const t = report.time;
  if (t.hasClocks && t.enough && t.ratio != null && t.ratio >= cfg.timePressure.ratioToReport) {
    cands.push({
      id: 'time',
      title: 'Manage your clock',
      advice: 'Your errors cluster when time is short. Play the opening faster from memory or principles, and save thinking time for critical middlegame decisions.',
      evidence: `Mistake rate when low on time: ${(t.low.mistakeRate * 100).toFixed(1)}% of moves (${t.low.moves} moves), versus ${(t.normal.mistakeRate * 100).toFixed(1)}% otherwise.`,
      score: Math.min(1, (t.ratio - 1) / 3) * 0.95,
    });
  }

  const w = report.colors.w;
  const b = report.colors.b;
  if (!report.pooled && w.games >= 2 && b.games >= 2 && w.accuracy != null && b.accuracy != null) {
    const gap = Math.abs(w.accuracy - b.accuracy);
    if (gap >= cfg.report.colorGapPoints) {
      const weaker = w.accuracy < b.accuracy ? 'White' : 'Black';
      const weakS = w.accuracy < b.accuracy ? w : b;
      const strongS = weakS === w ? b : w;
      cands.push({
        id: 'color',
        title: `Work on your games as ${weaker}`,
        advice: `Review your opening choices and typical plans as ${weaker}; pick one or two simple openings and learn the main ideas rather than long lines.`,
        evidence: `Accuracy as ${weaker}: ${weakS.accuracy.toFixed(0)}% vs ${strongS.accuracy.toFixed(0)}% with the other colour.`,
        score: Math.min(1, gap / 25) * 0.7,
      });
    }
  }

  cands.sort((a, b2) => b2.score - a.score);
  const top = cands.slice(0, 3);
  if (top.length < 3 && report.smallSample) {
    top.push({
      id: 'more-games',
      title: 'Analyze more games',
      advice: 'Patterns need data. With only a few games, a single bad game can look like a habit. Analyze 10 or more games for a more reliable picture.',
      evidence: `This report covers ${report.games} game${report.games === 1 ? '' : 's'}.`,
      score: 0,
    });
  }
  if (top.length < 3 && totalBad < cfg.report.minMistakesForPatterns) {
    top.push({
      id: 'few-mistakes',
      title: 'Not enough mistakes to find a pattern',
      advice: 'There were too few mistakes in these games to point at a repeated weakness. That is a good sign - or the sample is small.',
      evidence: `${totalBad} mistake${totalBad === 1 ? '' : 's'} and blunders found.`,
      score: 0,
    });
  }
  return top.slice(0, 3);
}

const PHASE_ADVICE = {
  opening: 'Learn the first 8-10 moves of one opening as White and one defence as Black, focusing on the ideas (centre, development, castling) instead of memorising lines.',
  middlegame: 'Middlegames are decided by tactics. Daily tactics puzzles and a "blunder check" habit before each move pay off the most here.',
  endgame: 'Study the basic endgames (king and pawn, rook endings: Lucena and Philidor positions). Endgame technique is very learnable and converts directly into points.',
};
