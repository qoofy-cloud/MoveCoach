// Getting to an analysis faster: the "one click" bookmark and the #game= address it opens.
// The bookmark only passes on the address of the Chess.com page it is clicked on. The game itself is then
// looked up through the official Published-Data API, like every other game.

const ID = /(?:^|\/)(\d{5,})(?=[/?#]|$)/;

/** Which game a Chess.com address points to: { id, kind: 'live' | 'daily' | 'computer' | null }, or null. */
export function gameFromPath(path) {
  const p = String(path ?? '');
  if (!/\/game(?=[/?#]|$)/.test(p)) return null;
  const id = ID.exec(p)?.[1];
  if (!id) return null;
  return { id, kind: /\/(live|daily|computer)(?=\/)/.exec(p)?.[1] ?? null };
}

export const isGameHash = (hash) => String(hash ?? '').startsWith('#game=');

/** The game asked for in "#game=<path of a Chess.com page>". */
export function wantedFromHash(hash) {
  if (!isGameHash(hash)) return null;
  try {
    return gameFromPath(decodeURIComponent(String(hash).slice('#game='.length)));
  } catch {
    return null; // damaged address
  }
}

/** Does this game address (as given by the API) belong to the wanted game? */
export function isWanted(url, wanted) {
  const g = gameFromPath(url);
  return !!g && !!wanted && g.id === wanted.id && (!wanted.kind || !g.kind || g.kind === wanted.kind);
}

/** Chess.com numbers its games upwards, so a number above all known ones is a game that is not published yet.
 *  False if there is nothing to compare with. */
export function isNewer(wanted, urls) {
  const kind = wanted.kind ?? 'live';
  const ids = urls.map(gameFromPath).filter((g) => g && (g.kind ?? 'live') === kind).map((g) => BigInt(g.id));
  return ids.length > 0 && ids.every((id) => BigInt(wanted.id) > id);
}

/** The code behind the bookmark. On any page outside Chess.com it simply opens the site.
 *  (%23 is "#": a browser decodes the code of a bookmark before running it.) */
export function bookmarkCode(site) {
  return `javascript:void open(${JSON.stringify(site)}+(/(^|\\.)chess\\.com$/.test(location.hostname)?"%23game="+encodeURIComponent(location.pathname):""),"_blank","noopener")`;
}

/** Copies served from the visitor's own computer: a bookmark to them stops working with the local server. */
export const isLocalHost = (host) => /^(localhost|127\.0\.0\.1|\[::1\])$/.test(host);
