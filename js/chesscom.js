// Client for the official Chess.com Published-Data API (documented endpoint only):
//   GET https://api.chess.com/pub/player/{username}/games/{YYYY}/{MM}
// No scraping, no undocumented endpoints.

import { CONFIG } from './config.js';

export class ApiError extends Error {
  constructor(kind, message) {
    super(message);
    this.name = 'ApiError';
    this.kind = kind; // invalid_username | not_found | gone | rate_limited | network | bad_response | no_games
  }
}

export function validateUsername(raw) {
  const u = String(raw ?? '').trim();
  if (!u) throw new ApiError('invalid_username', 'Please enter a Chess.com username.');
  if (!/^[A-Za-z0-9_-]{2,30}$/.test(u)) {
    throw new ApiError(
      'invalid_username',
      'Usernames only contain letters, numbers, underscores and hyphens. Please check the spelling.',
    );
  }
  return u;
}

export function monthUrl(username, year, month, base = CONFIG.api.base) {
  const y = Number(year);
  const m = Number(month);
  if (!Number.isInteger(y) || y < 2007 || y > 2100) throw new ApiError('bad_response', `Invalid year: ${year}`);
  if (!Number.isInteger(m) || m < 1 || m > 12) throw new ApiError('bad_response', `Invalid month: ${month}`);
  return `${base}/${encodeURIComponent(username.toLowerCase())}/games/${y}/${String(m).padStart(2, '0')}`;
}

/** Parse "2024-03" (value of <input type=month>) into {year, month}. */
export function parseMonthValue(v) {
  const m = /^(\d{4})-(\d{2})$/.exec(String(v ?? ''));
  if (!m) throw new ApiError('bad_response', 'Please pick a month.');
  return { year: Number(m[1]), month: Number(m[2]) };
}

/** The `count` months ending at (year, month), newest first. */
export function monthsBack(year, month, count) {
  const out = [];
  let y = year;
  let m = month;
  for (let i = 0; i <= count; i++) {
    out.push({ year: y, month: m });
    m--;
    if (m === 0) {
      m = 12;
      y--;
    }
  }
  return out;
}

/**
 * Turn the API's JSON body into a list of game descriptors.
 * Malformed entries are skipped and counted rather than crashing.
 */
export function parseMonthResponse(json) {
  if (!json || typeof json !== 'object' || !Array.isArray(json.games)) {
    throw new ApiError('bad_response', 'Chess.com returned data in an unexpected format.');
  }
  const games = [];
  let skipped = 0;
  for (const g of json.games) {
    if (!g || typeof g !== 'object' || typeof g.pgn !== 'string' || !g.pgn.trim()) {
      skipped++;
      continue;
    }
    if (g.rules && g.rules !== 'chess') {
      skipped++; // variants (chess960, bughouse, ...) are not supported
      continue;
    }
    games.push({
      url: typeof g.url === 'string' ? g.url : null,
      pgn: g.pgn,
      timeClass: g.time_class || null,
      timeControl: g.time_control || null,
      endTime: Number.isFinite(g.end_time) ? g.end_time : null,
      rated: !!g.rated,
      white: { username: g.white?.username ?? '?', rating: g.white?.rating ?? null, result: g.white?.result ?? null },
      black: { username: g.black?.username ?? '?', rating: g.black?.rating ?? null, result: g.black?.result ?? null },
    });
  }
  games.sort((a, b) => (b.endTime ?? 0) - (a.endTime ?? 0));
  return { games, skipped };
}

const defaultSleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Fetch one month. `deps` allows tests to inject fetch/sleep. */
export async function fetchMonth(username, year, month, deps = {}) {
  const user = validateUsername(username);
  const fetchImpl = deps.fetchImpl ?? globalThis.fetch?.bind(globalThis);
  const sleep = deps.sleep ?? defaultSleep;
  const cfg = deps.api ?? CONFIG.api;
  if (!fetchImpl) throw new ApiError('network', 'This browser cannot make network requests.');
  const url = monthUrl(user, year, month, cfg.base);
  const label = `${year}-${String(month).padStart(2, '0')}`;

  for (let attempt = 0; ; attempt++) {
    let res;
    try {
      res = await fetchImpl(url, { signal: deps.signal, cache: deps.cache ?? 'default', headers: { Accept: 'application/json' } });
    } catch (e) {
      if (e?.name === 'AbortError') throw e;
      throw new ApiError(
        'network',
        'Could not reach Chess.com. Check your internet connection (or whether a browser extension is blocking the request) and try again.',
      );
    }
    if (res.status === 429) {
      if (attempt < cfg.rateLimitRetries) {
        const ra = Number(res.headers?.get?.('Retry-After'));
        await sleep(Number.isFinite(ra) && ra > 0 ? Math.min(ra * 1000, 15000) : cfg.rateLimitWaitMs);
        continue;
      }
      throw new ApiError(
        'rate_limited',
        'Chess.com is rate-limiting requests right now. Please wait a minute and try again.',
      );
    }
    if (res.status === 404) {
      throw new ApiError(
        'not_found',
        `Chess.com has no player named "${user}" (or no archive for ${label}). Check the spelling of the username.`,
      );
    }
    if (res.status === 410) {
      throw new ApiError('gone', `The account "${user}" no longer exists on Chess.com.`);
    }
    if (!res.ok) {
      throw new ApiError('bad_response', `Chess.com answered with an unexpected error (HTTP ${res.status}). Try again later.`);
    }
    let json;
    try {
      json = await res.json();
    } catch {
      throw new ApiError('bad_response', 'Chess.com returned data that could not be read. Try again later.');
    }
    const parsed = parseMonthResponse(json);
    return { ...parsed, label };
  }
}

/** Which months have games, newest first (documented endpoint: /pub/player/{user}/games/archives). */
export async function fetchArchiveMonths(username, deps = {}) {
  const user = validateUsername(username);
  const fetchImpl = deps.fetchImpl ?? globalThis.fetch?.bind(globalThis);
  const base = deps.api?.base ?? CONFIG.api.base;
  let res;
  try {
    res = await fetchImpl(`${base}/${encodeURIComponent(user.toLowerCase())}/games/archives`, { cache: deps.cache ?? 'default', headers: { Accept: 'application/json' } });
  } catch {
    throw new ApiError('network', 'Could not reach Chess.com. Check your internet connection and try again.');
  }
  if (res.status === 404) throw new ApiError('not_found', `Chess.com has no player named "${user}".`);
  if (res.status === 429) throw new ApiError('rate_limited', 'Chess.com is rate-limiting requests right now. Please wait a minute and try again.');
  if (!res.ok) throw new ApiError('bad_response', `Chess.com answered with an error (HTTP ${res.status}).`);
  let json;
  try {
    json = await res.json();
  } catch {
    json = null;
  }
  if (!Array.isArray(json?.archives)) throw new ApiError('bad_response', 'Chess.com returned data in an unexpected format.');
  // Only the year and month are taken from the reply; the request address is rebuilt by us.
  return json.archives
    .map((u) => /\/(\d{4})\/(\d{2})$/.exec(String(u)))
    .filter(Boolean)
    .map((m) => ({ year: Number(m[1]), month: Number(m[2]) }))
    .sort((a, b) => b.year - a.year || b.month - a.month);
}

/** Newest games first, month by month, until `limit` games are collected (Infinity = everything). */
export async function fetchHistory(username, limit, deps = {}, onStatus = () => {}) {
  const sleep = deps.sleep ?? defaultSleep;
  const delay = deps.api?.delayMs ?? CONFIG.api.delayMs;
  const months = (await fetchArchiveMonths(username, deps)).slice(0, deps.maxMonths ?? Infinity);
  const all = [];
  const keep = deps.keep ?? (() => true);
  let kept = 0;
  for (let i = 0; i < months.length && kept < limit; i++) {
    if (deps.isCancelled?.()) break;
    if (i) await sleep(delay);
    onStatus(`Downloading games: ${kept} so far (month ${i + 1} of ${months.length})…`);
    const { year, month } = months[i];
    for (const g of (await fetchMonth(username, year, month, deps)).games) {
      if (kept >= limit) break;
      all.push(g);
      if (keep(g)) kept++;
    }
  }
  if (!all.length && !deps.isCancelled?.()) throw new ApiError('no_games', `No standard-chess games found for "${username}".`);
  return all;
}

/**
 * Fetch several months one after another with a pause in between (never in parallel).
 * Months with no games are fine as long as at least one month has games.
 */
export async function fetchMonths(username, months, deps = {}, onStatus = () => {}) {
  const sleep = deps.sleep ?? defaultSleep;
  const delay = deps.api?.delayMs ?? CONFIG.api.delayMs;
  const all = [];
  let skipped = 0;
  for (let i = 0; i < months.length; i++) {
    const { year, month } = months[i];
    onStatus(`Fetching ${year}-${String(month).padStart(2, '0')} (${i + 1}/${months.length})…`);
    const r = await fetchMonth(username, year, month, deps);
    all.push(...r.games);
    skipped += r.skipped;
    if (i < months.length - 1) await sleep(delay);
  }
  if (!all.length) {
    const first = months[months.length - 1];
    const last = months[0];
    const span =
      months.length === 1
        ? `${last.year}-${String(last.month).padStart(2, '0')}`
        : `${first.year}-${String(first.month).padStart(2, '0')} to ${last.year}-${String(last.month).padStart(2, '0')}`;
    throw new ApiError(
      'no_games',
      `No standard-chess games found for "${username}" in ${span}. Try another month.`,
    );
  }
  all.sort((a, b) => (b.endTime ?? 0) - (a.endTime ?? 0));
  return { games: all, skipped };
}
