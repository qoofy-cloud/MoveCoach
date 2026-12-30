// The coach chatbot. It runs entirely in the browser: it recognises what is being asked from keywords
// and answers from the player's own scanned games plus a small set of built-in chess lessons.
// No AI service, and nothing typed here leaves the device.

import { profile, coachReply, pickSession, areaLabel, AREA_INFO, SESSION_SIZE } from './training.js';

const AREA_WORDS = [
  ['hanging-piece', /hang(ing|ed|s)?\b|undefended|unprotected|free piece|(give|giv|drop|los)\w* (away )?(my |a )?pieces?/],
  ['fork-or-check', /fork|double attack|walk\w* into|\bchecks\b/],
  ['missed-capture', /captur|miss\w* (a )?(free )?(piece|take)/],
  ['allowed-mate', /(get|got|getting|being) (check)?mated|king safety|protect\w* (my )?king|allow\w* (a )?(check)?mate/],
  ['missed-mate', /miss\w* (a )?(check)?mate|find\w* (a )?(check)?mate|checkmat/],
  ['missed-tactic', /tactic|combination/],
  ['king-attack', /attack\w* (on )?(my |the )?king|king (attack|in danger)/],
  ['promotion', /promot|passed pawn/],
  ['material-loss', /material/],
  ['positional', /positional|strateg|quiet move/],
  ['threw-advantage', /winning position|throw|threw|convert|when (i am|i'm|im) (winning|ahead)|blow (a|the) lead/],
];
const PHASE_WORDS = [['opening', /opening(?!s)/], ['middlegame', /middle ?game/], ['endgame', /end ?game|ending/]];

const PHASE_TIPS = {
  opening: 'In the opening: take the centre, develop knights and bishops, castle early, and do not move the same piece twice without a reason.',
  middlegame: 'In the middlegame: check every capture and threat, improve your worst piece, and do not attack before your king is safe.',
  endgame: 'In the endgame: bring your king forward, push passed pawns, and put rooks behind them.',
};

const LESSONS = [
  [/\bfork\b/, 'A fork is one piece attacking two or more at once. Knights are the classic forkers, so watch the squares they can jump to.'],
  [/\bpin(ned)?\b/, 'A pin is when a piece cannot (or should not) move because something more valuable stands behind it. Attack pinned pieces again.'],
  [/\bskewer/, 'A skewer is the reverse of a pin: the more valuable piece is in front and must move, exposing the one behind.'],
  [/discover/, 'A discovered attack happens when you move one piece and uncover an attack from another. It creates two threats at once.'],
  [/castl/, 'Castling moves the king two squares towards a rook. It is not allowed if either piece has moved, if you are in check, or if the king would cross an attacked square.'],
  [/en passant/, 'En passant: when an enemy pawn advances two squares past your pawn, you may capture it as if it moved one, but only immediately.'],
  [/blunder check/, 'A blunder check is a last look before you move: what can my opponent capture, check or threaten after this?'],
  [/piece values?|worth/, 'Usual values: pawn 1, knight 3, bishop 3, rook 5, queen 9. The king cannot be traded.'],
];

const reply = (lines, extra = {}) => ({ lines: lines.filter(Boolean), actions: [], suggest: [], ...extra });
const moveName = (i) => `${Number(i.fen?.split(' ')[5]) || Math.ceil(i.ply / 2)}${i.color === 'w' ? '.' : '...'} ${i.san}`;

function drillAction(store, area) {
  const ids = pickSession(store, { area });
  return ids.length ? [{ label: area ? `Drill: ${areaLabel(area).toLowerCase()}` : 'Start training', ids }] : [];
}

function areaAnswer(store, key) {
  const a = profile(store).areas.find((x) => x.key === key);
  const info = AREA_INFO[key];
  if (!a) return reply([`Good news: I found no "${areaLabel(key).toLowerCase()}" mistakes in your scanned games.`, `To keep it that way: ${info.tip}`], { topic: key });
  const example = Object.values(store.items).filter((i) => i.type === key).sort((x, y) => y.loss - x.loss)[0];
  return reply([
    `${areaLabel(key)}: I found ${a.count} position${a.count === 1 ? '' : 's'} like this, ${Math.round(a.share * 100)}% of the winning chances you gave away.`,
    info.tip,
    `Your costliest one was ${moveName(example)} against ${example.opponent}; ${example.bestSan} was better.`,
    a.solveRate == null ? 'Want to practice them?' : `Your solve rate on these is ${Math.round(a.solveRate * 100)}%.`,
  ], { topic: key, actions: drillAction(store, key), suggest: ['How am I improving?'] });
}

/** The costliest habit that has a name; "other" is nothing you can work on. */
const topArea = (p) => (p.areas.find((a) => a.key !== 'unclassified') ?? p.areas[0])?.key;

/**
 * Answer one message. `context.topic` is the weakness last talked about, so follow-ups such as
 * "how do I fix that?" or "practice it" work.
 * Returns { lines, actions: [{label, ids}], suggest: [text], topic?, start?: ids }.
 */
export function chatReply(text, store, context = {}) {
  const t = String(text).toLowerCase().replace(/[’]/g, "'").trim();
  if (!t) return reply(['Type a question, for example "Why do I keep losing?"']);
  const p = profile(store);
  const area = AREA_WORDS.find(([, re]) => re.test(t))?.[0];
  const phase = PHASE_WORDS.find(([, re]) => re.test(t))?.[0];
  // "how do I start openings?" is a question, not a request to begin a drill
  const asking = /^(how|why|what|when|which|am i|is|are|do i|did i)\b/.test(t);
  const wantsDrill = !asking && /\b(practi[sc]e|drill|train\w*|quiz|puzzles?|exercise|test me|start|let'?s go|session)\b/.test(t);

  if (/^(hi|hey|hello|yo|good (morning|evening|afternoon))\b/.test(t)) {
    return reply(p.games ? ['Hi! Good to have you here.', 'What shall we do: play a game, train, or talk about your mistakes?'] : ['Hi! I am your chess coach.', ...coachReply('hello', store)], { suggest: ['What should I work on?', 'Start training'] });
  }
  if (/\b(thanks|thank you|thx|cheers)\b/.test(t)) return reply(['You are welcome. Little and often beats one long session.']);
  if (/\b(bye|see you|good ?night)\b/.test(t)) return reply(['See you next session. Run your blunder check.']);
  if (/what can you (do|answer)|\bhelp\b$|who are you|are you (an? )?(ai|bot|human|real)/.test(t)) {
    return reply([
      'I am a built-in coach bot, not a general AI. I answer from your scanned games and a few chess lessons.',
      'Try: "why do I lose?", "how do I stop hanging pieces?", "show my worst blunder", "drill my endgames" or "what is a pin?".',
    ], { suggest: ['What should I work on?', 'Am I improving?'] });
  }
  // definitions work even before any games are scanned
  if (/\b(what('?s| is| are)|explain|how does|rules? of)\b/.test(t) && !/\bmy\b/.test(t)) {
    const lesson = LESSONS.find(([re]) => re.test(t));
    if (lesson) return reply([lesson[1]], { topic: area ?? context.topic });
  }
  if (!p.games) {
    return reply(['I have not seen your games yet. Scan them on the My Mistakes page, then ask me again.', 'Meanwhile I can explain things like forks, pins or castling.']);
  }

  const target = area ?? (/\b(it|that|this|those|them)\b/.test(t) ? context.topic : null);
  if (/worst|biggest (blunder|mistake)|last (blunder|mistake)|recent (blunder|mistake)/.test(t)) {
    const items = Object.values(store.items).filter((i) => !target || i.type === target);
    if (!items.length) return reply(['I found no mistakes to show you there.']);
    const recent = /last|recent/.test(t);
    const i = [...items].sort((a, b) => (recent ? b.date.localeCompare(a.date) || b.ply - a.ply : b.loss - a.loss))[0];
    return reply([
      `Your ${recent ? 'most recent' : 'worst'} one: ${moveName(i)} against ${i.opponent}${i.date ? ` (${i.date})` : ''}.`,
      i.why || 'I could not pin down a simple reason for it.',
      'Can you find the better move?',
    ], { topic: i.type, actions: [{ label: 'Try this position', ids: [i.id] }] });
  }
  if (wantsDrill) {
    if (phase) {
      const ids = Object.values(store.items).filter((i) => i.phase === phase).sort((a, b) => b.loss - a.loss).slice(0, SESSION_SIZE).map((i) => i.id);
      return ids.length
        ? reply([`Starting ${ids.length} of your ${phase} positions.`], { start: ids })
        : reply([`You have no ${phase} mistakes on file.`]);
    }
    const ids = pickSession(store, { area: target });
    return ids.length
      ? reply([`Starting ${ids.length} position${ids.length === 1 ? '' : 's'}${target ? ` on "${areaLabel(target).toLowerCase()}"` : ''}.`], { start: ids, topic: target ?? context.topic })
      : reply(['I have no positions for that yet. Scan more games, or ask for a different area.']);
  }
  if (area) return areaAnswer(store, area);
  if (/how (do|can|should) i (fix|stop|avoid|improve) (it|that|this|those|them)\b|tell me more|^why\??$|^more\??$/.test(t) && context.topic) {
    return areaAnswer(store, context.topic);
  }
  if (/(am i|have i|is my).*(improv|better|worse)|progress|getting (better|worse)|trend|streak|improving/.test(t)) return reply(coachReply('progress', store));
  if (/opening|as (white|black)/.test(t)) return reply([...coachReply('openings', store), phase ? PHASE_TIPS[phase] : '']);
  if (phase) {
    const f = p.phases.find((x) => x.key === phase);
    return reply([
      f ? `${f.count} of your mistakes came in the ${phase}, costing ${Math.round(f.share * 100)}% of the winning chances you gave away.` : `I found no ${phase} mistakes.`,
      PHASE_TIPS[phase],
    ], { actions: f ? [{ label: `Practice my ${phase} positions`, ids: Object.values(store.items).filter((i) => i.phase === phase).slice(0, SESSION_SIZE).map((i) => i.id) }] : [] });
  }
  if (/\btime\b|clock|\bflag(ged|ging)?\b|too slow|rush/.test(t)) {
    return reply(p.hasClocks
      ? [`${Math.round(p.lowTimeShare * 100)}% of your mistakes happen when you are very low on time.`,
        p.lowTimeShare >= 0.2 ? 'That is a lot. Play the opening faster and save time for sharp positions.' : 'The clock is not your main problem.']
      : ['Your scanned games have no clock data, so I cannot judge your time use.']);
  }
  if (/how (many|often)|accuracy|win ?rate|stats|record|how good/.test(t)) {
    return reply([
      `Across ${p.games} scanned games: ${p.blunders} blunders and ${p.items - p.blunders} mistakes, ${p.errorsPerGame.toFixed(1)} per game.`,
      p.accuracy == null ? '' : `Quick-scan accuracy: ${p.accuracy.toFixed(0)}%.`,
      p.winRate == null ? '' : `You score ${Math.round(p.winRate * 100)}% (a draw counts half).`,
    ]);
  }
  if (/checklist|before (i|each|every) (move|game)|pre-?game/.test(t)) return reply(coachReply('checklist', store));
  if (/\blos(e|es|ing|t)\b|\bwhy\b|bad at|struggl/.test(t)) {
    return reply(coachReply('losing', store), { topic: topArea(p), actions: drillAction(store, topArea(p)), suggest: ['How do I fix that?'] });
  }
  if (/work on|focus|weak|improve|get better|advice|tips?\b|plan/.test(t)) {
    return reply(coachReply('focus', store), { topic: topArea(p), actions: drillAction(store, null), suggest: ['How do I fix that?'] });
  }
  const lesson = LESSONS.find(([re]) => re.test(t));
  if (lesson) return reply([lesson[1]]);
  return reply(
    ['I did not understand that. I can talk about your mistakes, openings, progress and time use, explain basic tactics, or start a drill.'],
    { suggest: ['What should I work on?', 'Show my worst blunder', 'Start training'] },
  );
}
