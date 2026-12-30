// Short, readable facts about a game for the game list.

import { openingName } from './scan.js';
import { GAME_TYPES, gameType } from './types.js';

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/** "Today", "Yesterday", "Dec 20" or "Dec 20, 2025". Null if the game has no usable date. */
export function gameDate(g, now = new Date()) {
  let d = null;
  if (g.meta?.endTime) d = new Date(g.meta.endTime * 1000);
  else {
    const m = /^(\d{4})[.-](\d{2})[.-](\d{2})$/.exec(g.headers.Date ?? '');
    if (m) d = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
  }
  if (!d || Number.isNaN(d.getTime())) return null;
  const day = (x) => Date.UTC(x.getFullYear(), x.getMonth(), x.getDate()) / 864e5;
  const ago = day(now) - day(d);
  if (ago === 0) return 'Today';
  if (ago === 1) return 'Yesterday';
  return `${MONTHS[d.getMonth()]} ${d.getDate()}${d.getFullYear() === now.getFullYear() ? '' : `, ${d.getFullYear()}`}`;
}

/** How the game ended: "by resignation", "on time"… Null if the PGN does not say. */
export function gameEnding(g) {
  const t = String(g.headers.Termination ?? '');
  if (/\bon time\b/i.test(t)) return 'on time';
  return /\bby ([a-z][a-z ]{2,30})$/i.exec(t)?.[0].toLowerCase() ?? null;
}

/** The colour `me` (lower case) had, or null if it is unknown or both players have that name. */
export function sideOf(g, me) {
  const w = g.white.toLowerCase() === me;
  const b = g.black.toLowerCase() === me;
  return w === b ? null : w ? 'w' : 'b';
}

/** Chess.com's opening addresses drop hyphens and apostrophes; put the common ones back. */
export function prettyOpening(name) {
  return String(name)
    .replace(/\bCaro Kann\b/, 'Caro-Kann').replace(/\bNimzo (Indian|Larsen)\b/, 'Nimzo-$1').replace(/\bSemi Slav\b/, 'Semi-Slav')
    .replace(/\b(King|Queen|Bishop|Alekhine|Petrov|Bird|Philidor|Ponziani|Damiano|Owen|Greco)s\b/, "$1's");
}

export function gameSubtitle(g, now) {
  const opening = prettyOpening(openingName(g.headers));
  const n = Math.ceil(g.moves.length / 2);
  return [
    gameDate(g, now),
    GAME_TYPES[gameType(g)],
    opening === 'Other' ? null : opening,
    `${n} move${n === 1 ? '' : 's'}`,
    gameEnding(g),
  ].filter(Boolean).join(' · ');
}
