// Bullet / blitz / rapid / daily: working out a game's type and remembering which ones the player left out.

export const GAME_TYPES = { bullet: 'Bullet', blitz: 'Blitz', rapid: 'Rapid', daily: 'Daily' };
const KEY = 'movecoach:types:v1';

/** Chess.com's own label when we have it, otherwise worked out from the TimeControl header. Null if unknown. */
export function gameType(game) {
  const known = game.meta?.timeClass ?? game.timeClass;
  if (known && GAME_TYPES[known]) return known;
  const tc = String(game.headers?.TimeControl ?? game.timeControl ?? '');
  if (/^\d+\/\d+$/.test(tc)) return 'daily';
  const m = /^(\d+)(?:\+(\d+))?$/.exec(tc);
  if (!m) return null;
  const seconds = Number(m[1]) + 40 * Number(m[2] ?? 0); // expected length of a 40-move game, per player
  return seconds < 180 ? 'bullet' : seconds < 600 ? 'blitz' : 'rapid';
}

let excluded = load();

function load() {
  try {
    return new Set(JSON.parse(globalThis.localStorage.getItem(KEY)).filter((t) => GAME_TYPES[t]));
  } catch {
    return new Set();
  }
}

export const excludedTypes = () => excluded;
/** Games of unknown type are always included. */
export const isIncluded = (type, out = excluded) => !type || !out.has(type);

const listeners = new Set();
export const onTypesChange = (fn) => listeners.add(fn);

export function setIncluded(type, on) {
  if (on) excluded.delete(type);
  else excluded.add(type);
  try {
    globalThis.localStorage.setItem(KEY, JSON.stringify([...excluded]));
  } catch {
    /* private mode: the choice lasts until the page is closed */
  }
  for (const fn of listeners) fn();
}

/** Fill every `.type-pick` box with tick boxes that stay in step with each other. */
export function mountTypePickers(doc = document) {
  const boxes = [...doc.querySelectorAll('.type-pick')];
  for (const box of boxes) {
    const title = doc.createElement('span');
    title.textContent = 'Include:';
    box.append(title);
    for (const [type, label] of Object.entries(GAME_TYPES)) {
      const wrap = doc.createElement('label');
      const input = doc.createElement('input');
      input.type = 'checkbox';
      input.value = type;
      input.checked = !excluded.has(type);
      input.addEventListener('change', () => setIncluded(type, input.checked));
      wrap.append(input, ` ${label}`);
      box.append(wrap);
    }
  }
  onTypesChange(() => {
    for (const input of doc.querySelectorAll('.type-pick input')) input.checked = !excluded.has(input.value);
  });
}
