// Fast scan of a whole game history, looking only for ONE player's mistakes.
//
// Two passes keep it quick:
//   1. every position is searched shallowly (results are shared between games, so repeated openings
//      cost nothing, and known book moves are not searched at all);
//   2. only the player's suspected mistakes are searched again, deeper, and kept if they still hold up.

import { CONFIG } from './config.js';
import { classifyLoss, engineScoreToWhite, moveAccuracy, sideAccuracy, winChance, winChanceLoss } from './classify.js';
import { detectPhase, explainMove, uciToSan } from './explain.js';
import { isBookPosition } from './book.js';
import { gameType } from './types.js';
import { isLowTime, terminalScore } from './analyzer.js';
import { CancelledError } from './engine.js';

export const SCAN = {
  quick: { depth: 9, movetimeMs: 120 },
  verify: { depth: 14, movetimeMs: 700 },
};

/** Readable opening name from the headers Chess.com puts in its PGNs. */
export function openingName(headers = {}) {
  const slug = /\/openings\/([^?#]+)/.exec(headers.ECOUrl || '')?.[1];
  if (slug) {
    const words = slug.split('-');
    const stop = words.findIndex((w) => /^\d/.test(w) || w.includes('...'));
    const name = words.slice(0, stop < 0 ? words.length : stop);
    const end = name.findIndex((w) => /^(Opening|Defense|Game|Gambit|Attack|System)$/.test(w));
    return (end >= 0 ? name.slice(0, end + 1) : name.slice(0, 3)).join(' ') || 'Other';
  }
  return headers.Opening || headers.ECO || 'Other';
}

/** 'w' | 'b' for the player called `me` (case-insensitive), or null. */
export function colorOf(game, me) {
  const n = String(me).trim().toLowerCase();
  if (game.white.toLowerCase() === n) return 'w';
  if (game.black.toLowerCase() === n) return 'b';
  return null;
}

async function evaluate(fen, preset, engine, cache) {
  const key = `${preset.depth}|${fen.split(' ').slice(0, 4).join(' ')}`;
  const hit = cache.get(key);
  if (hit) return hit;
  let entry = null;
  const term = terminalScore(fen);
  if (term) entry = { score: term, best: null, pv: [] };
  else {
    const r = await engine.analyze(fen, preset);
    entry = { score: engineScoreToWhite(r.score, fen.split(' ')[1]), best: r.bestmove, pv: r.pv };
  }
  cache.set(key, entry);
  return entry;
}

/** Scan one game for `color`'s mistakes. */
export async function scanGame(game, color, engine, cache, cfg = CONFIG) {
  const mine = [];
  const mistakes = [];
  let inBook = true;
  let before = null;
  for (let i = 0; i < game.moves.length; i++) {
    const mv = game.moves[i];
    inBook = inBook && isBookPosition(mv.fenAfter);
    if (inBook) {
      if (mv.color === color) mine.push({ accuracy: 100 });
      before = null;
      continue;
    }
    before ??= await evaluate(mv.fenBefore, SCAN.quick, engine, cache);
    const after = await evaluate(mv.fenAfter, SCAN.quick, engine, cache);
    if (mv.color === color) {
      const judge = (b, a) => winChanceLoss(
        { evalBefore: b.score, evalAfter: a.score, color, playedUci: mv.uci, bestUci: b.best }, cfg,
      );
      let loss = judge(before, after);
      if (loss > cfg.classification.inaccuracy) {
        const b = await evaluate(mv.fenBefore, SCAN.verify, engine, cache);
        const a = await evaluate(mv.fenAfter, SCAN.verify, engine, cache);
        loss = judge(b, a);
        if (loss > cfg.classification.inaccuracy && b.best) {
          const cat = classifyLoss(loss, cfg);
          const ex = explainMove(
            { move: mv, cat, evalBefore: b.score, evalAfter: a.score, bestUci: b.best, pvBefore: b.pv, pvAfter: a.pv }, cfg,
          );
          mistakes.push({
            id: `${game.id}:${mv.ply}`,
            fen: mv.fenBefore,
            ply: mv.ply,
            color,
            san: mv.san,
            uci: mv.uci,
            best: b.best,
            bestSan: uciToSan(mv.fenBefore, b.best),
            cat,
            loss: Math.round(loss * 10) / 10,
            wc: Math.round(winChance(b.score, color, cfg) * 10) / 10,
            phase: detectPhase(mv.fenBefore, cfg),
            type: ex?.type ?? 'unclassified',
            why: ex?.headline ?? '',
            reply: a.pv?.[0] ?? null, // the opponent's best answer to the mistake
            replySan: a.pv?.[0] ? uciToSan(mv.fenAfter, a.pv[0]) : null,
            lowTime: isLowTime(mv.clock, game, cfg),
          });
        }
      }
      mine.push({ accuracy: moveAccuracy(loss, cfg) });
    }
    before = after;
  }
  const r = game.result;
  const score = r === '1/2-1/2' ? 0.5 : (r === '1-0') === (color === 'w') ? 1 : 0;
  return {
    game: {
      id: game.id,
      date: (game.headers.Date || '').replace(/\./g, '-'),
      color,
      score: r === '*' ? null : score,
      opponent: color === 'w' ? game.black : game.white,
      opening: openingName(game.headers),
      type: gameType(game),
      moves: mine.length,
      accuracy: mine.length ? Math.round(sideAccuracy(mine) * 10) / 10 : null,
      mistakes: mistakes.filter((m) => m.cat === 'mistake').length,
      blunders: mistakes.filter((m) => m.cat === 'blunder').length,
      clocks: game.hasClocks,
    },
    mistakes,
  };
}

/**
 * Scan many games, one engine per lane, each lane taking a whole game at a time.
 * onGame(result, done, total) is called as each game finishes, so progress can be saved as it goes.
 */
export async function scanGames(games, me, engines, { onGame = () => {}, signal = {}, cfg = CONFIG } = {}) {
  const todo = games.filter((g) => g.valid && colorOf(g, me));
  const cache = new Map();
  let next = 0;
  let done = 0;
  let failure = null;
  const lane = async (engine) => {
    while (!failure && !signal.cancelled && next < todo.length) {
      const g = todo[next++];
      try {
        const result = await scanGame(g, colorOf(g, me), engine, cache, cfg);
        onGame(result, ++done, todo.length);
      } catch (e) {
        failure = e;
      }
    }
  };
  await Promise.all(engines.map(lane));
  if (signal.cancelled) throw new CancelledError();
  if (failure) throw failure;
  return done;
}
