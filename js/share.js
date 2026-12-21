// Shareable links. The whole game is packed into the part of the address after "#"
// (the "fragment"). Browsers never send the fragment to a server, so nothing is uploaded and no
// backend is needed: the person who opens the link analyzes the game on their own device.

const MAX_DECODED_BYTES = 200_000; // refuse absurdly large payloads (also stops "zip bombs")
const MAX_PGN_CHARS = 100_000;

const KEEP_HEADERS = ['Event', 'Site', 'Date', 'White', 'Black', 'Result', 'WhiteElo', 'BlackElo', 'TimeControl', 'SetUp', 'FEN'];

/** A compact PGN (headers + moves, no clocks or comments) for one parsed game. */
export function gameToPgn(game) {
  const lines = [];
  for (const key of KEEP_HEADERS) {
    const v = game.headers?.[key];
    if (v != null && v !== '') lines.push(`[${key} "${String(v).replace(/["\\]/g, "'")}"]`);
  }
  const tokens = [];
  game.moves.forEach((mv, i) => {
    const [, turn, , , , full] = mv.fenBefore.split(' ');
    if (turn === 'w') tokens.push(`${full}.`);
    else if (i === 0) tokens.push(`${full}...`);
    tokens.push(mv.san);
  });
  tokens.push(game.result || '*');
  return `${lines.join('\n')}\n\n${tokens.join(' ')}\n`;
}

const toBase64Url = (bytes) => {
  let s = '';
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '');
};

const fromBase64Url = (str) => {
  const s = str.replaceAll('-', '+').replaceAll('_', '/');
  const bin = atob(s + '='.repeat((4 - (s.length % 4)) % 4));
  return Uint8Array.from(bin, (c) => c.charCodeAt(0));
};

async function deflate(bytes) {
  const stream = new CompressionStream('deflate-raw');
  const writer = stream.writable.getWriter();
  writer.write(bytes).catch(() => {});
  writer.close().catch(() => {});
  return new Uint8Array(await new Response(stream.readable).arrayBuffer());
}

async function inflate(bytes) {
  const stream = new DecompressionStream('deflate-raw');
  const writer = stream.writable.getWriter();
  writer.write(bytes).catch(() => {});
  writer.close().catch(() => {});
  const reader = stream.readable.getReader();
  const chunks = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.length;
    if (total > MAX_DECODED_BYTES) {
      reader.cancel().catch(() => {});
      throw new Error('too large');
    }
    chunks.push(value);
  }
  const out = new Uint8Array(total);
  let at = 0;
  for (const c of chunks) {
    out.set(c, at);
    at += c.length;
  }
  return out;
}

/**
 * payload: { pgn, ply, preset, me }  ->  short text safe to put after "#share=".
 * The first character says how it was packed: "z" = compressed, "r" = plain (old browsers).
 */
export async function encodeShare(payload) {
  const bytes = new TextEncoder().encode(JSON.stringify({ v: 1, ...payload }));
  if (typeof CompressionStream === 'function') return 'z' + toBase64Url(await deflate(bytes));
  return 'r' + toBase64Url(bytes);
}

/** The reverse. Returns null for anything damaged, oversized or not shaped like a share. */
export async function decodeShare(code) {
  try {
    if (typeof code !== 'string' || code.length < 2 || code.length > 60_000) return null;
    const raw = fromBase64Url(code.slice(1));
    let bytes;
    if (code[0] === 'z') bytes = await inflate(raw);
    else if (code[0] === 'r' && raw.length <= MAX_DECODED_BYTES) bytes = raw;
    else return null;
    const data = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
    if (!data || data.v !== 1 || typeof data.pgn !== 'string' || data.pgn.length > MAX_PGN_CHARS) return null;
    const ply = Number.isFinite(data.ply) ? Math.max(0, Math.floor(data.ply)) : 0;
    return {
      pgn: data.pgn,
      ply,
      preset: typeof data.preset === 'string' ? data.preset : null,
      me: typeof data.me === 'string' ? data.me.slice(0, 80) : '',
    };
  } catch {
    return null;
  }
}

/** The "share" code in a location hash such as "#share=zXXXX", or null. */
export function shareCodeFromHash(hash) {
  const m = /^#share=([A-Za-z0-9_-]+)$/.exec(hash ?? '');
  return m ? m[1] : null;
}
