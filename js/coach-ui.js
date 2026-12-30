// The "Play your coach" screen: a full game with comments, questions, a voice and a review.

import { Chess } from '../vendor/chess.js/chess.js';
import { Engine } from './engine.js';
import { Judge } from './judge.js';
import { winChance, winChanceLoss, CATEGORY_LABELS } from './classify.js';
import { renderBoard } from './board.js';
import { attachBoard, castleProblem } from './board-input.js';
import { applyUci, explainMove, uciToSan, pvToSan } from './explain.js';
import { isBookPosition } from './book.js';
import { exchangeGain, loadWithTurn } from './special.js';
import { play, soundForSan } from './sound.js';
import { speak, stopSpeaking as hush, fillVoiceMenu, loadVoice, setVoice, tryVoice, onVoiceChange, voiceStatus, voiceLabel, voiceNote } from './voice.js';
import { casual, forListening } from './voice-text.js';
import { asksAboutMove, findMove, planText, whatIfText } from './coach-talk.js';
import { chatReply } from './chat.js';
import { dayString } from './training.js';
import { SPAR } from './spar.js';
import {
  LEVELS, loadCoach, saveCoach, bookMove, slipMove, judgeMove, moveComment, ownMoveComment, phaseComment, gameIntent,
  hintText, scoreText, greeting, reviewGame, practiceItems, coachPgn,
} from './coach-game.js';

const $ = (id) => document.getElementById(id);
const pause = (ms) => new Promise((r) => setTimeout(r, ms));
const START = new Chess().fen();

let coach = loadCoach();
let g = null; // everything about the open screen and the running game
let hooks = {};

/** hooks: { store(), onClose(), onAnalyze(pgn, name), onPractice(items) } */
export function openCoach(h) {
  if (g) return;
  hush();
  hooks = h;
  coach = loadCoach();
  g = { run: 0, phase: 'setup', log: [], judge: null, rival: null, chess: new Chess(), color: 'w', records: [], selected: null, arrow: null, danger: false, hint: null, last: null };
  $('cg').hidden = false;
  document.body.classList.add('drilling');
  $('cg-level').value = coach.level;
  $('cg-color').value = coach.color;
  $('cg-help').value = coach.help;
  $('cg-speaker').value = coach.speaker;
  setVoice(coach.speaker);
  if (coach.voice) loadVoice();
  paintVoice();
  say(greeting(coach, h.store()));
  if (coach.current) say(['We still have a game going. Shall we finish it?']);
  draw();
  window.scrollTo(0, 0);
}

function close() {
  const { onClose } = hooks;
  shutDown();
  onClose();
}

function shutDown() {
  stopEngines();
  hush();
  g = null;
  $('cg').hidden = true;
  document.body.classList.remove('drilling');
}

function stopEngines() {
  g.judge?.stop();
  g.rival?.cancel();
  g.judge = null;
  g.rival = null;
}

// ------------------------------------------------------------------ talking
/** Add a coach message. actions: [{ label, run }] become buttons while it is the newest message. */
function say(text, actions = []) {
  if (!text?.length) return;
  const lines = text.map(casual);
  g.log.push({ who: 'coach', lines, actions });
  if (coach.voice) speak(forListening(lines));
}

function paintVoice() {
  const { speaking } = voiceStatus();
  $('cg-voice').textContent = voiceLabel(coach.voice);
  $('cg-voice').setAttribute('aria-pressed', String(coach.voice));
  $('cg-face').classList.toggle('speaking', speaking);
  $('cg-voice-note').textContent = voiceNote(coach.voice);
}

// ------------------------------------------------------------------ the game
function reset(color, level) {
  stopEngines();
  Object.assign(g, {
    run: g.run + 1, chess: new Chess(), color, level, records: [], judge: new Judge(SPAR.judge), rival: new Engine({ cleanStart: false, hashMb: 16 }),
    selected: null, arrow: null, danger: false, hint: null, last: null, helped: false,
  });
}

function newGame() {
  hush();
  coach.level = Number($('cg-level').value);
  coach.color = $('cg-color').value;
  coach.help = $('cg-help').value;
  coach.current = null;
  const color = coach.color === 'r' ? (Math.random() < 0.5 ? 'w' : 'b') : coach.color;
  reset(color, coach.level);
  g.log = [];
  say([`You have ${color === 'w' ? 'White' : 'Black'}. ${color === 'w' ? 'Make your first move.' : 'I start.'} Good luck!`]);
  if (color === 'w') yourTurn();
  else coachTurn(g.run);
}

function continueGame() {
  hush();
  const { color, level, moves, records } = coach.current;
  reset(color, level);
  try {
    for (const san of moves) {
      const m = g.chess.move(san);
      g.last = { from: m.from, to: m.to };
    }
  } catch {
    coach.current = null;
    saveCoach(coach);
    say(['I could not restore that game, so let us start a new one.']);
    draw();
    return;
  }
  g.records = records;
  say(['Where were we? Here is our position.']);
  if (g.chess.turn() === color) yourTurn();
  else coachTurn(g.run);
}

function remember() {
  coach.current = g.chess.history().length ? { color: g.color, level: g.level, moves: g.chess.history(), records: g.records } : null;
  saveCoach(coach);
}

function yourTurn() {
  g.phase = 'you';
  draw();
  g.judge.rate(g.chess.fen()).catch(() => {}); // think ahead while you do; problems show up on your move
}

const chance = (score) => winChance(score, g.color);
function outcome() {
  const c = g.chess;
  if (!c.isGameOver()) return null;
  return c.isCheckmate() ? (c.turn() === g.color ? 'loss' : 'win') : 'draw';
}

function makeMove(m) {
  const move = g.chess.move(m);
  Object.assign(g, { last: { from: move.from, to: move.to }, selected: null, arrow: null, danger: false, hint: null });
  play(soundForSan(move.san));
  return move;
}

function broken(run) {
  if (g?.run !== run) return;
  g.phase = 'broken';
  say(['My engine stopped working. Your game is saved, so you can continue it.'], [{ label: 'Continue the game', run: continueGame }]);
  draw();
}

/** Rate a move of yours: was and now are the judge's ratings before and after it. */
function assess(fen, move, was, now, end) {
  const { color } = g;
  const uci = move.lan;
  const isBest = uci === was.best || end === 'win';
  const loss = isBest ? 0
    : end === 'draw' ? Math.max(0, chance(was.score) - 50)
      : winChanceLoss({ evalBefore: was.score, evalAfter: now.score, color, playedUci: uci, bestUci: was.best });
  const { cat, stop } = judgeMove(loss, isBest, isBookPosition(move.after));
  const ex = explainMove({
    move: { san: move.san, uci, color, from: move.from, to: move.to, captured: move.captured || null, fenBefore: fen, fenAfter: move.after },
    cat, evalBefore: was.score, evalAfter: now.score, bestUci: was.best, pvBefore: was.pv, pvAfter: now.pv,
  });
  return { uci, isBest, loss, cat, stop, ex };
}

async function yourMove(from, to) {
  const { run, judge } = g;
  hush();
  const fen = g.chess.fen();
  const move = makeMove({ from, to, promotion: 'q' });
  const after = g.chess.fen();
  g.phase = 'thinking';
  draw();
  try {
    const was = await judge.rate(fen);
    const now = await judge.rate(after);
    if (g?.run !== run) return;
    const end = outcome();
    const { uci, isBest, loss, cat, stop, ex } = assess(fen, move, was, now, end);
    const r = {
      n: g.chess.history().length, fen, san: move.san, uci, best: was.best, bestSan: was.best ? uciToSan(fen, was.best) : null,
      loss: Math.round(loss * 10) / 10, cat, stop, isBest, type: ex?.type ?? 'unclassified', why: !ex ? [] : ex.type.endsWith('-mate') ? [ex.headline, ...ex.lines] : ex.lines,
      wcBefore: Math.round(chance(was.score) * 10) / 10, gain: move.captured ? exchangeGain(new Chess(fen), move.to) : 0,
      reply: now.best,
    };
    const comment = moveComment(r, g.records, { store: hooks.store(), help: coach.help });
    g.records.push(r);
    remember();
    if (end) {
      finish(end);
      return;
    }
    if (stop && comment) {
      g.phase = 'warned';
      say(comment, [
        { label: 'Take it back', run: takeBack }, { label: 'Tell me why', run: explainLast }, { label: 'Play on', run: playOn },
      ]);
      draw();
      return;
    }
    say(comment);
    say(coach.help === 'after' ? null : phaseComment(fen, after));
    await coachTurn(run);
  } catch {
    broken(run);
  }
}

async function coachTurn(run) {
  try {
    g.phase = 'thinking';
    draw();
    const fen = g.chess.fen();
    const before = await g.judge.rate(fen);
    if (g?.run !== run) return;
    let uci = bookMove(fen) ?? slipMove(fen, g.level);
    if (!uci) uci = (await Promise.all([g.rival.analyze(fen, LEVELS[g.level - 1]), pause(400)]))[0].bestmove;
    else await pause(600);
    if (g?.run !== run) return;
    const move = makeMove(applyUci(new Chess(fen), uci));
    remember();
    const end = outcome();
    if (end) {
      finish(end);
      return;
    }
    const at = g.chess.fen();
    yourTurn();
    // the comment follows once the coach's own move has been rated; skip it if you were faster
    const now = await g.judge.rate(at);
    if (g?.run !== run || g.phase !== 'you' || g.chess.fen() !== at) return;
    const comment = ownMoveComment(at, move, { help: coach.help, swing: chance(now.score) - chance(before.score) });
    if (comment) say(comment);
    else if (coach.voice && coach.help === 'all') speak(`${move.san}.`); // like a player calling out the move
    draw();
  } catch {
    broken(run);
  }
}

function playOn() {
  if (g.phase !== 'warned') return;
  hush();
  coachTurn(g.run);
}

function takeBack() {
  if (g.phase !== 'warned' && !(g.phase === 'you' && g.records.some((r) => !r.takenBack))) {
    say(['There is nothing to take back yet.']);
    draw();
    return;
  }
  hush();
  g.chess.undo();
  if (g.phase !== 'warned') g.chess.undo(); // the coach's answer as well
  const r = [...g.records].reverse().find((x) => !x.takenBack);
  if (r) r.takenBack = true;
  g.run++; // comments still on their way belong to the old position
  const last = g.chess.history({ verbose: true }).pop();
  Object.assign(g, { last: last ? { from: last.from, to: last.to } : null, arrow: null, danger: false, hint: null, selected: null });
  say(['Taken back. Have another look.']);
  remember();
  yourTurn();
}

function finish(result, resigned = false) {
  g.run++;
  g.phase = 'over';
  const review = reviewGame(g.records, { result, level: g.level, resigned });
  g.pgn = coachPgn(g.chess.history(), { color: g.color, level: g.level, name: hooks.store().user, result, date: dayString() });
  // a game abandoned after a few moves says nothing worth remembering
  if (g.records.length >= 5) coach.games.push({ date: dayString(), result, level: g.level, moves: g.records.length, accuracy: review.accuracy, focus: review.focus });
  coach.level = review.nextLevel;
  coach.current = null;
  saveCoach(coach);
  $('cg-level').value = coach.level;
  play(result); // win, loss or draw
  const top = review.slips.slice(0, 3);
  if (top.length) {
    g.log.push({
      who: 'coach', lines: ['The moments that mattered most. Press one to see it on the board:'],
      moments: top.map((r) => ({ label: `${r.san} (${CATEGORY_LABELS[r.cat].toLowerCase()})`, run: () => showMoment(r) })), actions: [],
    });
  }
  const items = practiceItems(review.slips, g.color);
  g.endActions = [
    ...(items.length ? [{ label: 'Practice these mistakes', run: () => { shutDown(); hooks.onPractice(items); } }] : []),
    ...(g.records.length ? [{ label: 'Full analysis', run: () => { const { pgn } = g; shutDown(); hooks.onAnalyze(pgn, hooks.store().user || 'You'); } }] : []),
    { label: 'New game', run: setup },
  ];
  say(review.lines);
  draw();
}

/** After the game: show one mistake on the board with the better move. */
function showMoment(r) {
  hush();
  g.view = { fen: r.fen, arrow: r.best ? { from: r.best.slice(0, 2), to: r.best.slice(2, 4) } : null };
  say([`Here you played ${r.san}. ${r.bestSan} was better.`, ...r.why]);
  draw();
}

function setup() {
  stopEngines();
  hush();
  g.phase = 'setup';
  g.view = null;
  g.chess = new Chess();
  g.last = null;
  g.arrow = null;
  draw();
}

// ------------------------------------------------------------------ questions during a game
function explainLast() {
  hush();
  const r = g.records[g.records.length - 1];
  if (!r) say(['Make a move first, then I can tell you what I think of it.']);
  else {
    if (r.why.length) say([r.takenBack ? `About ${r.san}, which you took back:` : '', r.why.join(' '), r.stop && r.bestSan && !r.why.join(' ').includes(r.bestSan) ? `${r.bestSan} was better.` : ''].filter(Boolean), again());
    else say([r.isBest ? `${r.san} was the best move.` : r.cat === 'book' ? `${r.san} is a well-known opening move.` : `${r.san} was a fine move. ${r.bestSan} was only slightly better.`]);
    if (g.phase === 'warned' && r.reply) {
      g.arrow = { from: r.reply.slice(0, 2), to: r.reply.slice(2, 4) };
      g.danger = true;
    }
  }
  draw();
}

/** Run a question that needs the engine; the answer is dropped if the position changed meanwhile. */
async function ask(work) {
  const { run } = g;
  const fen = g.chess.fen();
  try {
    const answer = await work(fen, g.judge);
    if (g?.run !== run || g.chess.fen() !== fen) return;
    hush();
    say(answer, again());
    draw();
  } catch {
    broken(run);
  }
}

const hint = () => ask(async (fen, judge) => {
  const { best } = await judge.rate(fen);
  if (g?.chess.fen() === fen && best) g.hint = best.slice(0, 2);
  return [hintText(fen, best)];
});

const showBest = () => ask(async (fen, judge) => {
  const { best, pv } = await judge.rate(fen);
  if (!best) return ['There is no move to show here.'];
  if (g?.chess.fen() === fen) g.arrow = { from: best.slice(0, 2), to: best.slice(2, 4) };
  const line = pvToSan(fen, pv, 5);
  return [`I would play ${uciToSan(fen, best)}.`, line.length > 2 ? `It could go on ${line.slice(1).join(', ')}.` : ''].filter(Boolean);
});

const threats = () => ask(async (fen, judge) => {
  const flipped = loadWithTurn(fen, g.color === 'w' ? 'b' : 'w');
  if (!flipped) return ['You are in check, so deal with that first.'];
  if (flipped.isGameOver()) return ['I have no real threat right now.'];
  const [now, theirs] = [await judge.rate(fen), await judge.rate(flipped.fen())];
  if (!g || !theirs.best) return ['I have no real threat right now.'];
  const san = uciToSan(flipped.fen(), theirs.best);
  const cost = chance(now.score) - chance(theirs.score);
  if (cost < 8) return [`Nothing serious. If it were my turn I would play ${san}.`];
  if (g.chess.fen() === fen) {
    g.arrow = { from: theirs.best.slice(0, 2), to: theirs.best.slice(2, 4) };
    g.danger = true;
  }
  return [`Watch out for ${san}. If you do nothing about it, that would hurt.`];
});

const score = () => ask(async (fen, judge) => [scoreText(fen, g.color, chance((await judge.rate(fen)).score))]);

const plan = () => ask(async (fen, judge) => {
  const { pv } = await judge.rate(fen);
  const mine = pvToSan(fen, pv, 3).filter((_, i) => i % 2 === 0);
  return planText(fen, g.color, mine);
});

/** "What if I play Nf3?" While you decide about a mistake, this is about the position before it. */
function whatIf(found) {
  if (found.illegal) {
    const c = new Chess(g.phase === 'warned' ? g.records[g.records.length - 1].fen : g.chess.fen());
    const row = g.color === 'w' ? '1' : '8';
    const why = found.side && castleProblem(c, `e${row}`, found.side + row);
    say([why || `${found.illegal[0].toUpperCase()}${found.illegal.slice(1)} is not possible in this position.`], again());
    return;
  }
  const { move } = found;
  ask(async (now, judge) => {
    const c = new Chess(move.after);
    const end = c.isCheckmate() ? 'win' : c.isDraw() ? 'draw' : null;
    const [was, then] = [await judge.rate(move.before), await judge.rate(move.after)];
    const { isBest, cat, ex } = assess(move.before, move, was, then, end);
    if (g?.phase === 'you' && g.chess.fen() === now) {
      g.arrow = { from: move.from, to: move.to };
      g.danger = cat === 'mistake' || cat === 'blunder';
    }
    return whatIfText({ san: move.san, cat, isBest, end, replySan: then.best ? uciToSan(move.after, then.best) : null, why: ex?.lines });
  });
}

/** While you decide about a mistake, its buttons stay under the newest message. */
const again = () => (g.phase === 'warned' ? [{ label: 'Take it back', run: takeBack }, { label: 'Play on', run: playOn }] : []);

function resign() {
  if (!['you', 'warned', 'thinking'].includes(g.phase)) return;
  hush();
  finish('loss', true);
}

function onMessage(text) {
  const message = text.trim();
  if (!message) return;
  hush();
  g.log.push({ who: 'you', lines: [message] });
  const playing = g.phase === 'you' || g.phase === 'warned';
  const intent = gameIntent(message);
  const thinkingAbout = playing && !['threat', 'takeback', 'resign', 'new'].includes(intent) && asksAboutMove(message)
    ? findMove(message, g.phase === 'warned' ? g.records[g.records.length - 1].fen : g.chess.fen()) : null;
  if (thinkingAbout) whatIf(thinkingAbout);
  else if (intent === 'repeat') {
    const last = g.log.findLast((m) => m.who === 'coach');
    say(last ? last.lines : ['I have not said anything yet.'], again());
  } else if (intent === 'new' && !['you', 'warned', 'thinking'].includes(g.phase)) setup();
  else if (intent === 'new') say(['Finish or resign this game first, then we start a new one.']);
  else if (intent === 'why' && g.records.length) explainLast();
  else if (intent === 'takeback' && playing) takeBack();
  else if (intent === 'resign' && (playing || g.phase === 'thinking')) resign();
  else if (intent && g.phase === 'thinking') say(['One moment, I am thinking. Ask me again when it is your turn.']);
  else if (intent && intent !== 'plan' && g.phase === 'warned') explainLast();
  else if (intent && g.phase === 'warned') say(['Decide about this move first. Take it back, or play on.'], again());
  else if (intent === 'plan' && playing) plan();
  else if (intent === 'hint' && playing) hint();
  else if (intent === 'best' && playing) showBest();
  else if (intent === 'threat' && playing) threats();
  else if (intent === 'score' && playing) score();
  else if (intent && intent !== 'why') say(['Start a game first, then I can help you with that.']);
  else {
    const a = chatReply(message, hooks.store(), g.context ?? {});
    g.context = { topic: a.topic ?? g.context?.topic };
    // drills cannot start in the middle of a game
    say(a.start ? ['Let us finish here first. You can start drills from the Coach page.'] : a.lines.filter((l) => l !== 'Want to practice them?'));
  }
  draw();
}

// ------------------------------------------------------------------ drawing
function button(a, cls = 'btn small') {
  const b = document.createElement('button');
  b.type = 'button';
  b.className = cls;
  b.textContent = a.label;
  b.addEventListener('click', a.run);
  return b;
}

function draw() {
  if (!g) return;
  const view = g.phase === 'over' && g.view;
  const mine = g.phase === 'setup' ? ($('cg-color').value === 'b' ? 'b' : 'w') : g.color;
  renderBoard($('cg-board'), view ? view.fen : g.phase === 'setup' ? START : g.chess.fen(), {
    flipped: mine === 'b', lastMove: view ? null : g.last, arrow: view ? view.arrow : g.arrow, better: !!view, danger: g.danger && !view,
    selected: g.selected, hint: g.hint,
    targets: g.selected ? g.chess.moves({ square: g.selected, verbose: true }).map((m) => ({ sq: m.to, capture: !!m.captured })) : [],
  });
  const setupNow = g.phase === 'setup';
  $('cg-setup').hidden = !setupNow;
  $('cg-continue').hidden = !coach.current;
  $('cg-tools').hidden = setupNow;
  $('cg-status').textContent = {
    setup: 'Set up your game', you: 'Your move', thinking: 'Coach is thinking…', warned: 'Your choice', over: 'Game over', broken: 'Paused',
  }[g.phase];
  $('cg-sub').textContent = setupNow ? '' : `Level ${g.level}, ${LEVELS[g.level - 1].name.toLowerCase()}`;
  for (const id of ['cg-hint', 'cg-threat', 'cg-score']) $(id).disabled = g.phase !== 'you';
  $('cg-back').disabled = !(g.phase === 'warned' || (g.phase === 'you' && g.records.some((r) => !r.takenBack)));
  $('cg-quit').textContent = coach.current ? 'Leave (game is saved)' : 'Leave';
  $('cg-resign').disabled = !['you', 'warned', 'thinking'].includes(g.phase);

  const log = $('cg-chat');
  log.replaceChildren(...g.log.slice(-60).map((m, i, all) => {
    const box = document.createElement('div');
    box.className = `msg ${m.who}`;
    for (const l of m.lines) {
      const p = document.createElement('p');
      p.textContent = l; // text only, never HTML
      box.append(p);
    }
    const buttons = [...(m.moments ?? []).map((a) => button(a)), ...(i === all.length - 1 ? (g.phase === 'over' ? g.endActions : m.actions) ?? [] : []).map((a, k) => button(a, k ? 'btn small' : 'btn primary small'))];
    if (buttons.length) {
      const row = document.createElement('div');
      row.className = 'row';
      row.append(...buttons);
      box.append(row);
    }
    return box;
  }));
  log.scrollTop = log.scrollHeight;
}

/** What the board needs to know to let you move, or null when it is not your turn. */
function boardGame() {
  if (g?.phase !== 'you') return null;
  return {
    chess: g.chess, color: g.color, selected: g.selected, flipped: g.color === 'b', move: yourMove,
    select: (sq) => { g.selected = sq; draw(); },
    blocked: (why) => { hush(); say([why]); },
  };
}

LEVELS.forEach((l, i) => $('cg-level').append(new Option(`${i + 1} – ${l.name}`, i + 1)));
attachBoard($('cg-board'), boardGame);
$('cg-start').addEventListener('click', newGame);
$('cg-continue').addEventListener('click', continueGame);
$('cg-color').addEventListener('change', draw);
$('cg-hint').addEventListener('click', hint);
$('cg-threat').addEventListener('click', threats);
$('cg-score').addEventListener('click', score);
$('cg-back').addEventListener('click', takeBack);
$('cg-resign').addEventListener('click', resign);
$('cg-quit').addEventListener('click', close);
$('cg-voice').addEventListener('click', () => {
  coach.voice = !coach.voice;
  saveCoach(coach);
  if (coach.voice) {
    loadVoice(true);
    speak('I will talk to you.');
  } else hush();
  paintVoice();
});
fillVoiceMenu($('cg-speaker'));
$('cg-speaker').addEventListener('change', () => {
  coach.speaker = $('cg-speaker').value;
  coach.voice = true;
  saveCoach(coach);
  tryVoice(coach.speaker);
  paintVoice();
});
onVoiceChange(() => { if (g) paintVoice(); });
$('cg-form').addEventListener('submit', (ev) => {
  ev.preventDefault();
  onMessage($('cg-input').value);
  $('cg-input').value = '';
});
window.addEventListener('pagehide', hush);
