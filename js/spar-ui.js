// The "Play the engine" screen: your mistake positions, played out against Stockfish.
// Two engines are used: `rival` plays at the chosen strength, `judge` rates your moves at full strength.

import { Chess } from '../vendor/chess.js/chess.js';
import { Engine } from './engine.js';
import { Judge } from './judge.js';
import { terminalScore } from './analyzer.js';
import { winChance, winChanceLoss } from './classify.js';
import { renderBoard } from './board.js';
import { attachBoard } from './board-input.js';
import { applyUci, uciToSan } from './explain.js';
import { play, soundForSan } from './sound.js';
import { SPAR, goalText, moveVerdict, resultText } from './spar.js';

const $ = (id) => document.getElementById(id);
const LEVEL_KEY = 'movecoach:spar-level:v1';
const pause = (ms) => new Promise((r) => setTimeout(r, ms));

let s = null; // the running game
let level = 'medium';
try {
  const saved = localStorage.getItem(LEVEL_KEY);
  if (Object.hasOwn(SPAR.levels, saved ?? '')) level = saved;
} catch {
  /* storage unavailable: use the default */
}

/** items: mistake records. onGrade(id, solved) is called once per position, onClose() when leaving. */
export function startSpar(items, { onGrade = () => {}, onClose = () => {} } = {}) {
  if (!items.length || s) return;
  s = { items, at: 0, onGrade, onClose, judge: null, rival: null, graded: new Set(), run: 0 };
  $('spar').hidden = false;
  document.body.classList.add('drilling');
  $('spar-level').value = level;
  begin();
  window.scrollTo(0, 0);
}

function stopEngines() {
  s.judge?.stop();
  s.rival?.cancel();
  s.judge = null;
  s.rival = null;
}

function closeSpar() {
  const { onClose } = s;
  stopEngines();
  s = null;
  $('spar').hidden = true;
  document.body.classList.remove('drilling');
  onClose();
}

/** (Re)start the current position. Everything still running for the old one is ignored via `run`. */
function begin() {
  const item = s.items[s.at];
  // starting over does not erase that you were shown something about this position
  const helped = s.item === item && (s.helped || s.phase === 'warned');
  stopEngines();
  Object.assign(s, {
    run: s.run + 1, item, chess: new Chess(item.fen), judge: new Judge(SPAR.judge),
    selected: null, hint: null, arrow: null, danger: false, last: null,
    turns: 0, helped, startWc: Number.isFinite(item.wc) ? item.wc : null, wc: Number.isFinite(item.wc) ? item.wc : null,
    phase: 'you', // you | thinking | warned | over | broken
    judged: false, msg: `In the game you played ${item.san} here. Find something better, then keep going.`, kind: '',
  });
  draw();
  rate(item.fen).catch(() => {}); // get a head start while you think; errors show up on your move
}

const rate = (fen) => s.judge.rate(fen);

const chanceOf = (score) => winChance(score, s.item.color);
const ending = () => {
  const c = s.chess;
  if (!c.isGameOver()) return null;
  return c.isCheckmate() ? (c.turn() === s.item.color ? 'loss' : 'win') : 'draw';
};
/** Win chance now; draws by repetition cannot be seen from the position alone. */
const settled = (score) => (ending() === 'draw' ? 50 : chanceOf(score));

function makeMove(m) {
  const move = s.chess.move(m);
  s.last = { from: move.from, to: move.to };
  s.selected = null;
  s.hint = null;
  s.arrow = null;
  s.danger = false;
  play(soundForSan(move.san));
  return move;
}

function broken() {
  s.phase = 'broken';
  s.kind = 'bad';
  s.msg = 'The engine stopped working. Press "Start over" to try again.';
  draw();
}

async function yourMove(from, to) {
  const { run, item } = s;
  const before = s.chess.fen();
  const first = s.chess.history().length === 0;
  const promotion = first && item.best.startsWith(from + to) && item.best[4] ? item.best[4] : 'q';
  const move = makeMove({ from, to, promotion });
  const uci = move.from + move.to + (move.promotion || '');
  s.turns++;
  s.phase = 'thinking';
  s.msg = 'Checking your move…';
  s.kind = '';
  draw();
  try {
    const was = await rate(before);
    const now = await rate(s?.run === run ? s.chess.fen() : before);
    if (s?.run !== run) return;
    s.startWc ??= chanceOf(was.score);
    s.wc = settled(now.score);
    const end = ending();
    const isBest = uci === was.best || (first && uci === item.best);
    const loss = end === 'win' || isBest ? 0
      : end === 'draw' ? Math.max(0, chanceOf(was.score) - 50)
        : winChanceLoss({ evalBefore: was.score, evalAfter: now.score, color: item.color, playedUci: uci, bestUci: was.best });
    if (end) {
      finish(end);
      return;
    }
    const v = moveVerdict({ san: move.san, loss, isBest, isGameMove: first && uci === item.uci, bestSan: was.best && uciToSan(before, was.best) });
    s.msg = v.text;
    s.kind = v.kind;
    if (v.stop) {
      s.phase = 'warned';
      if (now.best) {
        s.arrow = { from: now.best.slice(0, 2), to: now.best.slice(2, 4) };
        s.danger = true;
      }
      draw();
      return;
    }
    draw();
    await engineMove(run);
  } catch {
    if (s?.run === run) broken();
  }
}

async function engineMove(run) {
  s.phase = 'thinking';
  draw();
  const fen = s.chess.fen();
  s.rival ??= new Engine({ cleanStart: false, hashMb: 16 });
  const [r] = await Promise.all([s.rival.analyze(fen, SPAR.levels[level]), pause(450)]);
  if (s?.run !== run) return;
  const move = makeMove(applyUci(new Chess(fen), r.bestmove));
  const end = ending();
  if (end) {
    s.wc = settled(terminalScore(s.chess.fen()) ?? { cp: 0 });
    finish(end);
    return;
  }
  s.msg = `${s.msg} The engine answered ${move.san}.`;
  const reached = !s.judged && s.turns >= SPAR.moves;
  if (!reached) {
    s.phase = 'you';
    draw();
  }
  const now = await rate(s.chess.fen());
  if (s?.run !== run) return;
  if (!reached && s.phase !== 'you') return; // you have already moved on
  s.wc = chanceOf(now.score);
  if (reached) finish(null);
  else draw();
}

function finish(end) {
  const first = !s.judged;
  const r = resultText({ startWc: s.startWc ?? 50, endWc: s.wc, ending: end, helped: s.helped });
  s.phase = 'over';
  s.finished = !!end;
  s.msg = r.text;
  s.kind = r.ok ? 'ok' : 'bad';
  s.judged = true;
  if (first && !s.graded.has(s.item.id)) {
    s.graded.add(s.item.id); // starting over is practice; only the first result counts
    s.onGrade(s.item.id, r.solved);
  }
  if (end === 'win') play('win');
  else if (r.ok) play('done');
  draw();
}

function takeBack() {
  const n = s.phase === 'warned' ? 1 : 2; // your move only, or the engine's answer as well
  for (let i = 0; i < n; i++) s.chess.undo();
  s.turns--;
  s.helped = true;
  const last = s.chess.history({ verbose: true }).pop();
  Object.assign(s, {
    phase: 'you', selected: null, hint: null, arrow: null, danger: false, kind: '',
    last: last ? { from: last.from, to: last.to } : null, msg: 'Move taken back. Try something else.',
  });
  const run = s.run;
  const fen = s.chess.fen();
  draw();
  rate(fen).then((r) => {
    if (s?.run !== run || s.chess.fen() !== fen) return;
    s.wc = chanceOf(r.score);
    draw();
  }).catch(() => {});
}

async function hint() {
  const { run } = s;
  const fen = s.chess.fen();
  s.helped = true;
  try {
    const { best } = await rate(fen);
    if (s?.run !== run || s.chess.fen() !== fen || s.phase !== 'you' || !best) return;
    s.hint = best.slice(0, 2);
    s.msg = 'Try moving the highlighted piece.';
    s.kind = '';
    draw();
  } catch {
    if (s?.run === run) broken();
  }
}

/** The big button: what it does depends on where you are. */
function mainAction() {
  if (s.phase === 'warned') takeBack();
  else if (s.phase === 'over') {
    if (s.at + 1 < s.items.length) {
      s.at++;
      begin();
    } else closeSpar();
  }
}

/** After a warned move: let it stand. After the result: play on from here. */
function keepPlaying() {
  if (s.phase === 'warned') {
    const { run } = s;
    s.arrow = null;
    s.danger = false;
    s.msg = 'Playing on.';
    s.kind = '';
    engineMove(run).catch(() => { if (s?.run === run) broken(); });
    return;
  }
  s.phase = 'you';
  s.msg = 'Play on for as long as you like.';
  s.kind = '';
  draw();
}

function draw() {
  const { item, chess, phase } = s;
  renderBoard($('spar-board'), chess.fen(), {
    flipped: item.color === 'b', lastMove: s.last, arrow: s.arrow, danger: s.danger, selected: s.selected, hint: s.hint,
    targets: s.selected ? chess.moves({ square: s.selected, verbose: true }).map((m) => ({ sq: m.to, capture: !!m.captured })) : [],
  });
  $('spar-count').textContent = `${s.items.length > 1 ? `Position ${s.at + 1} of ${s.items.length} · ` : ''}from your game against ${item.opponent}`;
  $('spar-title').textContent = `You play ${item.color === 'w' ? 'White' : 'Black'}`;
  $('spar-goal').textContent = s.startWc == null ? '' : goalText(s.startWc);
  $('spar-msg').textContent = s.msg;
  $('spar-msg').className = `feedback ${s.kind}`;
  const wc = s.wc ?? 50;
  $('spar-bar').style.width = `${Math.max(2, wc)}%`;
  $('spar-bar').parentElement.classList.toggle('warn', s.startWc != null && wc < s.startWc - SPAR.allowedDrop);
  $('spar-wc').textContent = s.wc == null ? 'Your winning chances' : `Your winning chances: ${Math.round(wc)}%${s.startWc == null ? '' : ` (started at ${Math.round(s.startWc)}%)`}`;
  $('spar-turns').textContent = s.judged ? `${s.turns} move${s.turns === 1 ? '' : 's'} played` : `Your move ${Math.min(s.turns + (phase === 'you' ? 1 : 0), SPAR.moves)} of ${SPAR.moves}`;
  const main = $('spar-main');
  main.disabled = phase !== 'warned' && phase !== 'over';
  main.textContent = phase === 'warned' ? 'Take it back'
    : phase === 'over' ? (s.at + 1 < s.items.length ? 'Next position' : 'Finish')
      : phase === 'thinking' ? 'Engine is thinking…' : 'Your move';
  // these buttons stay in place and are only switched on and off, so nothing jumps around
  $('spar-hint').disabled = phase !== 'you';
  $('spar-back').disabled = !(phase === 'warned' || (phase === 'you' && s.turns > 0));
  $('spar-more').disabled = !(phase === 'warned' || (phase === 'over' && !s.finished));
}

/** What the board needs to know to let you move, or null when it is not your turn. */
function boardGame() {
  if (s?.phase !== 'you') return null;
  return {
    chess: s.chess, color: s.item.color, selected: s.selected, flipped: s.item.color === 'b', move: yourMove,
    select: (sq) => { s.selected = sq; draw(); },
  };
}

for (const [key, l] of Object.entries(SPAR.levels)) $('spar-level').append(new Option(l.label, key));
$('spar-level').addEventListener('change', () => {
  level = $('spar-level').value; // used from the engine's next move
  try {
    localStorage.setItem(LEVEL_KEY, level);
  } catch {
    /* not saved, still used now */
  }
});
attachBoard($('spar-board'), boardGame);
$('spar-main').addEventListener('click', mainAction);
$('spar-hint').addEventListener('click', hint);
$('spar-back').addEventListener('click', takeBack);
$('spar-more').addEventListener('click', keepPlaying);
$('spar-restart').addEventListener('click', begin);
$('spar-quit').addEventListener('click', closeSpar);
document.addEventListener('keydown', (ev) => {
  if (ev.key === 'Escape' && s) closeSpar();
});
