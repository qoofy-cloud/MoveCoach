// PGN parsing. Splits text into games, reads headers and clock comments, and replays every move
// with chess.js so that illegal or unreadable moves are reported instead of silently accepted.

import { Chess } from '../vendor/chess.js/chess.js';
import { CONFIG } from './config.js';

export const START_FEN = 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1';

export class PgnError extends Error {
  constructor(message) {
    super(message);
    this.name = 'PgnError';
  }
}

const HEADER_RE = /^\s*\[\s*([A-Za-z0-9_]+)\s+"((?:[^"\\]|\\.)*)"\s*\]\s*$/;
const HEADER_START_RE = /^\s*\[\s*[A-Za-z0-9_]+\s+"/;
const RESULTS = new Set(['1-0', '0-1', '1/2-1/2', '*']);

/** Small stable hash (FNV-1a, 32 bit) used for cache keys and game ids. */
export function hashString(s) {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h.toString(36);
}

/** Split a text containing one or more PGN games into {headers, movetext} chunks. */
export function splitGames(text) {
  const lines = String(text ?? '').replace(/^\uFEFF/, '').split(/\r\n|\r|\n/);
  const games = [];
  let cur = null;
  const flush = () => {
    if (cur && (Object.keys(cur.headers).length || cur.movetext.trim())) games.push(cur);
    cur = null;
  };
  for (const line of lines) {
    const isHeader = HEADER_START_RE.test(line);
    if (isHeader) {
      if (cur && cur.movetext.trim()) flush();
      if (!cur) cur = { headers: {}, movetext: '' };
      const m = HEADER_RE.exec(line);
      if (m) cur.headers[m[1]] = m[2].replace(/\\(["\\])/g, '$1');
      continue;
    }
    if (!line.trim()) {
      if (cur) cur.movetext += '\n';
      continue;
    }
    if (!cur) cur = { headers: {}, movetext: '' };
    cur.movetext += line + '\n';
  }
  flush();
  return games;
}

/** "0:09:58.3" -> 598.3 ; returns null if unreadable. */
export function parseClock(str) {
  const m = /^(\d+):(\d{1,2}):(\d{1,2}(?:\.\d+)?)$/.exec(str.trim());
  if (m) return Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3]);
  const m2 = /^(\d+):(\d{1,2}(?:\.\d+)?)$/.exec(str.trim());
  if (m2) return Number(m2[1]) * 60 + Number(m2[2]);
  return null;
}

/** "600", "180+2", "1/86400" -> {base, inc} in seconds, or null when unknown / correspondence. */
export function parseTimeControl(tc) {
  if (!tc || typeof tc !== 'string') return null;
  const m = /^(\d+)(?:\+(\d+))?$/.exec(tc.trim());
  if (!m) return null;
  return { base: Number(m[1]), inc: m[2] ? Number(m[2]) : 0 };
}

/**
 * Tokenise movetext into [{san, clock}] without validating moves.
 * Strips comments, variations, NAGs, move numbers and results. Throws PgnError for unterminated comments.
 */
export function tokenizeMovetext(text) {
  const out = [];
  let result = null;
  let i = 0;
  const n = text.length;
  while (i < n) {
    const ch = text[i];
    if (/\s/.test(ch)) {
      i++;
    } else if (ch === '{') {
      const end = text.indexOf('}', i + 1);
      if (end < 0) throw new PgnError('Unterminated { comment in the move text.');
      const body = text.slice(i + 1, end);
      const c = /\[%clk\s+([0-9:.]+)\]/.exec(body);
      if (c && out.length) out[out.length - 1].clock = parseClock(c[1]);
      i = end + 1;
    } else if (ch === ';') {
      const end = text.indexOf('\n', i);
      i = end < 0 ? n : end + 1;
    } else if (ch === '(') {
      let depth = 1;
      i++;
      while (i < n && depth > 0) {
        if (text[i] === '(') depth++;
        else if (text[i] === ')') depth--;
        else if (text[i] === '{') {
          const end = text.indexOf('}', i + 1);
          if (end < 0) throw new PgnError('Unterminated { comment inside a variation.');
          i = end;
        }
        i++;
      }
      if (depth > 0) throw new PgnError('Unbalanced parentheses in the move text.');
    } else if (ch === ')' || ch === '}') {
      throw new PgnError(`Unexpected "${ch}" in the move text.`);
    } else {
      let j = i;
      while (j < n && !/[\s{(;]/.test(text[j])) j++;
      let tok = text.slice(i, j);
      i = j;
      if (RESULTS.has(tok)) {
        result = tok;
        continue;
      }
      if (/^\$\d+$/.test(tok)) continue;
      tok = tok.replace(/^\d+\.+/, '');
      if (!tok || tok === '...' || /^\.+$/.test(tok)) continue;
      tok = tok.replace(/[!?]+$/, '');
      if (!tok) continue;
      out.push({ san: tok, clock: null });
    }
  }
  return { tokens: out, result };
}

/**
 * Parse a single {headers, movetext} chunk into a game object, replaying all moves.
 * Never throws: problems are returned in `error` and the game is marked `valid: false`.
 */
export function buildGame({ headers, movetext }, index = 0, source = 'pgn') {
  const game = {
    id: '',
    index,
    source,
    headers,
    white: headers.White || 'White',
    black: headers.Black || 'Black',
    result: headers.Result || '*',
    startFen: START_FEN,
    timeControl: parseTimeControl(headers.TimeControl),
    moves: [],
    valid: false,
    error: null,
    hasClocks: false,
  };
  try {
    const variant = (headers.Variant || '').toLowerCase();
    if (variant && !['standard', 'chess', ''].includes(variant)) {
      throw new PgnError(`Unsupported variant "${headers.Variant}". Only standard chess is supported.`);
    }
    let chess;
    if (headers.FEN) {
      try {
        chess = new Chess(headers.FEN);
      } catch {
        throw new PgnError(`The FEN header is not a valid position: "${headers.FEN}".`);
      }
      game.startFen = chess.fen();
    } else {
      chess = new Chess();
    }
    const { tokens, result } = tokenizeMovetext(movetext);
    if (!game.headers.Result && result) game.result = result;
    if (!tokens.length) throw new PgnError('No moves were found in this game.');
    if (tokens.length > CONFIG.analysis.maxPlies) {
      throw new PgnError(`This game has more than ${CONFIG.analysis.maxPlies} plies, which is not supported.`);
    }
    for (let k = 0; k < tokens.length; k++) {
      const tok = tokens[k];
      const fenBefore = chess.fen();
      let mv;
      try {
        mv = chess.move(tok.san);
      } catch {
        mv = null;
      }
      if (!mv) {
        const num = Math.floor(k / 2) + 1;
        throw new PgnError(`Illegal or unreadable move "${tok.san}" (move ${num}, ply ${k + 1}).`);
      }
      if (tok.clock != null) game.hasClocks = true;
      game.moves.push({
        ply: k + 1,
        color: mv.color,
        san: mv.san,
        uci: mv.from + mv.to + (mv.promotion || ''),
        from: mv.from,
        to: mv.to,
        piece: mv.piece,
        captured: mv.captured || null,
        fenBefore,
        fenAfter: chess.fen(),
        clock: tok.clock,
      });
    }
    game.valid = true;
  } catch (e) {
    game.error = e instanceof PgnError ? e.message : `Could not read this game: ${e.message}`;
  }
  game.id = hashString(
    game.startFen + '|' + game.moves.map((m) => m.uci).join(' ') + '|' + (game.headers.Date || '') + game.white + game.black,
  );
  return game;
}

/**
 * Parse pasted PGN text. Returns { games, errors }.
 * Throws PgnError only when there is nothing resembling a PGN at all.
 */
export function parsePgn(text, source = 'pgn') {
  if (typeof text !== 'string' || !text.trim()) {
    throw new PgnError('Nothing to read: the PGN box is empty.');
  }
  const chunks = splitGames(text);
  if (!chunks.length) throw new PgnError('No games were found in the pasted text.');
  const games = chunks.map((c, i) => buildGame(c, i, source));
  const errors = games.filter((g) => !g.valid).map((g) => ({ index: g.index, message: g.error }));
  if (games.every((g) => !g.valid)) {
    const first = errors[0].message;
    throw new PgnError(
      games.length === 1
        ? `This PGN could not be read. ${first}`
        : `None of the ${games.length} games could be read. First problem: ${first}`,
    );
  }
  return { games, errors };
}
