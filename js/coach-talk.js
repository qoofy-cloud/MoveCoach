// Understanding questions about a particular move, and giving a plan. Pure functions.

import { Chess } from '../vendor/chess.js/chess.js';
import { detectPhase } from './explain.js';

const LETTER = { king: 'k', queen: 'q', rook: 'r', bishop: 'b', knight: 'n', pawn: 'p' };
const bare = (san) => san.replace(/[+#x=]/g, '');

/**
 * Find the move a message is about ("what if I play Nf3", "knight takes e5", "can I castle?").
 * Returns { move }, { illegal: words } when it cannot be played here, or null when no move is mentioned.
 */
export function findMove(text, fen) {
  const legal = new Chess(fen).moves({ verbose: true });
  const t = String(text).replace(/\bhorse\b/gi, 'knight');
  const low = t.toLowerCase();

  if (/\bcastl(e|ing)\b|\b[o0]-[o0]\b/.test(low)) {
    const long = /queen ?side|long|[o0]-[o0]-[o0]/.test(low);
    const named = long || /king ?side|short|[o0]-[o0]/.test(low);
    const move = legal.find((m) => (named ? m.san.replace(/[+#]/, '') === (long ? 'O-O-O' : 'O-O') : m.san.startsWith('O-O')));
    return move ? { move } : { illegal: 'castling', side: long ? 'c' : 'g' };
  }
  const squares = low.match(/[a-h][1-8]/g) ?? [];
  if (squares.length > 1) {
    const move = legal.find((m) => m.from === squares[0] && m.to === squares[1]);
    if (move) return { move };
  }
  const words = low.match(/\b(king|queen|rook|bishop|knight|pawn)\s+(?:from [a-h][1-8] )?(?:to|x|(?:takes?|captures?)(?:\s+(?:the |your |a )?(?:king|queen|rook|bishop|knight|pawn))?(?:\s+on)?)\s*([a-h][1-8])\b/);
  if (words) {
    const move = legal.find((m) => m.piece === LETTER[words[1]] && m.to === words[2]);
    return move ? { move } : { illegal: `${words[1]} to ${words[2]}` };
  }
  for (const [token] of t.matchAll(/\b(?:[KQRBNkqrn][a-h]?[1-8]?x?[a-h][1-8]|b[a-h]?x?[a-h][1-8]|[a-h]x[a-h][1-8]|[a-h][1-8])(?:=?[QRBN])?\b/g)) {
    const name = bare(token);
    const upper = name[0].toUpperCase() + name.slice(1);
    const move = legal.find((m) => bare(m.san) === name) ?? legal.find((m) => bare(m.san) === upper) ?? legal.find((m) => bare(m.san) === `${name}Q`)
      ?? legal.find((m) => name.length === 3 && m.piece !== 'p' && m.san[0] === upper[0] && m.to === name.slice(1)); // "Nd2" when it should be "Nbd2"
    if (move) return { move };
    if (/^[KQRBN]/.test(token)) return { illegal: token };
  }
  return null;
}

/** Is the message asking for an opinion on a move? */
export const asksAboutMove = (text) => !/^\s*why (was|did|is|were)\b/i.test(text)
  && (/\b(what if|what about|how about|what happens|why not|should|can|could|would|is|instead|good|bad|play|try|move|think)\b|\?/i.test(text) || String(text).trim().split(/\s+/).length <= 3);

/** The coach's opinion on a move you are thinking about. It does not give the best move away. */
export function whatIfText({ san, cat, isBest, end, replySan, why }) {
  if (end === 'win') return [`${san.replace('#', '')} is checkmate. Play it!`];
  if (end === 'draw') return [`${san} would end the game in a draw.`];
  const answer = replySan ? `I would answer ${replySan}.` : '';
  const lines = isBest ? [`Yes, ${san} is the move I would play.`, answer]
    : ['excellent', 'good', 'book', 'best'].includes(cat) ? [`${san} is a good move.`, answer]
      : cat === 'inaccuracy' ? [`You can play ${san}, but there is something better.`, answer]
        : [`I would not play ${san}.`, answer, ...(why ?? []).slice(0, 1)];
  return lines.filter(Boolean);
}

/** What to aim for in this position, from the board and the engine's favourite moves. */
export function planText(fen, color, sans) {
  const c = new Chess(fen);
  const row = color === 'w' ? '1' : '8';
  const lines = [];
  const home = ['b', 'c', 'f', 'g'].filter((f) => {
    const p = c.get(f + row);
    return p?.color === color && p.type === (f === 'b' || f === 'g' ? 'n' : 'b');
  }).length;
  const rights = c.getCastlingRights(color);
  const phase = detectPhase(fen);
  if (phase === 'endgame') lines.push('In this endgame your king is a strong piece, so bring it toward the center. Push your passed pawns, and support them.');
  else {
    if (home >= 2) lines.push(`${home} of your knights and bishops are still at home, so bring them out first.`);
    if (c.get(`e${row}`)?.type === 'k' && c.get(`e${row}`).color === color && (rights.k || rights.q)) lines.push('Get your king safe by castling soon.');
    if (!lines.length) lines.push('Your pieces are out, so look at your least active one and find it a better square.');
  }
  if (sans.length) lines.push(sans.length > 1 ? `I would start with ${sans[0]}, and then think about ${sans[1]}.` : `I would start with ${sans[0]}.`);
  return lines;
}
