// The "My Mistakes" and "Coach" pages. Text from PGNs is only ever inserted as text nodes.

import { Chess } from '../vendor/chess.js/chess.js';
import { CONFIG } from './config.js';
import { Engine, CancelledError } from './engine.js';
import { parsePgn } from './pgn.js';
import { fetchHistory, validateUsername } from './chesscom.js';
import { renderBoard } from './board.js';
import { attachBoard } from './board-input.js';
import { engineScoreToWhite, winChance, CATEGORY_LABELS } from './classify.js';
import { terminalScore } from './analyzer.js';
import { badgeIcon } from './badges.js';
import { play, soundForSan } from './sound.js';
import { scanGames, colorOf, SCAN } from './scan.js';
import {
  loadStore, saveStore, emptyStore, addScan, grade, profile, pickSession, streak, coachReply,
  dayString, areaLabel, AREA_INFO, STORE_KEY, SESSION_SIZE, parseBackup, visibleStore,
} from './training.js';
import { chatReply } from './chat.js';
import { loadCoach, saveCoach } from './coach-game.js';
import { fillVoiceMenu, loadVoice, onVoiceChange, setVoice, speak, stopSpeaking, tryVoice, voiceLabel, voiceNote, voiceStatus } from './voice.js';
import { casual, forListening } from './voice-text.js';
import { startSpar } from './spar-ui.js';
import { openCoach } from './coach-ui.js';
import { gameType, isIncluded, excludedTypes, onTypesChange, mountTypePickers } from './types.js';

const $ = (id) => document.getElementById(id);
function h(tag, attrs = {}, ...kids) {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v == null || v === false) continue;
    if (k === 'class') e.className = v;
    else if (k.startsWith('on')) e.addEventListener(k.slice(2), v);
    else e.setAttribute(k, v === true ? '' : v);
  }
  for (const k of kids.flat()) if (k != null && k !== false) e.append(k.nodeType ? k : document.createTextNode(String(k)));
  return e;
}

let store = loadStore();
let scanning = null; // { cancelled, engines }
let filter = null; // mistake type shown in the list
let drill = null; // the running practice session
let checker = null; // engine that judges alternative answers

const view = () => visibleStore(store, excludedTypes()); // without the excluded game types
const pct = (x) => `${Math.round(x * 100)}%`;
const bar = (x) => h('span', { class: 'bar warn' }, h('span', { style: `width:${Math.max(2, Math.min(100, x * 100))}%` }));
const tile = (value, label, tone = '') => h('div', { class: `tile ${tone}` }, h('strong', {}, value), h('span', {}, label));

// ------------------------------------------------------------------ navigation
export function showView(name) {
  for (const v of ['analyze', 'mistakes', 'coach']) {
    $(`view-${v}`).hidden = v !== name;
    $(`nav-${v}`).setAttribute('aria-current', v === name ? 'page' : 'false');
  }
  if (name === 'mistakes') renderMistakes();
  if (name !== 'analyze') setTimeout(autoScan); // after the page has been drawn
  stopSpeaking();
  if (name === 'coach') {
    renderCoach();
    if (prepareVoice()) loadVoice(); // so the first answer does not have to wait
    paintVoice();
  }
  // remember the page across reloads (share links keep their own #share= address)
  if (!location.hash.startsWith('#share=')) history.replaceState(null, '', name === 'analyze' ? location.pathname + location.search : `#${name}`);
  window.scrollTo(0, 0);
  window.dispatchEvent(new CustomEvent('movecoach:view', { detail: name }));
}

// ------------------------------------------------------------------ scanning
const AUTO_SCAN_GAMES = 50;
const AUTO_SCAN_WAIT_MS = 5 * 60000;
let lastAutoScan = -Infinity;
const NO_AUTO_KEY = 'movecoach:no-auto-scan:v1'; // set when you delete your training data, so it does not come back by itself
const saved = (key) => {
  try {
    return localStorage.getItem(key) ?? '';
  } catch {
    return '';
  }
};

/** Opening My Mistakes or the coach adds your newest games without being asked (unless automatic analysis is off). */
function autoScan() {
  const user = store.user || saved('movecoach:user:v1');
  if (!user || scanning || $('scan-source').value !== 'chesscom') return;
  if (saved('movecoach:auto:v1') === 'off' || saved(NO_AUTO_KEY)) return;
  if (performance.now() - lastAutoScan < AUTO_SCAN_WAIT_MS) return;
  lastAutoScan = performance.now();
  scan(user);
  if (!$('view-coach').hidden) renderCoach(); // "I am looking through your games"
}

function startScan(ev) {
  ev.preventDefault();
  try {
    localStorage.removeItem(NO_AUTO_KEY);
  } catch {
    /* nothing stored */
  }
  scan();
}

/** Scan games. autoUser: started by the site itself for this player, so it stays quiet when there is nothing to tell. */
async function scan(autoUser = '') {
  if (scanning) return;
  const status = $('scan-status');
  const job = { cancelled: false, engines: [] };
  try {
    const source = autoUser ? 'chesscom' : $('scan-source').value;
    const app = window.__movecoach?.state ?? { games: [], focusName: '' };
    const user = autoUser ? validateUsername(autoUser) : source === 'loaded' ? ($('scan-user').value.trim() || app.focusName) : validateUsername($('scan-user').value);
    if (!user) throw new Error('Type your name exactly as it appears in the games.');
    if (store.user && store.user.toLowerCase() !== user.toLowerCase() && Object.keys(store.games).length) {
      if (!window.confirm(`Your saved training belongs to "${store.user}". Replace it with "${user}"?`)) return;
      store = emptyStore();
    }
    store.user = user;
    scanning = job;
    $('scan-go').disabled = true;
    $('scan-stop').hidden = false;
    $('scan-progress').hidden = false;
    $('scan-progress').removeAttribute('value');

    let games;
    if (source === 'loaded') games = app.games;
    else {
      const limit = autoUser ? AUTO_SCAN_GAMES : $('scan-limit').value === 'all' ? Infinity : Number($('scan-limit').value);
      const raw = await fetchHistory(
        user, limit, { isCancelled: () => job.cancelled, keep: (g) => isIncluded(gameType(g)) }, (m) => { status.textContent = autoUser ? 'Looking for new games…' : m; },
      );
      if (!autoUser) status.textContent = 'Reading games…';
      games = [];
      for (const g of raw) {
        try {
          games.push(parsePgn(g.pgn, 'chesscom').games[0]);
        } catch {
          /* unreadable game: skip it */
        }
      }
    }
    if (job.cancelled) throw new CancelledError();
    const found = games.filter((g) => g.valid && colorOf(g, user));
    // label games scanned before game types were recorded
    for (const g of found) if (store.games[g.id]) store.games[g.id].type ??= gameType(g);
    const mine = found.filter((g) => isIncluded(gameType(g)));
    if (found.length && !mine.length) throw new Error('All of those games are of types you have unticked.');
    if (!mine.length) throw new Error(source === 'loaded' ? `No loaded game has a player called "${user}". Load games on the Analyze page first.` : 'No readable games found.');
    const todo = mine.filter((g) => !store.games[g.id]);
    if (!todo.length) {
      status.textContent = autoUser ? 'Up to date with your newest games.' : `All ${mine.length} games are already scanned.`;
      saveStore(store);
      return;
    }

    const size = Math.max(1, Math.min(6, (navigator.hardwareConcurrency ?? 2) - 1, todo.length));
    job.engines = Array.from({ length: size }, () => new Engine({ cleanStart: false, hashMb: 8 }));
    const bars = $('scan-progress');
    bars.max = todo.length;
    bars.value = 0;
    status.textContent = `Starting ${size} engine${size > 1 ? 's' : ''} for ${todo.length} games…`;
    const started = performance.now();
    let unsaved = false;
    await scanGames(todo, user, job.engines, {
      signal: job,
      onGame: (result, done, total) => {
        addScan(store, result);
        if (done % 5 === 0 || done === total) unsaved = !saveStore(store);
        bars.value = done;
        const left = ((performance.now() - started) / done) * (total - done) / 1000;
        status.textContent = `Scanned ${done} of ${total} games` +
          (done < total ? ` · about ${left < 90 ? `${Math.ceil(left)}s` : `${Math.ceil(left / 60)} min`} left` : '');
        if (done % 3 === 0 || done === total) renderMistakeBody();
      },
    });
    const count = `${todo.length} ${autoUser ? 'new ' : ''}game${todo.length === 1 ? '' : 's'}`;
    status.textContent = (autoUser ? `Added ${count}.` : `Done. Scanned ${count} in ${Math.round((performance.now() - started) / 1000)}s.`) +
      (unsaved ? ' Your browser could not save the results, so they will be lost when you close the page.' : '');
    if (!autoUser) play('done');
  } catch (e) {
    status.textContent = autoUser && !job.cancelled ? '' : e instanceof CancelledError || job.cancelled ? 'Stopped. Games scanned so far are kept.' : e.message;
    // if switching players failed before anything was scanned, show the saved training again
    if (!Object.keys(store.games).length) store = loadStore();
  } finally {
    for (const e of job.engines) e.terminate();
    if (scanning === job || !scanning) {
      scanning = null;
      $('scan-go').disabled = false;
      $('scan-stop').hidden = true;
      $('scan-progress').hidden = true;
      if (Object.keys(store.games).length) saveStore(store);
      renderMistakeBody();
      if (!$('view-coach').hidden && !document.body.classList.contains('drilling')) renderCoach();
    }
  }
}

// Another tab saved newer training data: use it, or this tab would later overwrite it with its old copy.
window.addEventListener('storage', (ev) => {
  if (ev.key !== STORE_KEY || scanning || document.body.classList.contains('drilling')) return;
  store = loadStore();
  if (!$('view-mistakes').hidden) renderMistakeBody();
  if (!$('view-coach').hidden) renderCoach();
});

function stopScan() {
  if (!scanning) return;
  scanning.cancelled = true;
  for (const e of scanning.engines) e.cancel();
}

// ------------------------------------------------------------------ My Mistakes page
function renderMistakes() {
  if (!$('scan-user').value) $('scan-user').value = store.user || window.__movecoach?.state.focusName || $('username').value;
  renderMistakeBody();
}

function renderMistakeBody() {
  const box = $('mistake-body');
  box.replaceChildren();
  const shown = view();
  const p = profile(shown);
  if (!p.games) {
    box.append(h('p', { class: 'muted' }, Object.keys(store.games).length
      ? 'All your scanned games are of types you have unticked.'
      : 'Nothing scanned yet. Your common mistakes will appear here.'));
    return;
  }
  if (filter && !p.areas.some((a) => a.key === filter)) filter = null;
  box.append(
    h('div', { class: 'tiles' },
      tile(p.games, 'games scanned'),
      tile(p.blunders, 'blunders', 'red'),
      tile(p.items - p.blunders, 'mistakes', 'orange'),
      tile(p.errorsPerGame.toFixed(1), 'errors per game', 'orange'),
      tile(p.accuracy == null ? '–' : `${p.accuracy.toFixed(0)}%`, 'accuracy (quick estimate)', 'blue')),
    h('h3', {}, 'Your most common mistakes'),
    h('div', { class: 'areas' }, p.areas.map((a) =>
      h('button', {
        type: 'button', class: 'area', 'aria-pressed': String(filter === a.key),
        onclick: () => { filter = filter === a.key ? null : a.key; renderMistakeBody(); },
      },
        h('span', { class: 'area-name' }, areaLabel(a.key)),
        bar(a.share),
        h('span', { class: 'muted small' }, `${a.count} positions · ${pct(a.share)} of chances lost`)))),
  );
  if (!p.items) return;
  const list = Object.values(shown.items)
    .filter((i) => !filter || i.type === filter)
    .sort((a, b) => b.date.localeCompare(a.date) || b.loss - a.loss);
  box.append(
    h('div', { class: 'list-head' },
      h('h3', {}, filter ? areaLabel(filter) : 'All positions where you went wrong'),
      h('div', { class: 'row' },
      h('button', { type: 'button', class: 'btn primary', onclick: () => startDrill(list.map((i) => i.id).slice(0, SESSION_SIZE), 'mistakes') },
        `Practice ${Math.min(SESSION_SIZE, list.length)} of these`),
      h('button', { type: 'button', class: 'btn', onclick: () => spar(list.map((i) => i.id).slice(0, SESSION_SIZE), 'mistakes') }, 'Play them vs engine'))),
    h('ul', { class: 'game-list mistakes' }, list.slice(0, 100).map((i) =>
      h('li', { class: 'game-row' },
        badgeIcon(i.cat),
        h('span', { class: 'game-open' },
          h('span', { class: 'game-title' }, `${Number(i.fen?.split(' ')[5]) || Math.ceil(i.ply / 2)}${i.color === 'w' ? '.' : '...'} ${i.san} vs ${i.opponent}`),
          h('span', { class: 'game-sub muted' }, `${i.date || 'no date'} · ${i.phase} · ${areaLabel(i.type)}${i.box >= 3 ? ' · mastered' : ''}`)),
        h('span', { class: 'row-actions' },
          h('button', { type: 'button', class: 'btn small', onclick: () => startDrill([i.id], 'mistakes') }, 'Practice'),
          h('button', { type: 'button', class: 'btn small', onclick: () => spar([i.id], 'mistakes') }, 'Vs engine'))))),
  );
  if (list.length > 100) box.append(h('p', { class: 'muted small' }, `Showing the newest 100 of ${list.length}. All of them are used in training.`));
}

function resetTraining() {
  if (!window.confirm('Delete your scanned games, mistakes and training progress from this browser?')) return;
  stopScan();
  try {
    localStorage.removeItem(STORE_KEY);
    localStorage.setItem(NO_AUTO_KEY, '1');
  } catch {
    /* nothing stored */
  }
  store = emptyStore();
  $('scan-status').textContent = 'Training data deleted.';
  renderMistakeBody();
}

function saveBackup() {
  if (!Object.keys(store.games).length) {
    $('scan-status').textContent = 'There is nothing to back up yet.';
    return;
  }
  const url = URL.createObjectURL(new Blob([JSON.stringify(store)], { type: 'application/json' }));
  h('a', { href: url, download: `movecoach-backup-${dayString()}.json` }).click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

async function restoreBackup(ev) {
  const input = ev.target;
  const file = input.files[0];
  input.value = ''; // so the same file can be picked again
  if (!file || scanning) return;
  const status = $('scan-status');
  try {
    const restored = parseBackup(await file.text());
    if (Object.keys(store.games).length && !window.confirm(`Replace your saved training with this backup of "${restored.user}"?`)) return;
    store = restored;
    status.textContent = saveStore(store)
      ? `Restored ${Object.keys(store.games).length} games.`
      : 'Restored, but your browser could not save it.';
    $('scan-user').value = store.user;
    renderMistakeBody();
  } catch (e) {
    status.textContent = e.message;
  }
}

// ------------------------------------------------------------------ Coach page
let chat = []; // the conversation, kept while the page is open
let context = {}; // what was last talked about, for follow-up questions
let chatOwner = null;
const QUICK = ['Play a game with me', 'What should I work on?', 'Why am I losing?', 'Am I improving?', 'Show my worst blunder', 'Start training'];

const fromCoach = (answer) => ({ who: 'coach', ...answer, lines: answer.lines.filter(Boolean).map(casual) });

// ---- the coach's voice on this page (the switch and the chosen voice are shared with the game screen)
let greeted = false;

/** Use the voice chosen in the game screen. Returns whether the coach may talk. */
function prepareVoice() {
  const { voice, speaker } = loadCoach();
  setVoice(speaker);
  return voice;
}

function talk(lines) {
  greeted = true;
  stopSpeaking();
  if (prepareVoice()) speak(forListening(lines));
}

function paintVoice() {
  const { voice: on, speaker } = loadCoach();
  $('coach-speaker').value = speaker;
  $('coach-voice-note').textContent = on && voiceStatus().state === 'ready' && !voiceStatus().spare ? '' : voiceNote(on);
  $('coach-voice').textContent = voiceLabel(on);
  $('coach-voice').setAttribute('aria-pressed', String(on));
  $('coach-face').classList.toggle('speaking', voiceStatus().speaking);
}

/** Browsers allow sound only after a click, so the coach says hello on the first one you make on this page. */
function greet(ev) {
  if (ev.target.closest?.('.voice-pick')) return; // choosing a voice plays its own sample
  if (!greeted && !$('view-coach').hidden && !document.body.classList.contains('drilling')) talk(chat[chat.length - 1].lines);
}

function renderCoach() {
  const shown = view();
  const p = profile(shown);
  const today = store.days[dayString()];
  const looking = !!scanning && !p.games;
  const owner = `${store.user}|${p.games > 0}|${looking}|${[...excludedTypes()].join()}`;
  if (owner !== chatOwner) {
    chatOwner = owner;
    context = {};
    chat = [fromCoach({
      ...chatReply('hello', shown),
      lines: looking ? ['Hi! I am looking through your newest games. Give me a few seconds.'] : coachReply('hello', shown),
    })];
  }
  $('coach-tiles').replaceChildren(
    tile(streak(store), 'day streak', 'orange'),
    tile(today ? `${today.right}/${today.done}` : '0', 'solved today', 'blue'),
    tile(Object.values(shown.items).filter((i) => i.box >= 3).length, 'positions mastered'),
  );
  $('coach-start').disabled = !p.items;
  $('coach-start').onclick = () => startDrill(pickSession(view()), 'coach');
  $('coach-spar').disabled = !p.items;
  $('coach-spar').onclick = () => spar(pickSession(view()), 'coach');
  $('coach-scan').hidden = !!p.games;
  renderTrend(p.months.slice(-6));
  $('coach-plan').replaceChildren(
    ...(p.areas.length ? [h('h3', {}, 'Your training focus')] : []),
    ...p.areas.slice(0, 3).map((a, i) =>
      h('div', { class: 'plan' },
        h('div', {},
          h('strong', {}, `${i + 1}. ${areaLabel(a.key)}`),
          h('p', { class: 'muted small' }, AREA_INFO[a.key]?.tip),
          h('p', { class: 'small' }, `${a.mastered} of ${a.count} mastered` + (a.solveRate == null ? '' : ` · ${pct(a.solveRate)} solve rate`))),
        h('button', { type: 'button', class: 'btn small', onclick: () => startDrill(pickSession(view(), { area: a.key }), 'coach') }, 'Drill'))),
  );
  renderChat();
}

/** Mistakes per game for the last few months: shorter bars are better. */
function renderTrend(months) {
  const box = $('coach-trend');
  box.replaceChildren();
  if (months.length < 2) return;
  const worst = Math.max(...months.map((m) => m.errors), 0.1);
  box.append(
    h('h3', {}, 'Mistakes per game by month'),
    h('div', { class: 'trend' }, months.map((m) => h('div', { class: 'trend-col', title: `${m.games} games` },
      h('strong', {}, m.errors.toFixed(1)),
      h('span', { class: 'trend-bar', style: `height:${Math.max(4, (m.errors / worst) * 90)}px` }),
      h('span', { class: 'muted small' }, new Date(`${m.month}-15T12:00:00`).toLocaleDateString('en', { month: 'short' })),
      h('span', { class: 'muted small' }, `${m.games} game${m.games === 1 ? '' : 's'}`)))),
  );
}

function say(text) {
  const message = text.trim();
  if (!message) return;
  if (/\bplay\b.*\b(you|coach|game|chess)\b|\b(game|match) (with|against) you\b/i.test(message) && !/^(how|why|what|when)\b/i.test(message)) {
    playCoach();
    return;
  }
  const answer = chatReply(message, view(), context);
  context = { topic: answer.topic ?? context.topic };
  const said = fromCoach(answer);
  chat.push({ who: 'you', lines: [message] }, said);
  chat = chat.slice(-60);
  renderChat();
  if (answer.start) startDrill(answer.start, 'coach');
  talk(said.lines);
}

function renderChat() {
  const log = $('coach-chat');
  log.replaceChildren(...chat.map((m) => h('div', { class: `msg ${m.who}` },
    m.lines.map((l) => h('p', {}, l)),
    m.actions?.length ? h('div', { class: 'row' }, m.actions.map((a) =>
      h('button', { type: 'button', class: 'btn primary small', onclick: () => startDrill(a.ids, 'coach') }, a.label))) : null)));
  log.scrollTop = log.scrollHeight;
  // quick replies: the last answer's suggestions first, then the usual questions
  const next = chat[chat.length - 1]?.suggest ?? [];
  $('coach-ask').replaceChildren(...[...new Set([...next, ...QUICK])].slice(0, 6).map((q) =>
    h('button', { type: 'button', class: 'btn small', onclick: () => say(q) }, q)));
}

// ------------------------------------------------------------------ playing a game with the coach
function playCoach() {
  openCoach({
    store: view,
    onClose: () => showView('coach'),
    onAnalyze: (pgn, me) => {
      showView('analyze');
      window.__movecoach.analyzePgn(pgn, me);
    },
    // these positions are not part of your scanned games, so they are practised without being graded
    onPractice: (items) => startSpar(items, { onClose: () => showView('coach') }),
  });
}

// ------------------------------------------------------------------ playing against the engine
function spar(wanted, from) {
  const shown = view().items;
  startSpar(wanted.map((id) => shown[id]).filter(Boolean), {
    onGrade: (id, solved) => {
      grade(store, id, solved);
      saveStore(store);
    },
    onClose: () => showView(from),
  });
}

// ------------------------------------------------------------------ practice
function startDrill(wanted, from) {
  const shown = view().items;
  const ids = wanted.filter((id) => shown[id]); // old chat buttons may point at hidden or deleted positions
  if (!ids.length) return;
  drill = { ids, at: 0, from, right: 0 };
  $('drill').hidden = false;
  document.body.classList.add('drilling');
  loadPosition();
}

function loadPosition() {
  const item = store.items[drill.ids[drill.at]];
  Object.assign(drill, { item, fen: item.fen, selected: null, hint: null, last: null, arrow: null, shown: false, done: false, busy: false, failed: false, msg: '', kind: '' });
  renderDrill();
}

function closeDrill() {
  if (drill.failed && !drill.done) {
    grade(store, drill.item.id, false);
    saveStore(store);
  }
  const from = drill.from;
  drill = null;
  $('drill').hidden = true;
  document.body.classList.remove('drilling');
  checker?.terminate();
  checker = null;
  showView(from);
}

function renderDrill() {
  const d = drill;
  const it = d.item;
  const flipped = it.color === 'b';
  renderBoard($('drill-board'), d.fen, {
    flipped,
    lastMove: d.last,
    arrow: d.arrow,
    danger: d.shown,
    selected: d.selected,
    hint: d.hint,
    targets: d.selected ? new Chess(d.fen).moves({ square: d.selected, verbose: true }).map((m) => ({ sq: m.to, capture: !!m.captured })) : [],
  });
  const side = it.color === 'w' ? 'White' : 'Black';
  $('drill-info').replaceChildren(...[
    h('p', { class: 'muted small' }, d.ids.length > 1 ? `Position ${d.at + 1} of ${d.ids.length}` : 'Single position'),
    h('h3', {}, `${side} to move. Find a better move.`),
    h('p', {}, badgeIcon(it.cat), ` In the game you played ${it.san} (${CATEGORY_LABELS[it.cat].toLowerCase()}) against ${it.opponent}.`),
    h('p', { class: 'muted small' }, AREA_INFO[it.type]?.drill ?? ''),
    h('p', { class: `feedback ${d.kind}`, role: 'status' }, d.busy ? 'Checking your move…' : d.msg || 'Click a piece, then the square it should go to.'),
    d.done && it.why ? h('p', { class: 'small' }, h('strong', {}, `Why ${it.san} was wrong: `), it.why) : null,
    d.shown ? h('p', { class: 'small' }, `After ${it.san}, your opponent's best answer was ${it.replySan} (red arrow).`) : null,
    h('div', { class: 'row' },
      d.done ? null : h('button', { type: 'button', class: 'btn small', onclick: () => { d.hint = it.best.slice(0, 2); d.failed = true; renderDrill(); } }, 'Hint'),
      d.done ? null : h('button', { type: 'button', class: 'btn small', onclick: reveal }, 'Show answer'),
      d.done && it.reply && !d.shown ? h('button', { type: 'button', class: 'btn small', onclick: showWhy }, 'Show what went wrong') : null,
      d.done ? h('button', { type: 'button', class: 'btn primary', onclick: nextPosition }, d.at + 1 < d.ids.length ? 'Next position' : 'Finish') : null,
      h('button', { type: 'button', class: 'btn small', onclick: closeDrill }, 'Quit')),
  ].filter(Boolean)); // replaceChildren would print "null"
}

function finish(correct, message) {
  const d = drill;
  d.done = true;
  d.selected = null;
  d.hint = null;
  d.kind = correct ? 'ok' : 'bad';
  d.msg = message;
  if (correct) d.right++;
  grade(store, d.item.id, correct);
  saveStore(store);
  renderDrill();
}

function showMove(uci) {
  const c = new Chess(drill.item.fen);
  const m = c.move({ from: uci.slice(0, 2), to: uci.slice(2, 4), promotion: uci[4] });
  drill.fen = c.fen();
  drill.last = { from: m.from, to: m.to };
  play(soundForSan(m.san));
}

/** Replay the game move and point at the reply that punishes it. */
function showWhy() {
  const d = drill;
  showMove(d.item.uci);
  d.arrow = { from: d.item.reply.slice(0, 2), to: d.item.reply.slice(2, 4) };
  d.shown = true;
  renderDrill();
}

function reveal() {
  showMove(drill.item.best);
  finish(false, `The best move was ${drill.item.bestSan}. This position will come back soon.`);
}

async function attempt(from, to) {
  const d = drill;
  const it = d.item;
  const c = new Chess(it.fen);
  // promotions: use the engine's choice of piece when the squares match, otherwise a queen
  const promotion = it.best.startsWith(from + to) ? it.best[4] : 'q';
  const move = c.move({ from, to, promotion });
  const uci = from + to + (move.promotion || '');
  d.selected = null;
  d.fen = c.fen();
  d.last = { from, to };
  play(soundForSan(move.san));
  if (uci === it.best) {
    finish(!d.failed, d.failed ? `${move.san} is right. It will come back so you can solve it unaided.` : `${move.san} is the best move. Well done.`);
    return;
  }
  d.busy = true;
  d.kind = '';
  renderDrill();
  let loss = null;
  try {
    let score = terminalScore(c.fen());
    if (!score) {
      checker ??= new Engine({ cleanStart: false, hashMb: 16 });
      const r = await checker.analyze(c.fen(), SCAN.verify);
      score = engineScoreToWhite(r.score, c.turn());
    }
    loss = it.wc - winChance(score, it.color, CONFIG);
  } catch {
    /* the engine could not judge it: fall through to "not the best move" */
  }
  if (drill !== d || d.item !== it || d.done) return; // the player moved on meanwhile
  d.busy = false;
  if (loss != null && loss <= CONFIG.classification.good && uci !== it.uci) {
    finish(!d.failed, `${move.san} is also a good move. The engine's first choice was ${it.bestSan}.`);
    return;
  }
  d.failed = true;
  d.fen = it.fen;
  d.last = null;
  d.kind = 'bad';
  d.msg = uci === it.uci ? `That is what you played in the game. Try something else.` : `${move.san} is not good enough here. Try again.`;
  renderDrill();
}

/** What the board needs to know to let you move, or null while there is nothing to solve. */
function boardGame() {
  const d = drill;
  if (!d || d.done || d.busy) return null;
  return {
    chess: new Chess(d.fen), color: d.item.color, selected: d.selected, flipped: d.item.color === 'b', move: attempt,
    select: (sq) => { d.selected = sq; renderDrill(); },
  };
}

function nextPosition() {
  if (drill.at + 1 < drill.ids.length) {
    drill.at++;
    loadPosition();
    return;
  }
  const { right, ids } = drill;
  $('drill-info').replaceChildren(
    h('h3', {}, 'Session complete'),
    h('p', {}, `You solved ${right} of ${ids.length} without help.`),
    h('p', { class: 'muted' }, right === ids.length ? 'Excellent work.' : 'The ones you missed will return in your next session.'),
    h('div', { class: 'row' }, h('button', { type: 'button', class: 'btn primary', onclick: closeDrill }, 'Done')));
}

// ------------------------------------------------------------------ init
for (const v of ['analyze', 'mistakes', 'coach']) $(`nav-${v}`).addEventListener('click', () => showView(v));
$('scan-form').addEventListener('submit', startScan);
$('scan-stop').addEventListener('click', stopScan);
$('scan-reset').addEventListener('click', resetTraining);
$('backup-save').addEventListener('click', saveBackup);
$('backup-load').addEventListener('click', () => $('backup-file').click());
$('backup-file').addEventListener('change', restoreBackup);
$('scan-source').addEventListener('change', () => { $('scan-limit').disabled = $('scan-source').value === 'loaded'; });
$('coach-play').addEventListener('click', playCoach);
$('coach-voice').addEventListener('click', () => {
  const saved = loadCoach();
  saved.voice = !saved.voice;
  saveCoach(saved);
  if (saved.voice) {
    loadVoice(true);
    talk(['I will talk to you.'].map(casual));
  } else stopSpeaking();
  greeted = true;
  paintVoice();
});
fillVoiceMenu($('coach-speaker'));
function chooseVoice() {
  greeted = true;
  saveCoach({ ...loadCoach(), speaker: $('coach-speaker').value, voice: true });
  tryVoice($('coach-speaker').value);
  paintVoice();
}
$('coach-speaker').addEventListener('change', chooseVoice);
$('coach-hear').addEventListener('click', chooseVoice);
onVoiceChange(paintVoice);
document.addEventListener('click', greet);
$('coach-scan').addEventListener('click', () => showView('mistakes'));
mountTypePickers();
onTypesChange(() => {
  filter = null;
  renderMistakeBody();
});
if (location.hash === '#mistakes' || location.hash === '#coach') showView(location.hash.slice(1));
attachBoard($('drill-board'), boardGame);
document.addEventListener('keydown', (ev) => {
  if (ev.key === 'Escape' && drill) closeDrill();
});
$('coach-form').addEventListener('submit', (ev) => {
  ev.preventDefault();
  const input = $('coach-input');
  say(input.value);
  input.value = '';
});
