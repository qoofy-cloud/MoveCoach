// Small localStorage cache holding ONLY the visitor's own analysis results (nothing else is stored:
// no usernames, no settings). Everything degrades gracefully if storage is unavailable or full.

import { CONFIG } from './config.js';
import { hashString } from './pgn.js';

const INDEX_KEY = () => CONFIG.cache.keyPrefix + 'index';

function storage() {
  try {
    const s = globalThis.localStorage;
    const probe = CONFIG.cache.keyPrefix + 'probe';
    s.setItem(probe, '1');
    s.removeItem(probe);
    return s;
  } catch {
    return null;
  }
}

export function cacheKey(game, presetKey) {
  return `${CONFIG.cache.keyPrefix}r:${hashString(game.id + '|' + presetKey + '|v' + CONFIG.cache.logicVersion)}`;
}

function readIndex(s) {
  try {
    const v = JSON.parse(s.getItem(INDEX_KEY()) || '[]');
    return Array.isArray(v) ? v : [];
  } catch {
    return [];
  }
}

export const resultCache = {
  get(key) {
    const s = storage();
    if (!s) return null;
    try {
      const raw = s.getItem(key);
      if (!raw) return null;
      const v = JSON.parse(raw);
      if (v?.version !== CONFIG.cache.logicVersion) return null;
      return v;
    } catch {
      return null;
    }
  },
  set(key, value) {
    const s = storage();
    if (!s) return false;
    try {
      let index = readIndex(s).filter((k) => k !== key);
      index.push(key);
      while (index.length > CONFIG.cache.maxEntries) s.removeItem(index.shift());
      try {
        s.setItem(key, JSON.stringify(value));
      } catch {
        // quota exceeded: drop oldest entries until it fits
        while (index.length > 1) {
          s.removeItem(index.shift());
          try {
            s.setItem(key, JSON.stringify(value));
            break;
          } catch {
            /* keep trimming */
          }
        }
      }
      s.setItem(INDEX_KEY(), JSON.stringify(index));
      return true;
    } catch {
      return false;
    }
  },
  clear() {
    const s = storage();
    if (!s) return 0;
    let n = 0;
    for (const k of readIndex(s)) {
      s.removeItem(k);
      n++;
    }
    s.removeItem(INDEX_KEY());
    return n;
  },
  size() {
    const s = storage();
    return s ? readIndex(s).length : 0;
  },
};
