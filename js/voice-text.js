// Text helpers for the coach's voice. Pure functions.

/** Split a sentence into spoken words and the punctuation between them, which gives the voice its pauses and melody. */
export function splitForSpeech(text) {
  return text.split(/([.,!?;:]+(?=\s|$))/).map((s) => s.trim()).filter(Boolean)
    .map((s) => (/^[.,!?;:]+$/.test(s) ? { mark: `${s[0]} ` } : { words: s }));
}

/** Piper's input: every sound as a number, with a blank between sounds and markers at both ends. */
export function phonemeIds(sounds, map) {
  const ids = [...map['^'], ...map._];
  for (const ch of sounds.trim().normalize('NFD')) if (map[ch]) ids.push(...map[ch], ...map._);
  return [...ids, ...map.$];
}

const PIECE = { K: 'king', Q: 'queen', R: 'rook', B: 'bishop', N: 'knight' };

/** Turn chess notation inside a sentence into words, so it can be read aloud. Squares stay "E4", which is read letter by letter. */
export function speakable(text) {
  return text.replace(/\b(?:(O-O-O|O-O)|([KQRBN])?([a-h]?[1-8]?)(x)?([a-h][1-8])(?:=([QRBN]))?)([+#])?(?![\w])/g, (all, castle, piece, from, takes, to, promo, end) => {
    const tail = end === '#' ? ', checkmate' : end === '+' ? ', check' : '';
    if (castle) return (castle === 'O-O' ? 'castling kingside' : 'castling queenside') + tail;
    const who = piece ? `${PIECE[piece]} ` : takes && from ? `${from[0].toUpperCase()}-pawn ` : '';
    return `${who}${takes ? 'takes ' : piece ? 'to ' : ''}${to.toUpperCase()}${promo ? `, promoting to a ${PIECE[promo]}` : ''}${tail}`;
  });
}

const SHORT = [
  [/\b(I) am(?= \w)/g, "$1'm"], [/\b(you|we|they) are(?= \w)/gi, "$1're"], [/\b(it|that|there) is(?= \w)/gi, "$1's"],
  [/\b(do|does|did|is|was|are|would|could|should) not\b/gi, "$1n't"], [/\bcannot\b/g, "can't"], [/\bCannot\b/g, "Can't"],
  [/\bwill not\b/g, "won't"], [/\b([Ll])et us\b/g, "$1et's"], [/\bI have (seen|played|got)\b/g, "I've $1"], [/\b(I) (?:would|had) (?=play|answer|be|better)/g, "$1'd "], [/\bI will\b/g, "I'll"],
];
/** Everyday short forms: "you are" becomes "you're". */
export const casual = (text) => SHORT.reduce((t, [re, to]) => t.replace(re, to), text);

/** A list of moves is for reading, not for listening: "you lose a pawn: g4 e5 h4 Nc6" becomes "you lose a pawn." */
export const withoutLines = (text) => text.replace(/:\s+(?:\S*(?:[a-h][1-8]|O-O)\S*\s*){3,}$/, '.');

const ORDER = ['First', 'Second', 'Third', 'Fourth', 'Fifth'];
const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
/** A whole message as it should be heard: "1. Forks" becomes "First, forks", "2026-12" becomes "December". */
export const forListening = (lines) => lines.map((l) => withoutLines(l)
  .replace(/^([1-5])\. (\w)/, (all, n, c) => `${ORDER[n - 1]}, ${c.toLowerCase()}`)
  .replace(/\b\d{4}-(0[1-9]|1[0-2])\b(?!-)/g, (all, m) => MONTHS[m - 1])
  .replace(/["“”()]/g, '')).join(' ');

/** One entry per sentence (or part before a colon, so speech starts sooner): the next one is prepared while the current one plays. */
export const sentences = (text) => text.split(/(?<=[.!?:])\s+/).map((s) => s.trim()).filter(Boolean);
