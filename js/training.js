// The training profile and the coach. Pure logic (no DOM), rule-based: every statement the coach
// makes is computed from the player's own scanned games and practice answers. No AI service is used.

import { MISTAKE_TYPE_LABELS } from './explain.js';
import { resultCache } from './cache.js';
import { isIncluded } from './types.js';
import { prettyOpening } from './gameinfo.js';

export const STORE_KEY = 'movecoach:train:v1';
export const REVIEW_DAYS = [0, 1, 3, 7, 21]; // spaced repetition: days until a solved position returns
export const SESSION_SIZE = 10;

export const emptyStore = (user = '') => ({ v: 1, user, games: {}, items: {}, days: {} });

export function loadStore(storage = globalThis.localStorage) {
  try {
    const s = JSON.parse(storage.getItem(STORE_KEY));
    if (s?.v === 1 && s.games && s.items && s.days) return s;
  } catch {
    /* unreadable or unavailable: start fresh */
  }
  return emptyStore();
}

/**
 * Returns false when the browser would not store it (private mode or full). Browsers allow only about
 * 5 MB, so when space runs out, saved game reviews are cleared first (they can be re-analyzed), then
 * the oldest positions that were never practised are dropped.
 */
export function saveStore(store, storage = globalThis.localStorage, freeSpace = () => resultCache.clear()) {
  const attempt = () => {
    try {
      storage.setItem(STORE_KEY, JSON.stringify(store));
      return true;
    } catch {
      return false;
    }
  };
  if (attempt()) return true;
  if (freeSpace() && attempt()) return true;
  for (;;) {
    const spare = Object.values(store.items).filter((i) => i.box == null).sort((a, b) => a.date.localeCompare(b.date));
    if (spare.length <= 200) return false;
    for (const i of spare.slice(0, Math.ceil(spare.length / 4))) delete store.items[i.id];
    if (attempt()) return true;
  }
}

const isObject = (x) => !!x && typeof x === 'object' && !Array.isArray(x);
const FEN = /^[pnbrqkPNBRQK1-8]+(\/[pnbrqkPNBRQK1-8]+){7} [wb] /;
const UCI = /^[a-h][1-8][a-h][1-8][qrbn]?$/;
const usable = (i, id) => isObject(i) && i.id === id && FEN.test(i.fen) && UCI.test(i.uci) && UCI.test(i.best)
  && ['mistake', 'blunder'].includes(i.cat) && (i.color === 'w' || i.color === 'b') && typeof i.date === 'string'
  && Number.isFinite(i.loss) && Number.isFinite(i.ply);

/** Read a backup file. Throws a readable error for anything that is not one; unusable positions are left out. */
export function parseBackup(text) {
  const fail = () => new Error('That file is not a MoveCoach backup.');
  let s;
  try {
    s = JSON.parse(text);
  } catch {
    throw fail();
  }
  if (s?.v !== 1 || typeof s.user !== 'string' || !isObject(s.games) || !isObject(s.items) || !isObject(s.days)) throw fail();
  const keep = (obj, ok) => Object.fromEntries(Object.entries(obj).filter(([k, v]) => ok(v, k)));
  return {
    v: 1,
    user: s.user,
    games: keep(s.games, (g) => isObject(g) && typeof g.date === 'string'),
    items: keep(s.items, usable),
    days: keep(s.days, (d, k) => /^\d{4}-\d\d-\d\d$/.test(k) && isObject(d)),
  };
}

/**
 * The store as the player wants to see it: games of excluded types and their positions are hidden, not
 * deleted. The position and day records are the same objects, so practice still updates the real store.
 */
export function visibleStore(store, excluded) {
  const games = Object.fromEntries(Object.entries(store.games).filter(([, g]) => isIncluded(g.type, excluded)));
  const items = Object.fromEntries(Object.entries(store.items).filter(([, i]) => isIncluded(store.games[i.gameId]?.type, excluded)));
  return { ...store, games, items };
}

/** Add one scanned game. Practice progress of positions already known is kept. */
export function addScan(store, { game, mistakes }) {
  store.games[game.id] = game;
  for (const m of mistakes) {
    const old = store.items[m.id];
    store.items[m.id] = {
      ...m, gameId: game.id, date: game.date, opponent: game.opponent, opening: game.opening,
      box: old?.box ?? null, due: old?.due ?? null, tries: old?.tries ?? 0, solved: old?.solved ?? 0,
    };
  }
  return store;
}

export const dayString = (d = new Date()) =>
  `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;

export function addDays(day, n) {
  const d = new Date(`${day}T12:00:00`);
  d.setDate(d.getDate() + n);
  return dayString(d);
}

/** Record a practice answer. `correct` means solved without seeing the answer. */
export function grade(store, id, correct, today = dayString()) {
  const it = store.items[id];
  if (!it) return;
  it.tries++;
  if (correct) {
    it.solved++;
    it.box = Math.min(REVIEW_DAYS.length - 1, (it.box ?? 0) + 1);
  } else it.box = 0;
  it.due = addDays(today, REVIEW_DAYS[it.box]);
  const d = (store.days[today] ??= { done: 0, right: 0 });
  d.done++;
  if (correct) d.right++;
}

/** Consecutive days with practice, counting back from today (or yesterday, if today is still open). */
export function streak(store, today = dayString()) {
  let day = store.days[today] ? today : addDays(today, -1);
  let n = 0;
  while (store.days[day]) {
    n++;
    day = addDays(day, -1);
  }
  return n;
}

export const AREA_INFO = {
  'hanging-piece': { tip: 'Before every move, ask: which of my pieces has no defender?', drill: 'Find the move that keeps everything protected.' },
  'fork-or-check': { tip: 'Check your opponent\'s checks and knight jumps before you move.', drill: 'Find the move that avoids the double attack.' },
  'missed-capture': { tip: 'Look at every capture and check before any quiet move.', drill: 'Scan all captures, then choose.' },
  'missed-mate': { tip: 'When the enemy king is exposed, try every check first.', drill: 'There is something forcing here. Find it.' },
  'allowed-mate': { tip: 'Before moving, ask what your opponent can do to your king.', drill: 'Keep your king safe.' },
  'material-loss': { tip: 'Calculate captures and checks two moves further than feels necessary.', drill: 'Calculate the forcing lines to the end.' },
  'missed-tactic': { tip: 'Before a quiet move, follow every check and capture for two moves.', drill: 'There is a tactic here. Look for forcing moves.' },
  'king-attack': { tip: 'Count the enemy pieces pointing at your king before you move.', drill: 'Your king needs care. Find the safe move.' },
  promotion: { tip: 'Block enemy passed pawns early and push your own.', drill: 'Think about the passed pawns.' },
  positional: { tip: 'When nothing is hanging, improve your least active piece.', drill: 'No tactics here. Find the most useful move.' },
  'threw-advantage': { tip: 'When winning: trade pieces, protect your king, no rushing.', drill: 'You are on top. Find the move that keeps it that way.' },
  unclassified: { tip: 'Compare at least two candidate moves before you play one.', drill: 'Name two candidate moves, then pick.' },
};

export const areaLabel = (type) => MISTAKE_TYPE_LABELS[type] ?? type;

const sum = (xs, f) => xs.reduce((s, x) => s + f(x), 0);

// games with no moves of yours have no accuracy and are left out of the average
const average = (games) => {
  const rated = games.filter((g) => Number.isFinite(g.accuracy));
  return rated.length ? sum(rated, (g) => g.accuracy) / rated.length : null;
};

function groupBy(items, key) {
  const map = new Map();
  for (const it of items) {
    const k = key(it);
    if (!map.has(k)) map.set(k, []);
    map.get(k).push(it);
  }
  return map;
}

/** Everything the Mistakes and Coach pages show. */
export function profile(store) {
  const games = Object.values(store.games).sort((a, b) => a.date.localeCompare(b.date));
  const items = Object.values(store.items);
  const totalLoss = sum(items, (i) => i.loss) || 1;

  const summarize = (key, list) => {
    const tries = sum(list, (i) => i.tries);
    return {
      key,
      count: list.length,
      blunders: list.filter((i) => i.cat === 'blunder').length,
      share: sum(list, (i) => i.loss) / totalLoss,
      solveRate: tries ? sum(list, (i) => i.solved) / tries : null,
      mastered: list.filter((i) => (i.box ?? 0) >= 3).length,
    };
  };
  const vague = (a) => ({ unclassified: 2, positional: 1 }[a.key] ?? 0); // the hardest to coach go last
  const areas = [...groupBy(items, (i) => i.type)].map(([k, l]) => summarize(k, l)).sort((a, b) => vague(a) - vague(b) || b.share - a.share);
  const phases = [...groupBy(items, (i) => i.phase)].map(([k, l]) => summarize(k, l)).sort((a, b) => b.share - a.share);

  const openings = [...groupBy(games, (g) => `${g.opening}|${g.color}`)]
    .filter(([, l]) => l.length >= 3)
    .map(([k, l]) => {
      const scored = l.filter((g) => g.score != null);
      return {
        name: k.split('|')[0],
        color: k.split('|')[1],
        games: l.length,
        points: scored.length ? sum(scored, (g) => g.score) / scored.length : null,
        errors: sum(l, (g) => g.mistakes + g.blunders) / l.length,
      };
    })
    .sort((a, b) => (a.points ?? 1) - (b.points ?? 1));

  const months = [...groupBy(games.filter((g) => /^\d{4}-\d{2}/.test(g.date)), (g) => g.date.slice(0, 7))]
    .map(([month, l]) => ({
      month, games: l.length,
      errors: sum(l, (g) => g.mistakes + g.blunders) / l.length,
      accuracy: average(l),
    }))
    .sort((a, b) => a.month.localeCompare(b.month));

  const decided = games.filter((g) => g.score != null);
  return {
    games: games.length,
    items: items.length,
    blunders: items.filter((i) => i.cat === 'blunder').length,
    accuracy: average(games),
    errorsPerGame: games.length ? items.length / games.length : null,
    winRate: decided.length ? sum(decided, (g) => g.score) / decided.length : null,
    lowTimeShare: items.length ? items.filter((i) => i.lowTime).length / items.length : 0,
    hasClocks: games.some((g) => g.clocks),
    areas,
    phases,
    openings,
    months,
  };
}

/** Today's positions: reviews that are due first, then new ones from the weakest areas. */
export function pickSession(store, { size = SESSION_SIZE, today = dayString(), area = null } = {}) {
  const items = Object.values(store.items).filter((i) => !area || i.type === area);
  const newestFirst = (a, b) => b.date.localeCompare(a.date) || b.loss - a.loss;
  const due = items.filter((i) => i.box != null && i.due <= today).sort((a, b) => a.box - b.box || newestFirst(a, b));
  const picked = due.slice(0, area ? size : Math.ceil(size * 0.6));

  // one queue of new positions per weak area, taken in turns (the weakest area gets two turns)
  const order = profile(store).areas.map((a) => a.key).filter((k) => !area || k === area);
  const queues = order.map((k) => items.filter((i) => i.type === k && i.box == null).sort(newestFirst));
  const turns = queues.length > 1 ? [queues[0], ...queues.slice(0, 3)] : queues;
  let added = true;
  while (picked.length < size && added) {
    added = false;
    for (const q of turns) {
      if (picked.length >= size) break;
      const next = q.shift();
      if (next) {
        picked.push(next);
        added = true;
      }
    }
  }
  const rest = [...queues.flat(), ...due].filter((i) => !picked.includes(i));
  while (picked.length < size && rest.length) picked.push(rest.shift());
  return picked.map((i) => i.id);
}

const pc = (x) => `${Math.round(x * 100)}%`;

export const COACH_TOPICS = {
  focus: 'What should I work on?',
  losing: 'Why am I losing games?',
  progress: 'Am I improving?',
  openings: 'How are my openings?',
  checklist: 'Give me a pre-game checklist',
};

/** The coach's answer to one of COACH_TOPICS (or the greeting), as a list of sentences. */
export function coachReply(topic, store, today = dayString()) {
  const p = profile(store);
  if (!p.games) return ['I have not seen your games yet. Scan them on the My Mistakes page and I will build your plan.'];
  const top = p.areas.find((a) => a.key !== 'unclassified') ?? p.areas[0]; // "other" is nothing you can work on

  if (topic === 'focus') {
    if (top?.key === 'unclassified') {
      return ['I do not see a clear habit in your mistakes yet, because I only know a few of them. Scan more games on the My Mistakes page.', `Until then: ${AREA_INFO.unclassified?.tip ?? 'before every move, check what your opponent threatens.'}`];
    }
    if (!top) return ['I found no real mistakes in the scanned games. Scan more games so I have something to coach.'];
    return [
      ...(top.key === 'unclassified' ? p.areas : p.areas.filter((a) => a.key !== 'unclassified')).slice(0, 3).map((a, i) =>
        `${i + 1}. ${areaLabel(a.key)}: ${a.count} position${a.count === 1 ? '' : 's'}, ${pc(a.share)} of the winning chances you gave away. ${AREA_INFO[a.key]?.tip ?? ''}`),
      p.phases[0] ? `By game stage, your ${p.phases[0].key} costs you the most (${pc(p.phases[0].share)}).` : '',
    ].filter(Boolean);
  }
  if (topic === 'losing') {
    const out = [`You make about ${p.errorsPerGame.toFixed(1)} mistakes or blunders per game (${p.blunders} blunders in ${p.games} games).`];
    if (top && top.key !== 'unclassified') out.push(`The most expensive habit: "${areaLabel(top.key).toLowerCase()}".`);
    if (p.hasClocks && p.lowTimeShare >= 0.2) out.push(`${pc(p.lowTimeShare)} of your mistakes happen when you are very low on time. Play your early moves faster.`);
    const thrown = p.areas.find((a) => a.key === 'threw-advantage');
    if (thrown) out.push(`${thrown.count} times you were clearly winning and let it slip.`);
    return out;
  }
  if (topic === 'progress') {
    const out = [];
    if (p.months.length >= 2) {
      const [a, b] = p.months.slice(-2);
      const better = b.errors < a.errors;
      out.push(`${b.month}: ${b.errors.toFixed(1)} mistakes per game and ${b.accuracy.toFixed(0)}% accuracy. ${a.month}: ${a.errors.toFixed(1)} and ${a.accuracy.toFixed(0)}%. ${better ? 'That is an improvement.' : 'No improvement yet, so keep training.'}`);
      if (Math.min(a.games, b.games) < 10) out.push('One of those months has fewer than 10 games, so treat the comparison with caution.');
    } else out.push('I need games from at least two different months to show a trend.');
    const days = Object.values(store.days);
    const done = sum(days, (d) => d.done);
    out.push(done
      ? `In training you have solved ${sum(days, (d) => d.right)} of ${done} positions, over ${days.length} day${days.length === 1 ? '' : 's'}.`
      : 'You have not done a training session yet.');
    return out;
  }
  if (topic === 'openings') {
    if (!p.openings.length) return ['I need at least 3 games in the same opening before I judge it. Scan more games.'];
    const line = (o) => `${prettyOpening(o.name)} as ${o.color === 'w' ? 'White' : 'Black'}: ${o.points == null ? '?' : pc(o.points)} score in ${o.games} games, ${o.errors.toFixed(1)} mistakes per game.`;
    const out = ['Weakest first:', ...p.openings.slice(0, 3).map(line)];
    if (p.openings.length > 3) out.push(`Your best: ${line(p.openings[p.openings.length - 1])}`);
    return out;
  }
  if (topic === 'checklist') {
    return ['Before every move in your next game:', ...p.areas.slice(0, 3).map((a) => `• ${AREA_INFO[a.key]?.tip}`), '• What does my opponent\'s last move threaten?'];
  }
  // greeting
  const s = streak(store, today);
  const due = Object.values(store.items).filter((i) => i.box != null && i.due <= today).length;
  const out = [s ? `Welcome back. You are on a ${s}-day training streak.` : `Hi ${store.user}. I have studied ${p.games} of your games.`];
  if (top) out.push(top.key === 'unclassified' ? 'I do not see a clear habit in your mistakes yet. Scan more games and I can tell you more.' : `Right now your biggest weakness is: ${areaLabel(top.key).toLowerCase()}.`);
  out.push(store.days[today]
    ? `Today you have solved ${store.days[today].right} of ${store.days[today].done}. Another round will not hurt.`
    : due ? `${due} position${due === 1 ? ' is' : 's are'} due for review today.` : 'Your session for today is ready.');
  return out;
}
