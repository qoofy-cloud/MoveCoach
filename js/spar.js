// Playing a mistake out against the engine: the rules, without any page code.

import { CONFIG } from './config.js';

export const SPAR = {
  moves: 8, // your moves until the result is judged (you can play on after that)
  allowedDrop: 10, // win-chance points you may lose overall and still pass
  warnLoss: CONFIG.classification.inaccuracy, // one move losing more than this is stopped and explained
  judge: { depth: 14, movetimeMs: 700 },
  // `skill` is Stockfish's own "Skill Level" (0-20); 20 is full strength
  levels: {
    easy: { label: 'Easy', skill: 2, depth: 6, movetimeMs: 200 },
    medium: { label: 'Medium', skill: 9, depth: 10, movetimeMs: 300 },
    strong: { label: 'Strong', skill: 20, depth: 14, movetimeMs: 600 },
  },
};

/** What to aim for, from your win chance (0-100) at the start. */
export function goalText(wc) {
  if (wc >= 70) return 'You are winning. Keep it that way.';
  if (wc >= 40) return 'The game is balanced. Do not let it slip.';
  return 'You are worse here. Defend and hold on.';
}

/** Did you keep your position? */
export const passed = (startWc, endWc) => endWc >= startWc - SPAR.allowedDrop;

/**
 * What to say about one of your moves.
 * loss: win-chance points given up; isBest: the engine's own choice; isGameMove: the mistake from the game.
 */
export function moveVerdict({ san, loss, isBest, isGameMove, bestSan }) {
  const stop = loss > SPAR.warnLoss;
  if (stop) {
    return {
      stop, kind: 'bad',
      text: isGameMove ? `${san} is the mistake from your game. The arrow shows the answer to it.` : `${san} gives away too much. The arrow shows why.`,
    };
  }
  if (isBest) return { stop, kind: 'ok', text: `${san} is the best move.` };
  if (loss <= CONFIG.classification.good) return { stop, kind: 'ok', text: `${san} is a good move.` };
  return { stop, kind: '', text: `${san} is playable${bestSan ? `, but ${bestSan} was better` : ''}.` };
}

/** The closing message once the game or the set number of moves is over. */
export function resultText({ startWc, endWc, ending, helped }) {
  const ok = passed(startWc, endWc);
  const head = ending === 'win' ? 'Checkmate, you won!'
    : ending === 'loss' ? 'Checkmate. The engine won this one.'
      : ending === 'draw' ? (ok ? 'Draw. You held the position.' : 'Draw, but you started with more than that.')
        : ok ? 'Well played. You kept your position.' : 'Your position got worse than where you started.';
  const tail = !ok ? 'Try it again.' : helped ? 'It will come back so you can do it without help.' : '';
  return { ok, solved: ok && !helped, text: [head, tail].filter(Boolean).join(' ') };
}
