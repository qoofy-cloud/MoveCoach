// The coach you play against: what it says, when it says it, and how it sums up a game.
// Pure logic (no page code, no engine). Every sentence comes from engine numbers or the board; no AI service.

import { Chess } from '../vendor/chess.js/chess.js';
import { CONFIG } from './config.js';
import { classifyLoss, moveAccuracy, sideAccuracy } from './classify.js';
import { PIECE_NAMES, detectPhase, material, threatFrom } from './explain.js';
import { exchangeGain, loadWithTurn } from './special.js';
import { isBookPosition } from './book.js';
import { AREA_INFO, areaLabel } from './training.js';
import { DEFAULT_VOICE, VOICES } from './voices.js';

export const COACH_KEY = 'movecoach:coach:v1';
const KEEP_GAMES = 50;

/** `skill` is Stockfish's "Skill Level"; `slip` is how often the coach plays a random legal move instead. */
export const LEVELS = [
  { name: 'First steps', skill: 0, depth: 2, movetimeMs: 100, slip: 0.3 },
  { name: 'Beginner', skill: 0, depth: 3, movetimeMs: 150, slip: 0.15 },
  { name: 'Casual', skill: 2, depth: 5, movetimeMs: 200, slip: 0.06 },
  { name: 'Improving', skill: 5, depth: 7, movetimeMs: 250, slip: 0 },
  { name: 'Club player', skill: 8, depth: 9, movetimeMs: 300, slip: 0 },
  { name: 'Strong club', skill: 12, depth: 11, movetimeMs: 400, slip: 0 },
  { name: 'Expert', skill: 16, depth: 13, movetimeMs: 500, slip: 0 },
  { name: 'Full strength', skill: 20, depth: 16, movetimeMs: 900, slip: 0 },
];

export const emptyCoach = () => ({ v: 1, level: 3, color: 'w', help: 'all', voice: true, speaker: DEFAULT_VOICE, voices: 2, games: [], current: null });

export function loadCoach(storage = globalThis.localStorage) {
  const base = emptyCoach();
  try {
    const s = JSON.parse(storage.getItem(COACH_KEY));
    if (s?.v !== 1 || !Array.isArray(s.games)) return base;
    const out = { ...base, ...s };
    if (!s.speaker) out.help = base.help; // saved before the coach had a voice, when he said little by default
    // Kristin was the voice you got without choosing, before the natural voices existed
    if (!VOICES[out.speaker] || (s.voices !== 2 && out.speaker === 'kristin')) out.speaker = DEFAULT_VOICE;
    out.voices = 2;
    if (!LEVELS[out.level - 1]) out.level = base.level;
    if (!['w', 'b', 'r'].includes(out.color)) out.color = 'w';
    if (!['all', 'mistakes', 'after'].includes(out.help)) out.help = base.help;
    if (!Array.isArray(out.current?.moves) || !Array.isArray(out.current?.records) || !LEVELS[out.current.level - 1]) out.current = null;
    return out;
  } catch {
    return base;
  }
}

export function saveCoach(state, storage = globalThis.localStorage) {
  try {
    storage.setItem(COACH_KEY, JSON.stringify({ ...state, games: state.games.slice(-KEEP_GAMES) }));
    return true;
  } catch {
    return false;
  }
}

/** A known opening move, so the coach varies its openings. Null outside the book. */
export function bookMove(fen, random = Math.random) {
  const options = new Chess(fen).moves({ verbose: true }).filter((m) => isBookPosition(m.after));
  return options.length ? options[Math.floor(random() * options.length)].lan : null;
}

/** On low levels the coach sometimes plays any legal move. Null means: ask the engine. */
export function slipMove(fen, level, random = Math.random) {
  const chess = new Chess(fen);
  if (chess.isCheck() || random() >= LEVELS[level - 1].slip) return null;
  const moves = chess.moves({ verbose: true });
  return moves[Math.floor(random() * moves.length)].lan;
}

const NUDGE = {
  'hanging-piece': ['After that, one of your pieces can be taken. Can you see which one?', 'Look around the board. One of your pieces has lost its protection.', 'Something of yours is free to take now. Do you see it?'],
  'fork-or-check': ['I would have a move that attacks two things at once.', 'Watch out for a double attack. Which of my pieces could hit two targets?'],
  'material-loss': ['Count the captures again. They do not work out for you.', 'If we trade everything there, you end up behind. Count it once more.'],
  'allowed-mate': ['Look at your king. That gives me a forced checkmate.', 'Your king is in real trouble after that. Check every check I have.'],
  'missed-mate': ['You had a forced checkmate there. Look at every check.', 'Stop for a moment. There is a way to finish the game here.'],
  'missed-capture': ['There was something to win. Look at your captures.', 'I left something for you to take. Did you see it?'],
  'missed-tactic': ['There was a short combination here. Look at your checks and captures.', 'There is a trick in this position. Start with your most forcing moves.'],
  promotion: ['Think about the pawns that are close to promoting.'],
  'king-attack': ['Think about your king. My pieces are getting close to it.', 'Who is guarding your king? I have more attackers there than you have defenders.'],
  'threw-advantage': ['You were clearly winning, and that lets me back into the game.', 'You had a big advantage, and that gives most of it away.'],
  positional: ['There was a more useful move than that.', 'That does not help your position much. What is your worst piece doing?'],
};
const OPENERS = ['Wait, are you sure about $?', 'Hold on. Take another look at $.', 'Hmm, $. Let us think about that one again.'];
const PRAISE = ['$, well spotted.', 'Nice, $ is exactly right.', 'Good eye. $ was the move.'];

const used = new Map();
/** The next way to say something, so the coach does not repeat itself. */
function vary(key, options) {
  const n = used.get(key) ?? 0;
  used.set(key, n + 1);
  return options[n % options.length];
}

/** Rate one of your moves. Returns { cat, stop }. */
export function judgeMove(loss, isBest, inBook) {
  if (inBook && loss <= CONFIG.classification.inaccuracy) return { cat: 'book', stop: false };
  return { cat: isBest ? 'best' : classifyLoss(loss), stop: !isBest && loss > CONFIG.classification.inaccuracy };
}

/**
 * What the coach says about your move, or null to stay quiet.
 * r: the move record; history: the earlier records; store: the scanned games (may be empty).
 */
export function moveComment(r, history, { store = null, help = 'mistakes' } = {}) {
  if (help === 'after') return null;
  if (r.stop) {
    const lines = [vary('open', OPENERS).replace('$', r.san), NUDGE[r.type] ? vary(r.type, NUDGE[r.type]) : 'That makes your position clearly worse.'];
    const known = store ? Object.values(store.items).filter((i) => i.type === r.type).length : 0;
    const before = history.filter((h) => h.stop && h.type === r.type).length;
    if (r.type !== 'unclassified' && r.type !== 'positional') {
      if (before) lines.push('That is the same kind of slip as earlier in this game.');
      else if (known >= 3) lines.push(`I have seen this in your own games ${known} times, so it is worth slowing down here.`);
    }
    return lines;
  }
  if (help !== 'all') return null;
  if (r.cat === 'inaccuracy') return [`${r.san} is playable, but ${r.bestSan} was better.`];
  if (r.san.startsWith('O-O')) return ['Good, your king is safe now.'];
  const last = history[history.length - 1];
  if (last?.cat === 'book' && r.cat !== 'book') return ['We are leaving the known opening moves now. Finish developing and get your king safe.'];
  if (r.isBest && r.cat !== 'book' && r.gain >= 2) return [vary('praise', PRAISE).replace('$', r.san)];
  let streak = 1;
  for (let i = history.length - 1; i >= 0 && ['best', 'excellent', 'good'].includes(history[i].cat); i--) streak++;
  if (r.cat !== 'book' && streak % 5 === 0) return [`${streak} good moves in a row. Keep going like this.`];
  return null;
}

/** Your most valuable piece the coach could win right now, or null. */
export function pieceInDanger(fen, yours) {
  const theirs = loadWithTurn(fen, yours === 'w' ? 'b' : 'w');
  if (!theirs) return null;
  return theirs.board().flat()
    .filter((p) => p && p.color === yours && p.type !== 'k' && p.type !== 'p' && exchangeGain(theirs, p.square) > 0)
    .sort((a, b) => CONFIG.pieceValues[b.type] - CONFIG.pieceValues[a.type])[0] ?? null;
}

/** What the coach says about its own move, or null. `swing`: win chance you gained from it, if known. */
export function ownMoveComment(fen, move, { help = 'mistakes', swing = 0 } = {}) {
  if (help === 'after') return null;
  if (swing > 15) return [`I am not happy with ${move.san}. Can you punish it?`];
  if (help !== 'all') return null;
  const hit = threatFrom(new Chess(fen), move.to, CONFIG);
  if (hit) return [`I played ${move.san}, attacking your ${PIECE_NAMES[hit.type]} on ${hit.square}. What will you do about it?`];
  const loose = pieceInDanger(fen, move.color === 'w' ? 'b' : 'w');
  if (loose) return [`I played ${move.san}. Take a look at your ${PIECE_NAMES[loose.type]} on ${loose.square}. Is it safe?`];
  return null;
}

const PHASE_WORDS = {
  middlegame: 'We are in the middlegame. Check every capture and threat, and improve your least active piece.',
  endgame: 'This is an endgame now. Bring your king forward and push your passed pawns.',
};
export const phaseComment = (before, after) => {
  const a = detectPhase(before);
  const b = detectPhase(after);
  return a !== b && PHASE_WORDS[b] ? [PHASE_WORDS[b]] : null;
};

/** What a message typed during a game asks for, or null to hand it to the general chat. */
export function gameIntent(text) {
  const t = String(text).toLowerCase().replace(/[’]/g, "'").trim();
  if (/take (it |that )?back|undo/.test(t)) return 'takeback';
  if (/\bresign|give up|i quit/.test(t)) return 'resign';
  if (/\b(new|another) game|play again|rematch/.test(t)) return 'new';
  if (/best move|show me|tell me the move|the answer/.test(t)) return 'best';
  if (/threat|danger|your (idea|plan)|what are you (doing|up to|planning)|is .*safe/.test(t)) return 'threat';
  if (/winning|losing|how am i|how('s| is) (it|my (position|game))|who('s| is) (better|ahead)|score|eval/.test(t) && !/why/.test(t)) return 'score';
  if (/^why|why (was|is|not)|what('s| is| was) wrong|explain (that|it|my)|my last move|how was (that|my)|feedback/.test(t)) return 'why';
  if (/\b(plan|strategy|aim for|idea here|long term)\b/.test(t)) return 'plan';
  if (/say (that|it) again|repeat|pardon|didn'?t (hear|catch)/.test(t)) return 'repeat';
  if (/\bhint|\bhelp\b|stuck|no idea|what (now|next)|what (should|do|can|would) (i|you) (do|play|move)/.test(t)) return 'hint';
  return null;
}

/** The nudge for "hint": points at the idea without giving the move away. */
export function hintText(fen, bestUci) {
  const m = new Chess(fen).moves({ verbose: true }).find((x) => x.lan === bestUci);
  if (!m) return 'Look at your checks, then your captures, then my threats.';
  const piece = `your ${PIECE_NAMES[m.piece]} on ${m.from}`;
  if (m.san.startsWith('O-O')) return 'Your king would like to be safer.';
  if (m.san.includes('#')) return 'You can finish the game right now. Look at every check.';
  if (m.captured) return `There is a good capture. Look at ${piece}.`;
  if (m.san.includes('+')) return `There is a useful check. Look at ${piece}.`;
  const loose = pieceInDanger(fen, m.color);
  if (loose) return `Your ${PIECE_NAMES[loose.type]} on ${loose.square} is in danger. Think about ${m.from === loose.square ? 'where it can go' : piece}.`;
  return `Think about ${piece}. It has a better square.`;
}

/** "How am I doing?" from your win chance and the material on the board. */
export function scoreText(fen, yours, wc) {
  const c = new Chess(fen);
  const diff = material(c, yours) - material(c, yours === 'w' ? 'b' : 'w');
  const head = wc >= 90 ? 'You are winning.' : wc >= 65 ? 'You are better.' : wc >= 55 ? 'You are slightly better.'
    : wc > 45 ? 'It is about equal.' : wc > 35 ? 'You are slightly worse.' : wc > 10 ? 'You are worse, but keep fighting.' : 'You are losing, so look for tricks.';
  const mat = diff === 0 ? 'Material is level.' : `You are ${Math.abs(diff)} point${Math.abs(diff) === 1 ? '' : 's'} of material ${diff > 0 ? 'up' : 'down'}.`;
  return `${head} ${mat} Your winning chances are about ${Math.round(wc)}%.`;
}

/** Greeting before a game, from your last games with the coach and your scanned games. */
export function greeting(coach, store) {
  const lines = [];
  const last = coach.games[coach.games.length - 1];
  if (last) {
    lines.push(last.result === 'win' ? 'Welcome back. You beat me last time, so I am ready for you.' : last.result === 'draw' ? 'Welcome back. We drew last time.' : 'Welcome back. Let us see what you learned from last time.');
    if (last.focus) lines.push(`Last time the thing to work on was "${areaLabel(last.focus).toLowerCase()}". ${AREA_INFO[last.focus]?.tip ?? ''}`.trim());
  } else {
    lines.push('Hi, I am your coach. We play a normal game, and I speak up when it helps.');
    const counts = new Map();
    for (const i of Object.values(store?.items ?? {})) if (i.type !== 'unclassified') counts.set(i.type, (counts.get(i.type) ?? 0) + 1);
    const top = [...counts].sort((a, b) => b[1] - a[1])[0];
    if (top && top[1] >= 3) lines.push(`In your scanned games I often saw "${areaLabel(top[0]).toLowerCase()}". ${AREA_INFO[top[0]]?.tip ?? ''}`.trim());
  }
  return lines;
}

/** Sum up a finished game. records include moves you took back (`takenBack`). result: win | loss | draw. */
export function reviewGame(records, { result, level, resigned = false }) {
  const kept = records.filter((r) => !r.takenBack);
  const accuracy = sideAccuracy(kept.map((r) => ({ accuracy: r.cat === 'book' ? 100 : moveAccuracy(r.loss) })));
  const slips = records.filter((r) => r.stop).sort((a, b) => b.loss - a.loss);
  const counts = new Map();
  for (const r of slips) if (r.type !== 'unclassified') counts.set(r.type, (counts.get(r.type) ?? 0) + r.loss);
  const focus = [...counts].sort((a, b) => b[1] - a[1])[0]?.[0] ?? null;
  const takebacks = records.length - kept.length;

  const lines = [];
  lines.push(result === 'win' ? 'You won. Well played!' : result === 'draw' ? 'A draw. Thanks for the game.' : resigned ? 'You resigned. Thanks for the game.' : 'I won this one, but let us see what you can take from it.');
  if (kept.length < 5) lines.push('That was too short for me to say much about your play.');
  else {
    const strong = kept.filter((r) => ['best', 'excellent', 'book'].includes(r.cat)).length;
    lines.push(`Your accuracy was ${accuracy.toFixed(0)}%, and ${strong} of your ${kept.length} moves were as good as they could be, or very close.`);
  }
  if (!slips.length) lines.push(kept.length < 5 ? '' : 'You made no serious mistakes. That is what I like to see.');
  else {
    lines.push(`I stopped at ${slips.length} serious mistake${slips.length === 1 ? '' : 's'}${takebacks ? `, and you took back ${takebacks} move${takebacks === 1 ? '' : 's'}` : ''}.`);
    if (focus) lines.push(`Work on this: ${areaLabel(focus).toLowerCase()}. ${AREA_INFO[focus]?.tip ?? ''}`.trim());
  }
  let next = level;
  if (kept.length >= 5) {
    if (result === 'win' && takebacks <= 1 && level < LEVELS.length) next = level + 1;
    else if (result === 'loss' && level > 1) next = level - 1;
  }
  if (next !== level) lines.push(`Next time I will play at level ${next}, ${next > level ? 'a bit stronger' : 'a bit easier'}.`);
  return { lines: lines.filter(Boolean), accuracy: kept.length ? accuracy : null, slips, focus, nextLevel: next, takebacks };
}

/** Mistakes of a coach game in the shape the practice screens use. */
export const practiceItems = (slips, color) => slips.filter((r) => r.best && r.best !== r.uci).map((r, i) => ({
  id: `coach:${i}`, fen: r.fen, uci: r.uci, san: r.san, best: r.best, bestSan: r.bestSan, wc: r.wcBefore, color, cat: r.cat, type: r.type, opponent: 'the coach',
}));

/** The game as PGN, for the full analysis. */
export function coachPgn(sans, { color, level, name, result, date }) {
  const you = name || 'You';
  const bot = `Coach (level ${level})`;
  const code = result === 'draw' ? '1/2-1/2' : (result === 'win') === (color === 'w') ? '1-0' : '0-1';
  const moves = sans.map((san, i) => (i % 2 ? san : `${i / 2 + 1}. ${san}`)).join(' ');
  const tag = (k, v) => `[${k} "${String(v).replace(/["\\]/g, "'")}"]`;
  return [tag('Event', 'Game against the coach'), tag('Date', date.replaceAll('-', '.')), tag('White', color === 'w' ? you : bot),
    tag('Black', color === 'w' ? bot : you), tag('Result', code), '', `${moves} ${code}`].join('\n');
}
