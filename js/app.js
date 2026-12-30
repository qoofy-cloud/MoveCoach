// MoveCoach UI wiring. All user-visible text is inserted with textContent / DOM nodes (never innerHTML)
// because names and comments inside PGN files are untrusted input.

import { CONFIG } from './config.js';
import { parsePgn, PgnError } from './pgn.js';
import { ApiError, fetchHistory, fetchMonths, monthsBack, parseMonthValue, validateUsername } from './chesscom.js';
import { EnginePool, CancelledError } from './engine.js';
import { analyzeGame } from './analyzer.js';
import { resultCache, cacheKey } from './cache.js';
import { encodeShare, decodeShare, gameToPgn, shareCodeFromHash } from './share.js';
import { renderBoard } from './board.js';
import { buildOpenings, buildReport, buildTrend, pickFocus } from './report.js';
import { gameSubtitle, prettyOpening, sideOf } from './gameinfo.js';
import { Chess } from '../vendor/chess.js/chess.js';
import { loadVoice, onVoiceChange, setVoice, speak, stopSpeaking, voiceStatus } from './voice.js';
import { loadCoach } from './coach-game.js';
import { CERTAINTY_TEXT, MISTAKE_TYPE_LABELS } from './explain.js';
import { CATEGORY_LABELS, formatScore } from './classify.js';
import { badgeIcon } from './badges.js';
import { estimateRating } from './special.js';
import { SAMPLE_GAMES_PGN } from './sample.js';
import { play, soundForSan, soundUrl, SOUNDS } from './sound.js';
import { gameType, isIncluded, onTypesChange } from './types.js';
import { bookmarkCode, isGameHash, isLocalHost, isNewer, isWanted, wantedFromHash } from './quick.js';

const $ = (id) => document.getElementById(id);

/** Tiny DOM builder: h('div', {class:'x'}, 'text', childNode, ...) */
function h(tag, attrs = {}, ...kids) {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v == null || v === false) continue;
    if (k === 'class') e.className = v;
    else if (k.startsWith('on')) e.addEventListener(k.slice(2), v);
    else e.setAttribute(k, v === true ? '' : v);
  }
  for (const k of kids.flat()) {
    if (k == null || k === false) continue;
    e.append(k.nodeType ? k : document.createTextNode(String(k)));
  }
  return e;
}

const state = {
  games: [], // parsed game objects (valid and invalid)
  selected: new Set(),
  results: new Map(), // game id -> analysis result
  previews: new Map(), // game id -> shallow first result, shown until the real one is ready
  currentId: null,
  ply: 0,
  line: null, // moves being played out on the board: { steps, at }
  peek: false, // showing the better move on the board as it was before the played move
  flipped: false,
  running: false,
  auto: false, // the running analysis was started by the site itself, so anything you do comes first
  autoPaused: false, // it was stopped because another page was opened
  runPromise: null,
  loadId: 0, // goes up with every load, so an outdated download is dropped
  wanted: null, // the game the bookmark asked for, until it is found
  wantedId: null, // its id in the list; shown even if its type is unticked
  cancelled: false,
  focusName: '',
  latestFor: '', // username whose latest games are loaded
  pick: 5, // how many of the newest games are ticked after loading
};

const engine = new EnginePool(EnginePool.defaultSize());

// ------------------------------------------------------------------ messages
function setStatus(msg) {
  $('load-status').textContent = msg || '';
}
function setError(msg) {
  const e = $('load-error');
  e.hidden = !msg;
  e.textContent = msg || '';
}

// ------------------------------------------------------------------ tabs
function initTabs() {
  const show = (which) => {
    const chess = which === 'chesscom';
    $('tab-chesscom').classList.toggle('active', chess);
    $('tab-pgn').classList.toggle('active', !chess);
    $('tab-chesscom').setAttribute('aria-selected', chess);
    $('tab-pgn').setAttribute('aria-selected', !chess);
    $('form-chesscom').hidden = !chess;
    $('form-pgn').hidden = chess;
    setError('');
    setStatus('');
  };
  $('tab-chesscom').addEventListener('click', () => show('chesscom'));
  $('tab-pgn').addEventListener('click', () => show('pgn'));
}

function defaultMonthValue() {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
}

// ------------------------------------------------------------------ loading games
const USER_KEY = 'movecoach:user:v1';
const LATEST_GAMES = 50;
const rememberedUser = () => {
  try {
    return localStorage.getItem(USER_KEY) || '';
  } catch {
    return '';
  }
};

/** The newest games of the ticked types, without having to pick a month. */
async function fetchLatest(username) {
  const games = await fetchHistory(
    username, LATEST_GAMES, { maxMonths: 6, cache: 'no-cache', keep: (g) => isIncluded(gameType(g)) }, setStatus,
  );
  return { games, skipped: 0 };
}

const BUSY = 'An analysis is still running. Wait for it to finish or cancel it, then load other games.';

/** Chess.com's game list as parsed games, plus how many could not be read. */
function readGames(raw) {
  const games = [];
  let unreadable = 0;
  for (const g of raw) {
    try {
      const parsed = parsePgn(g.pgn, 'chesscom').games[0];
      if (!parsed.valid) throw new PgnError(parsed.error);
      parsed.meta = g;
      games.push(parsed);
    } catch {
      unreadable++;
    }
  }
  return { games, unreadable };
}

/**
 * Find the game the bookmark asked for when it is not among the newest ones: wait for it if it only just
 * ended, otherwise look further back. Returns null if it cannot be found (or `alive` says to stop).
 */
async function findWanted(username, wanted, have, alive) {
  const { waitTries, waitMs, searchMonths } = CONFIG.api;
  const keep = (g) => isWanted(g.url, wanted);
  const look = async (maxMonths) =>
    (await fetchHistory(username, 1, { maxMonths, cache: 'no-cache', keep, isCancelled: () => !alive() })).find(keep) ?? null;
  if (!isNewer(wanted, have.map((g) => g.url))) {
    setStatus('Looking for that game among your older games…');
    return look(searchMonths);
  }
  for (let i = 0; i < waitTries; i++) {
    setStatus('Chess.com has not published that game yet. It opens here by itself as soon as it is there…');
    await new Promise((r) => setTimeout(r, waitMs));
    if (!alive()) return null;
    try {
      const hit = await look(1);
      if (hit) return hit;
    } catch (e) {
      if (!(e instanceof ApiError)) throw e; // a failed request: try again next time
    }
  }
  return null;
}

/** The bookmark's request is done (or given up): forget it, so a reload shows the newest game again. */
function forgetWanted() {
  state.wanted = null;
  if (isGameHash(location.hash)) history.replaceState(null, '', location.pathname + location.search);
}

/**
 * Back on this tab after playing: add the games that ended meanwhile and analyze them. The newest one opens
 * by itself only if you were looking at the newest one before.
 */
let lastCheck = 0;
async function checkForNewGames() {
  const idle = () => !document.hidden && state.latestFor && !state.wanted && !locked() && autoOn() && !$('view-analyze').hidden;
  if (!idle() || Date.now() - lastCheck < CONFIG.api.recheckMs) return;
  lastCheck = Date.now();
  const id = state.loadId;
  let raw;
  try {
    raw = await fetchHistory(state.latestFor, Infinity, { maxMonths: 1, cache: 'no-cache' });
  } catch {
    return; // no connection: try again next time
  }
  const newest = Math.max(0, ...state.games.map((g) => g.meta?.endTime ?? 0));
  const fresh = readGames(raw.filter((g) => g.endTime > newest)).games;
  if (!fresh.length || id !== state.loadId) return;
  while (autoActive()) await stopAuto();
  if (!idle() || id !== state.loadId) return;
  const follow = state.currentId === shownGames().find((g) => g.valid)?.id;
  state.games = [...fresh, ...state.games];
  selectNewest();
  renderGameList();
  setStatus(`${fresh.length} new game${fresh.length === 1 ? '' : 's'} found.`);
  if (follow && isIncluded(gameType(fresh[0]))) state.currentId = null;
  startAuto({ open: !state.currentId, scroll: false });
}

/** Something else was opened: a download or a wait for a game that is still going on no longer matters. */
function dropLoading() {
  state.loadId++;
  if (state.wanted) {
    forgetWanted();
    setStatus('');
  }
}

/** `follow`: scroll to the analysis once it is ready, unless you started doing something else. */
async function onFetch(ev, { scroll = true, follow = true } = {}) {
  ev?.preventDefault();
  setError('');
  while (autoActive()) await stopAuto();
  if (state.running) {
    setError(BUSY);
    return;
  }
  const btn = $('fetch-btn');
  const id = ++state.loadId;
  const alive = () => id === state.loadId;
  const wanted = state.wanted;
  touched = false;
  lastCheck = Date.now();
  try {
    const username = validateUsername($('username').value);
    const latest = !!wanted || $('when').value === 'latest';
    const { year, month } = parseMonthValue($('month').value);
    const extra = Math.min(CONFIG.api.maxExtraMonths, Number($('extra-months').value) || 0);
    btn.disabled = true;
    const { games: raw, skipped } = latest
      ? await fetchLatest(username)
      : await fetchMonths(username, monthsBack(year, month, extra), {}, setStatus);
    if (!alive()) return;
    setStatus('');
    const { games, unreadable } = readGames(raw);
    if (!games.length) throw new ApiError('no_games', 'Chess.com returned games, but none could be read as standard chess.');
    while (autoActive()) await stopAuto();
    if (state.running) throw new PgnError(BUSY); // an analysis was started during the download
    state.focusName = username;
    const notes = [];
    if (skipped) notes.push(`${skipped} entr${skipped === 1 ? 'y was' : 'ies were'} skipped (variants or missing PGN)`);
    if (unreadable) notes.push(`${unreadable} game${unreadable === 1 ? '' : 's'} could not be read`);
    const auto = autoOn() || !!wanted;
    setGames(games, notes.join('; '), { scroll: scroll && !auto, show: !auto });
    state.latestFor = latest ? username : '';
    try {
      localStorage.setItem(USER_KEY, username);
    } catch {
      /* private mode: the name is not remembered */
    }
    let first = null;
    if (wanted) {
      first = games.find((g) => isWanted(g.meta.url, wanted)) ?? null;
      if (!first && wanted.kind !== 'computer') {
        const hit = await findWanted(username, wanted, raw, alive);
        if (!alive()) return;
        first = hit && readGames([hit]).games[0];
        if (first) {
          games.push(first);
          games.sort((a, b) => (b.meta.endTime ?? 0) - (a.meta.endTime ?? 0));
          setGames(games, notes.join('; '), { scroll: false, show: false });
          state.latestFor = username;
        }
      }
      forgetWanted();
      if (first) state.wantedId = first.id;
      else {
        setError(wanted.kind === 'computer'
          ? 'Chess.com does not publish games against bots. Copy that game\'s PGN on Chess.com and use "Paste a game" here.'
          : `That game could not be found among the games of ${username}. If it only just ended, try again in a few minutes. For someone else's game, copy its PGN and use "Paste a game".`);
      }
    }
    setStatus(`Loaded ${games.length} game${games.length === 1 ? '' : 's'} for ${username}.`);
    if (auto) startAuto({ first, scroll: follow });
  } catch (e) {
    if (!alive()) return;
    setStatus('');
    if (e instanceof ApiError || e instanceof PgnError) setError(e.message);
    else setError(`Something went wrong: ${e.message}`);
  } finally {
    btn.disabled = false;
  }
}

async function loadPgnText(text) {
  setError('');
  while (autoActive()) await stopAuto();
  if (state.running) {
    setError(BUSY);
    return;
  }
  dropLoading();
  try {
    const { games, errors } = parsePgn(text);
    state.focusName = $('focus-name').value.trim();
    const warn = errors.length
      ? `${errors.length} of ${games.length} games could not be read and are marked below. First problem: ${errors[0].message}`
      : '';
    setGames(games, warn);
    setStatus(`Loaded ${games.filter((g) => g.valid).length} game(s).`);
  } catch (e) {
    setStatus('');
    setError(e instanceof PgnError ? e.message : `Could not read the PGN: ${e.message}`);
  }
}

/** Games of the ticked types. A single game (a share link, one pasted game) is never hidden. */
const shownGames = () => (state.games.length > 1 ? state.games.filter((g) => g.id === state.wantedId || isIncluded(gameType(g))) : state.games);

/** Tick the newest games: `state.pick` is a number or 'all' (Chess.com games are listed newest first). */
function selectNewest() {
  const valid = shownGames().filter((g) => g.valid);
  state.selected = new Set(valid.slice(0, state.pick === 'all' ? valid.length : state.pick).map((g) => g.id));
}

/** Highlight the quick-pick button that matches what is ticked, if any. */
function paintCountButtons() {
  const valid = shownGames().filter((g) => g.valid);
  const matches = (n) => state.selected.size === n && valid.slice(0, n).every((g) => state.selected.has(g.id));
  for (const b of document.querySelectorAll('.count-pick button')) {
    const want = b.dataset.count === 'all' ? valid.length : Number(b.dataset.count);
    const on = b.dataset.count === String(state.pick) && matches(Math.min(want, valid.length));
    b.setAttribute('aria-pressed', String(on));
    b.disabled = locked();
  }
}

/** `show`: open the first game that already has a saved result. */
function setGames(games, warning, { scroll = true, show = true } = {}) {
  if (state.running) return;
  state.latestFor = '';
  $('progress-text').textContent = ''; // "Done" was about the games before these
  $('progress-wrap').hidden = true;
  document.body.classList.add('loaded');
  state.games = games;
  state.results = new Map();
  state.previews = new Map();
  state.wantedId = null;
  state.autoPaused = false;
  state.currentId = null;
  selectNewest();
  // restore cached results
  const preset = $('preset').value;
  for (const g of games) {
    if (!g.valid) continue;
    const hit = resultCache.get(cacheKey(g, preset));
    if (hit) state.results.set(g.id, hit);
  }
  $('games').hidden = false;
  $('games-warning').hidden = !warning;
  $('games-warning').textContent = warning || '';
  renderGameList();
  $('review').hidden = true;
  $('report').hidden = true;
  const first = show && games.find((g) => state.results.has(g.id));
  if (first) showGame(first.id, { scroll: false });
  refreshReport();
  if (scroll) scrollToSection('games');
}

// ------------------------------------------------------------------ game list
function gameTitle(g) {
  return `${g.white} vs ${g.black}`;
}
/** "Won" / "Lost" for the player whose games these are, or who won if that is unknown. */
function outcomeLabel(g, me) {
  if (g.result === '1/2-1/2') return h('span', { class: 'outcome draw' }, 'Draw');
  const winner = g.result === '1-0' ? 'white' : g.result === '0-1' ? 'black' : null;
  if (!winner) return null; // unfinished or unknown result
  const isWhite = g.white.toLowerCase() === me;
  const isBlack = g.black.toLowerCase() === me;
  // Player unknown (e.g. pasted PGN without a name): show the result from Black's side, so "White won" reads "Lost".
  const won = isWhite === isBlack ? winner === 'black' : (winner === 'white') === isWhite;
  return h('span', { class: `outcome ${won ? 'won' : 'lost'}` }, won ? 'Won' : 'Lost');
}

function renderGameList() {
  const me = focusLower();
  const ul = $('game-list');
  const at = ul.scrollTop; // redrawing must not throw the list back to the top
  ul.replaceChildren();
  const shown = shownGames();
  const hidden = state.games.length - shown.length;
  if (hidden) ul.append(h('li', { class: 'note muted small' }, `${hidden} game${hidden === 1 ? '' : 's'} hidden by the tick boxes above.`));
  for (const g of shown) {
    const res = state.results.get(g.id);
    const early = !res && state.previews.has(g.id);
    const cb = h('input', {
      type: 'checkbox', 'aria-label': `Select ${gameTitle(g)}`,
      ...(g.valid ? {} : { disabled: true }),
    });
    cb.checked = state.selected.has(g.id);
    cb.disabled = !g.valid || locked();
    cb.addEventListener('change', () => {
      if (cb.checked) state.selected.add(g.id);
      else state.selected.delete(g.id);
      updateAnalyzeButton();
    });
    const open = h('button', {
      class: 'game-open', type: 'button', disabled: g.valid && (res || early || !locked()) ? null : true,
      onclick: () => openGame(g),
    },
      h('span', { class: 'game-title' }, g.valid ? outcomeLabel(g, me) : null, playersLabel(g, me)),
      h('span', { class: 'game-sub muted' }, g.valid ? gameSubtitle(g) : `Cannot analyze: ${g.error}`));
    const status = res
      ? h('span', { class: 'chip ok' },
        accuracyLabel(g, res, me), g.id === state.currentId ? ' · viewing' : ' · view ›')
      : early && state.running
        ? h('span', { class: 'chip' }, 'Checking deeper…')
      : g.valid
        ? h('button', { type: 'button', class: 'btn small', disabled: locked(), onclick: () => openGame(g) }, 'Analyze')
        : h('span', { class: 'chip bad' }, 'invalid');
    ul.append(h('li', { class: 'game-row' + (g.id === state.currentId ? ' current' : '') }, cb, open, status));
  }
  ul.scrollTop = at;
  updateAnalyzeButton();
  renderGameSwitch(me);
}

/** "vs Opponent (1200)" with your colour in front; both names when it is not known which player you are. */
function playersLabel(g, me) {
  const mine = sideOf(g, me);
  if (!mine) return gameTitle(g);
  const elo = g.headers[mine === 'w' ? 'BlackElo' : 'WhiteElo'];
  return [
    h('span', { class: `dot ${mine === 'w' ? 'white' : 'black'}`, title: `You played ${mine === 'w' ? 'White' : 'Black'}` }),
    `vs ${mine === 'w' ? g.black : g.white}`,
    /^\d{3,4}$/.test(elo ?? '') ? h('span', { class: 'elo muted' }, ` (${elo})`) : null,
  ];
}

function accuracyLabel(g, res, me) {
  const mine = sideOf(g, me);
  const show = (c) => res.accuracy[c]?.toFixed(0) ?? '–';
  return mine ? `Accuracy ${show(mine)}` : `Accuracy ${show('w')} / ${show('b')}`;
}

/** Previous / Next buttons in the review panel to cycle through the analyzed games. */
function renderGameSwitch(me) {
  const nav = $('game-switch');
  const done = shownGames().filter((g) => g.valid && resultFor(g.id));
  nav.hidden = done.length < 2;
  nav.replaceChildren();
  if (done.length < 2) return;
  const at = Math.max(0, done.findIndex((g) => g.id === state.currentId));
  const step = (d) => showGame(done[(at + d + done.length) % done.length].id, { scroll: false });
  const g = done[at];
  const white = g.white.toLowerCase() === me;
  const black = g.black.toLowerCase() === me;
  const label = white || black ? `vs ${white ? g.black : g.white}` : `${g.white} – ${g.black}`;
  nav.append(
    h('button', { type: 'button', class: 'btn', onclick: () => step(-1) }, '‹ Previous game'),
    h('span', { class: 'game-switch-label', 'aria-live': 'polite' },
      h('strong', {}, `Game ${at + 1} of ${done.length}`), outcomeLabel(g, me), h('span', { class: 'game-tab-name' }, label)),
    h('button', { type: 'button', class: 'btn', onclick: () => step(1) }, 'Next game ›'));
}
function updateAnalyzeButton() {
  paintCountButtons();
  const n = shownGames().filter((g) => g.valid && state.selected.has(g.id)).length;
  $('analyze').disabled = locked() || n === 0;
  $('analyze').textContent = n ? `Analyze ${n} selected game${n === 1 ? '' : 's'}` : 'Analyze selected';
}

// ------------------------------------------------------------------ analysis run
function initPresets() {
  const sel = $('preset');
  for (const [key, p] of Object.entries(CONFIG.depthPresets)) {
    sel.append(h('option', { value: key }, `${p.label} (depth ${p.depth})`));
  }
  sel.value = CONFIG.defaultPreset;
  const saved = readSetting(DEPTH_KEY);
  if (CONFIG.depthPresets[saved]) sel.value = saved;
  const help = () => {
    const p = CONFIG.depthPresets[sel.value];
    $('preset-help').textContent =
      `Depth ${p.depth}, at most ${(p.movetimeMs / 1000).toFixed(1)} s per position. Deeper analysis is more reliable but slower; all of it runs on your device.`;
  };
  sel.addEventListener('change', async (ev) => {
    help();
    if (ev.isTrusted) saveSetting(DEPTH_KEY, sel.value); // not when a shared link sets it
    const resume = autoActive();
    while (autoActive()) await stopAuto();
    state.previews.clear();
    // re-check cache for the newly chosen depth
    for (const g of state.games) {
      state.results.delete(g.id);
      if (!g.valid) continue;
      const hit = resultCache.get(cacheKey(g, sel.value));
      if (hit) state.results.set(g.id, hit);
    }
    renderGameList();
    if (state.currentId && !state.results.has(state.currentId)) {
      state.currentId = null;
      $('review').hidden = true;
    } else if (state.currentId) renderReview();
    refreshReport();
    if (resume) startAuto({ scroll: false });
  });
  help();
}

const resultFor = (id) => state.results.get(id) ?? state.previews.get(id);
const autoActive = () => state.running && state.auto;
/** An analysis you started yourself blocks other work; one the site started steps aside instead. */
const locked = () => state.running && !state.auto;

const AUTO_KEY = 'movecoach:auto:v1';
const DEPTH_KEY = 'movecoach:depth:v1';
const ALOUD_KEY = 'movecoach:aloud:v1';
function readSetting(key) {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}
function saveSetting(key, value) {
  try {
    localStorage.setItem(key, value);
  } catch {
    /* private mode: the choice lasts until the page is closed */
  }
}
const autoOn = () => $('auto-run').checked;

let touched = false; // you clicked, typed or scrolled since the games were requested

/** Analyze the newest games without being asked, `first` before all others. */
function startAuto({ first = null, open = true, scroll = true } = {}) {
  state.autoPaused = false;
  const newest = autoOn() ? shownGames().filter((g) => g.valid).slice(0, CONFIG.analysis.autoGames) : [];
  const wanted = first ?? state.games.find((g) => g.id === state.wantedId);
  const queue = [...new Set([wanted, ...newest].filter(Boolean))];
  if (!queue.length) return;
  if (open && !state.currentId && state.results.has(queue[0].id)) showGame(queue[0].id, { scroll: scroll && !touched });
  const todo = queue.filter((g) => !state.results.has(g.id));
  if (!todo.length) return;
  if ($('view-analyze').hidden) state.autoPaused = true; // carries on when the Analyze page is opened
  else runAnalysis(todo, { auto: true, open, scroll });
}

/**
 * Stop an analysis the site started by itself. Resolves once the engines are free.
 * Call it as `while (autoActive()) await stopAuto();`, because another action may have restarted it meanwhile.
 */
async function stopAuto() {
  if (!autoActive()) return;
  state.cancelled = true;
  engine.cancel();
  await state.runPromise;
}

function setRunning(running) {
  state.running = running;
  $('progress-wrap').classList.toggle('floating', running);
  $('cancel').hidden = !running;
  $('progress-wrap').hidden = !running && $('progress-text').textContent === '';
  $('preset').disabled = locked();
  $('select-none').disabled = locked();
  renderGameList();
}

/** Show a game's review, analyzing it first if that has not been done. */
async function openGame(g) {
  dropLoading();
  if (state.results.has(g.id) || (state.running && state.previews.has(g.id))) {
    showGame(g.id);
    return;
  }
  if (locked()) return;
  const resume = autoActive();
  await runAnalysis([g]);
  if (resume && state.results.has(g.id)) startAuto({ open: false });
}

async function runAnalysis(only = null, opts = {}) {
  while (autoActive()) await stopAuto();
  if (state.running) return;
  state.runPromise = doAnalysis(only, opts);
  await state.runPromise;
}

/** `auto`: started by the site. `open`: show the first game. `ply`: the move to open it at. */
async function doAnalysis(only, { auto = false, open = true, scroll = true, ply = null }) {
  const presetKey = $('preset').value;
  const todo = only ?? shownGames().filter((g) => g.valid && state.selected.has(g.id)).slice(0, CONFIG.analysis.maxGamesPerRun);
  if (!todo.length) return;
  if (!only && todo.length === CONFIG.analysis.maxGamesPerRun && state.selected.size > todo.length) {
    $('games-warning').hidden = false;
    $('games-warning').textContent = `Only the first ${CONFIG.analysis.maxGamesPerRun} selected games are analyzed per run.`;
  }
  state.cancelled = false;
  state.auto = auto;
  setRunning(true);
  $('progress-wrap').hidden = auto && !open;
  const bar = $('progress');
  const txt = $('progress-text');
  const pending = todo.filter((g) => !state.results.has(g.id));
  const size = (g) => g.moves.length + 1;
  const totalPositions = pending.reduce((s, g) => s + size(g), 0);
  const doneIn = new Map(); // game id -> positions searched
  let finished = todo.length - pending.length;
  let opened = !open;
  // The first game opens as soon as there is something to see; the rest carry on in the background.
  // A game you picked yourself in the meantime is never replaced.
  const openOnce = (g) => {
    if (opened) return;
    opened = true;
    if (!auto || !state.currentId) showGame(g.id, { scroll: auto ? scroll && !touched : scroll, ply });
    if (auto) $('progress-wrap').hidden = true; // the rest happens quietly, without a box over the board
  };
  const started = performance.now();
  bar.max = Math.max(1, totalPositions);
  bar.value = 0;
  txt.textContent = 'Starting the engine…';
  const report = ({ quick, checking, checked }) => {
    const done = [...doneIn.values()].reduce((a, b) => a + b, 0);
    bar.value = done;
    const which = todo.length > 1 ? `${finished} of ${todo.length} games ready` : `Position ${done} of ${totalPositions}`;
    if (quick) txt.textContent = 'Taking a quick look…';
    else if (checking && done === totalPositions) txt.textContent = `Double-checking the key moves (${checked} of ${checking})`;
    else {
      const eta = done > 3 ? ((performance.now() - started) / 1000 / done) * (totalPositions - done) : null;
      txt.textContent = which + (eta == null ? '' : ` · about ${formatDuration(eta)} left`);
    }
  };
  let failure = null;
  const one = async (g) => {
    const result = await analyzeGame(g, engine, {
      presetKey,
      onPreview: opened ? null : (early) => {
        if (state.cancelled) return;
        state.previews.set(g.id, early);
        openOnce(g);
        renderGameList();
      },
      onProgress: (p) => {
        doneIn.set(g.id, p.done);
        report(p);
      },
    });
    if (state.cancelled) throw new CancelledError();
    finished++;
    state.results.set(g.id, result);
    state.previews.delete(g.id);
    resultCache.set(cacheKey(g, presetKey), result);
    renderGameList();
    if (state.currentId === g.id) refreshReview();
    openOnce(g);
    refreshReport();
  };
  const lane = async () => {
    while (pending.length && !failure && !state.cancelled) {
      try {
        await one(pending.shift());
      } catch (e) {
        failure ??= e;
      }
    }
  };

  try {
    if (!opened && pending.length) await one(pending.shift()); // all engines on the game you are waiting for
    const lanes = engine.size > 1 ? CONFIG.analysis.parallelGames : 1;
    await Promise.all(Array.from({ length: lanes }, lane));
    if (failure) throw failure;
    if (state.cancelled) throw new CancelledError();
    openOnce(todo[0]);
    txt.textContent = `Done. Analyzed ${todo.length} game${todo.length === 1 ? '' : 's'} in ${formatDuration((performance.now() - started) / 1000)}.` +
      (todo.length > 1 ? ' Click any game to open it.' : '');
    if (!auto) play('done');
  } catch (e) {
    if (e instanceof CancelledError || state.cancelled) {
      txt.textContent = 'Cancelled. Finished games are kept.';
    } else {
      txt.textContent = '';
      $('games-warning').hidden = false;
      $('games-warning').textContent = `Analysis stopped: ${e.message}`;
      engine.terminate();
    }
  } finally {
    state.auto = false;
    if (auto) txt.textContent = '';
    setRunning(false);
    $('progress-wrap').hidden = auto;
    paintReviewState();
    refreshReport();
  }
}

function formatDuration(s) {
  s = Math.max(0, Math.round(s));
  return s < 60 ? `${s}s` : `${Math.floor(s / 60)}m ${String(s % 60).padStart(2, '0')}s`;
}

// ------------------------------------------------------------------ review panel
function currentGame() {
  return state.games.find((g) => g.id === state.currentId) || null;
}

/** A note beside the heading while only the shallow first result is there. */
function paintReviewState() {
  const early = !state.results.has(state.currentId) && state.previews.has(state.currentId);
  $('review-state').textContent = !early ? '' : state.running ? 'Quick look. Checking deeper…' : 'Quick look only';
}

/** The deeper result has arrived for the game on screen: update it without moving anything. */
function refreshReview() {
  const list = $('movelist');
  const at = list.scrollTop;
  const rec = resultFor(state.currentId)?.moves[state.ply - 1];
  if (rec && rec.uci === rec.bestUci) state.peek = false; // there is no better move to show any more
  if (!rec?.explanation) state.line = null;
  renderReview();
  list.scrollTop = at;
}

function showGame(id, { scroll = true, ply = null } = {}) {
  const res = resultFor(id);
  if (!res) return;
  state.currentId = id;
  state.peek = false;
  state.line = null;
  state.ply = 0;
  const g = currentGame();
  // jump to the first serious mistake by the focus player, if any, else start
  const first = seriousMistakes(g, res)[0];
  state.ply = ply != null ? Math.min(ply, res.moves.length) : first ? first.ply : 0;
  state.flipped = myColor(g) === 'b';
  $('review').hidden = false;
  renderGameList();
  renderReview();
  if (!state.ply) $('movelist').scrollTop = 0;
  readAloud();
  if (scroll) scrollToSection('review');
}

/** Scroll once the page has settled: redrawing lists in the same moment cancels a smooth scroll. */
function scrollToSection(id) {
  setTimeout(() => $(id).scrollIntoView({ behavior: 'smooth', block: 'start' }), 80);
}

function moveLabel(ply, san) {
  const mv = currentGame().moves[ply - 1];
  return `${moveNumber(mv)}${mv.color === 'w' ? '.' : '...'} ${san}`;
}
/** Taken from the position, because a game can start from any move with either side to play. */
const moveNumber = (mv) => Number(mv.fenBefore.split(' ')[5]);

function renderReview() {
  const g = currentGame();
  const res = resultFor(state.currentId);
  if (!g || !res) return;

  // players + summary
  const side = (c) => {
    const name = c === 'w' ? g.white : g.black;
    const acc = res.accuracy[c];
    const rating = estimateRating(
      acc, res.moves.filter((m) => m.color === c).length, g.headers[c === 'w' ? 'WhiteElo' : 'BlackElo']);
    return h('div', { class: `player ${c}` },
      h('span', { class: `dot ${c === 'w' ? 'white' : 'black'}`, 'aria-hidden': 'true' }),
      h('strong', { title: name }, name),
      h('span', { class: 'acc' }, acc == null ? '–' : acc.toFixed(1), h('small', {}, 'accuracy')),
      h('span', { class: 'rating', title: 'Rough estimate from this game\'s accuracy and the player\'s rating' },
        rating == null ? 'Too short to rate' : `Game rating ≈ ${rating}`));
  };
  $('players').replaceChildren(side('w'), side('b'));
  paintReviewState();
  renderCounts(g, res);
  paintMistakeButton(g, res);
  const meta = res.meta || {};
  $('summary').textContent =
    (meta.quick ? 'This is a quick first look; the deeper check replaces it. ' : '') +
    `Result ${g.result} · Stockfish 19 lite, ${CONFIG.depthPresets[meta.preset]?.label ?? meta.preset} (target depth ${meta.targetDepth}, shallowest reached ${meta.minDepthReached})${meta.verified ? `, key moves double-checked at depth ${meta.verifyDepth}` : ''}.`;
  renderMoveList(res);
  renderGraph(res);
  renderPosition();
  const c = CONFIG.classification;
  $('legend').textContent =
    `Win-chance points lost: best ≤ ${c.best}, excellent ≤ ${c.excellent}, good ≤ ${c.good}, inaccuracy ≤ ${c.inaccuracy}, mistake ≤ ${c.mistake}, blunder above that. ` +
    'Brilliant: a near-best move that gives up material. Great: the only good move. Book: a well-known opening line. Miss: the opponent slipped and the winning chance was not taken. ' +
    'These labels and the game rating are MoveCoach\'s own estimates and can differ from other sites.';
}

/** White count | badge | name | Black count, one row per move category. */
function renderCounts(g, res) {
  const rows = Object.entries(CATEGORY_LABELS).map(([cat, label]) =>
    h('tr', { class: `cat-${cat}` },
      h('td', { class: res.counts.w[cat] ? 'n' : 'n zero' }, res.counts.w[cat] ?? 0),
      h('td', { class: 'ic' }, badgeIcon(cat)),
      h('th', { scope: 'row' }, label),
      h('td', { class: res.counts.b[cat] ? 'n' : 'n zero' }, res.counts.b[cat] ?? 0)));
  $('counts').replaceChildren(
    h('caption', { class: 'sr-only' }, `Move counts: ${g.white} (White) and ${g.black} (Black)`),
    h('thead', {}, h('tr', {}, h('th', { scope: 'col' }, 'White'), h('td'), h('td'), h('th', { scope: 'col' }, 'Black'))),
    h('tbody', {}, rows));
}

function renderMoveList(res) {
  const ol = $('movelist');
  ol.replaceChildren();
  const btn = (m) =>
    h('button', {
      type: 'button', class: `mv cat-${m.cat}`, 'data-ply': m.ply,
      'aria-label': `${moveLabel(m.ply, m.san)}, ${CATEGORY_LABELS[m.cat]}`,
      onclick: () => goto(m.ply),
    }, m.san, h('span', { class: 'mark', 'aria-hidden': 'true' }, badgeIcon(m.cat)));
  const played = currentGame().moves;
  for (let i = 0; i < res.moves.length;) {
    const num = h('span', { class: 'num' }, `${moveNumber(played[i])}.`);
    const w = res.moves[i].color === 'w' ? res.moves[i++] : null;
    const b = res.moves[i]?.color === 'b' ? res.moves[i++] : null;
    ol.append(h('li', {}, num, w ? btn(w) : h('span', { class: 'mv' }, '…'), b ? btn(b) : h('span')));
  }
}

function renderGraph(res) {
  const svg = $('graph');
  svg.replaceChildren();
  const ns = 'http://www.w3.org/2000/svg';
  const n = res.winChances.length;
  const x = (i) => (n <= 1 ? 0 : (i / (n - 1)) * 600);
  const y = (wc) => 70 - (wc / 100) * 70;
  const pts = res.winChances.map((wc, i) => `${x(i).toFixed(1)},${y(wc).toFixed(1)}`);
  const mk = (name, attrs) => {
    const e = document.createElementNS(ns, name);
    for (const [k, v] of Object.entries(attrs)) e.setAttribute(k, v);
    svg.append(e);
    return e;
  };
  mk('rect', { x: 0, y: 0, width: 600, height: 70, class: 'g-bg' });
  mk('polygon', { points: `0,70 ${pts.join(' ')} 600,70`, class: 'g-area' });
  mk('line', { x1: 0, x2: 600, y1: 35, y2: 35, class: 'g-mid' });
  mk('polyline', { points: pts.join(' '), class: 'g-line', fill: 'none' });
  res.moves.forEach((m) => {
    if (m.cat === 'mistake' || m.cat === 'miss' || m.cat === 'blunder') {
      mk('circle', { cx: x(m.ply), cy: y(res.winChances[m.ply]), r: 3.2, class: `g-dot cat-${m.cat}` });
    }
  });
  mk('line', { id: 'g-cursor', x1: 0, x2: 0, y1: 0, y2: 70, class: 'g-cursor' });
  svg.onclick = (ev) => {
    const r = svg.getBoundingClientRect();
    const frac = (ev.clientX - r.left) / r.width;
    goto(Math.round(frac * (n - 1)));
  };
}

/** The colour the player whose games these are had, or null when that is unknown. */
function myColor(g) {
  const me = focusLower();
  const white = g.white.toLowerCase() === me;
  const black = g.black.toLowerCase() === me;
  return white === black ? null : white ? 'w' : 'b';
}

/** The serious mistakes in a game: yours when we know which side you played, otherwise both players'. */
function seriousMistakes(g, res) {
  const color = myColor(g);
  return res.moves.filter((m) => ['mistake', 'miss', 'blunder'].includes(m.cat) && (!color || m.color === color));
}

/** Jump to the next serious mistake, starting over at the end. */
function nextMistake() {
  const g = currentGame();
  const res = resultFor(state.currentId);
  if (!g || !res) return;
  const bad = seriousMistakes(g, res);
  const next = bad.find((m) => m.ply > state.ply) ?? bad[0];
  if (next) goto(next.ply);
}

/** Disable the button when the game has nothing to jump to. */
function paintMistakeButton(g, res) {
  const n = seriousMistakes(g, res).length;
  $('nav-mistake').disabled = !n;
  $('nav-mistake').textContent = n ? `Next mistake (${n}) ›` : 'No mistakes in this game';
}

function goto(ply) {
  const res = resultFor(state.currentId);
  if (!res) return;
  const prev = state.ply;
  state.peek = false;
  state.line = null;
  state.ply = Math.max(0, Math.min(res.moves.length, ply));
  renderPosition();
  if (state.ply !== prev) readAloud();
  // Only stepping forward one move makes a sound; jumps and going back stay silent.
  if (state.ply === prev + 1) {
    const g = currentGame();
    play(soundForSan(g?.moves[state.ply - 1]?.san));
  }
}

function renderPosition() {
  const g = currentGame();
  const res = resultFor(state.currentId);
  if (!g || !res) return;
  const ply = state.ply;
  const mv = ply > 0 ? g.moves[ply - 1] : null;
  const rec = ply > 0 ? res.moves[ply - 1] : null;
  if (state.line) {
    renderLine(rec, g);
    return;
  }
  const peek = state.peek && !!rec?.bestUci;
  const at = peek ? ply - 1 : ply; // the position on the board
  const fen = at > 0 ? g.moves[at - 1].fenAfter : g.moves[0].fenBefore;

  // The arrow is the engine's best move IN THE POSITION SHOWN, so it is always a possible move.
  const best = peek || $('show-best').checked ? res.positions[at].best : null;
  const arrow = best ? { from: best.slice(0, 2), to: best.slice(2, 4) } : null;
  renderBoard($('board'), fen, {
    flipped: state.flipped,
    lastMove: mv && !peek ? { from: mv.from, to: mv.to } : null,
    arrow,
    better: peek,
    mark: rec && !peek ? { sq: mv.to, cat: rec.cat } : null,
  });
  $('board').setAttribute('aria-label', peek ? `Board before ${moveLabel(ply, mv.san)}, with the better move ${rec.bestSan}` : mv ? `Board after ${moveLabel(ply, mv.san)}` : 'Starting position');

  // eval bar
  const score = res.positions[at].score;
  const wc = res.winChances[at];
  const bar = $('evalbar');
  bar.classList.toggle('flipped', state.flipped);
  const whitePart = bar.querySelector('.evalbar-white');
  whitePart.style.top = state.flipped ? '0' : `${100 - wc}%`;
  whitePart.style.bottom = state.flipped ? `${100 - wc}%` : '0';
  const label = formatScore(score, 'w');
  bar.querySelector('.evalbar-label').textContent = label;
  bar.setAttribute('aria-label', `Evaluation ${label} (positive favours White)`);
  bar.classList.toggle('label-top', wc < 50);

  // move list highlight
  for (const b of $('movelist').querySelectorAll('.mv')) {
    const on = Number(b.dataset.ply) === ply;
    b.classList.toggle('active', on);
    if (on) b.setAttribute('aria-current', 'true');
    else b.removeAttribute('aria-current');
    if (on) {
      const list = $('movelist');
      const top = b.offsetTop; // the list is position:relative, so this is relative to it
      if (top < list.scrollTop || top > list.scrollTop + list.clientHeight - 40) list.scrollTop = top - list.clientHeight / 2;
    }
  }
  const cur = document.getElementById('g-cursor');
  if (cur) {
    const xx = res.winChances.length <= 1 ? 0 : (ply / (res.winChances.length - 1)) * 600;
    cur.setAttribute('x1', xx);
    cur.setAttribute('x2', xx);
  }
  renderExplanation(rec, g);
}

/** Play the moves that follow `rec` on the board, one by one, to show why it was a mistake. */
async function playLine(rec, g) {
  const chess = new Chess(g.moves[rec.ply - 1].fenAfter);
  const steps = [];
  for (const san of rec.explanation.replyLine.slice(0, LINE_MOVES)) {
    try {
      const m = chess.move(san);
      steps.push({ fen: chess.fen(), from: m.from, to: m.to, san: m.san });
    } catch {
      break;
    }
  }
  if (!steps.length) return;
  const line = { steps, at: 0 };
  state.peek = false;
  state.line = line;
  for (let i = 0; i < steps.length; i++) {
    line.at = i;
    renderPosition();
    play(soundForSan(steps[i].san));
    await new Promise((r) => setTimeout(r, LINE_STEP_MS));
    if (state.line !== line) return; // you moved on
  }
}
const LINE_MOVES = 5;
const LINE_STEP_MS = 1100;

function renderLine(rec, g) {
  const s = state.line.steps[state.line.at];
  renderBoard($('board'), s.fen, { flipped: state.flipped, lastMove: { from: s.from, to: s.to } });
  $('board').setAttribute('aria-label', `Board after ${rec.san} and then ${state.line.steps.slice(0, state.line.at + 1).map((x) => x.san).join(' ')}`);
  renderExplanation(rec, g);
}

/** Read the mistake on screen in the coach's voice, if that is switched on. */
let aloudTimer = 0;
function readAloud() {
  clearTimeout(aloudTimer);
  if (!aloudOn()) return;
  stopSpeaking();
  aloudTimer = setTimeout(() => { // not for every move while an arrow key is held down
    const rec = resultFor(state.currentId)?.moves[state.ply - 1];
    const ex = rec?.explanation;
    if (!ex || $('view-analyze').hidden) return;
    speak([`${rec.san}. ${CATEGORY_LABELS[rec.cat]}.`, ex.type === 'unclassified' ? '' : ex.headline,
      ...(ex.type === 'unclassified' ? [] : ex.lines.filter((l) => !/[+−-]\d+\.\d/.test(l))), rec.bestSan ? `The better move was ${rec.bestSan}.` : ''].join(' '));
  }, 350);
}
const aloudOn = () => $('review-voice').getAttribute('aria-pressed') === 'true';

function initReadAloud() {
  const btn = $('review-voice');
  const paint = () => {
    const s = voiceStatus();
    btn.textContent = !aloudOn() ? 'Read aloud: off'
      : s.state === 'failed' ? 'Read aloud: no internet'
        : s.state === 'loading' && s.percent ? `Read aloud: ${s.percent}%` : 'Read aloud: on';
  };
  const start = (chosen) => {
    setVoice(loadCoach().speaker);
    loadVoice(chosen);
  };
  btn.setAttribute('aria-pressed', String(readSetting(ALOUD_KEY) === 'on'));
  if (aloudOn()) start(false);
  btn.addEventListener('click', () => {
    btn.setAttribute('aria-pressed', String(!aloudOn()));
    saveSetting(ALOUD_KEY, aloudOn() ? 'on' : 'off');
    if (aloudOn()) {
      start(true);
      readAloud();
    } else {
      clearTimeout(aloudTimer);
      stopSpeaking();
    }
    paint();
  });
  onVoiceChange(paint);
  paint();
}

function renderExplanation(rec, g) {
  const box = $('explain');
  box.replaceChildren();
  if (!rec) {
    box.append(h('p', { class: 'muted' }, 'Starting position. Press → or click a move to begin. The analysis jumps to the first mistake automatically.'));
    return;
  }
  const mover = rec.color;
  const who = mover === 'w' ? g.white : g.black;
  const mine = myColor(g);
  const opponentMove = !!mine && mine !== mover && ['inaccuracy', 'mistake', 'miss', 'blunder'].includes(rec.cat);
  box.append(
    h('h3', {},
      moveLabel(rec.ply, rec.san), ' ',
      h('span', { class: `badge-cat cat-${rec.cat}` }, badgeIcon(rec.cat), CATEGORY_LABELS[rec.cat])),
    h('p', { class: 'muted small' }, `Played by ${who}`,
      opponentMove ? '. This is your opponent\'s move, so "you" below means them.' : ''),
  );
  if (state.line) {
    const { steps, at } = state.line;
    box.append(h('p', { class: 'show-row' },
      h('button', { type: 'button', class: 'btn small', onclick: () => { state.line = null; renderPosition(); } }, `Back to ${rec.san}`),
      h('span', { class: 'line-now' }, steps.slice(0, at + 1).map((s, i) => h(i === at ? 'strong' : 'span', {}, `${s.san} `)))));
  } else if (rec.bestUci && rec.uci !== rec.bestUci && rec.cat !== 'book') {
    box.append(h('p', { class: 'show-row' },
      h('button', {
        type: 'button', class: 'btn small', 'aria-pressed': String(state.peek),
        onclick: () => { state.peek = !state.peek; renderPosition(); },
      }, state.peek ? `Back to ${rec.san}` : `Show the better move (${rec.bestSan})`),
      !state.peek && rec.explanation?.replyLine?.length
        ? h('button', { type: 'button', class: 'btn small', onclick: () => playLine(rec, g) }, 'See what happens') : null));
  }
  const evalLine = `${formatScore(rec.evalBefore, mover)} → ${formatScore(rec.evalAfter, mover)}`;
  const praise = {
    brilliant: 'A brilliant move: it offers material, and the engine says it works.',
    great: 'A great move: it was the only move that kept the position this good. The alternatives were clearly worse.',
    excellent: 'An excellent move, almost as good as the engine\'s first choice.',
    book: 'A book move: a well-known position from opening theory.',
  };
  if (praise[rec.cat]) {
    box.append(h('p', {}, praise[rec.cat]));
    box.append(h('p', { class: 'muted small' }, `Evaluation (from ${mover === 'w' ? 'White' : 'Black'}'s side): ${evalLine}`));
    return;
  }
  if (rec.cat === 'best') {
    box.append(h('p', {}, rec.uci === rec.bestUci ? "This was the engine's top choice." : 'This was as good as the engine\'s top choice (within a very small margin).'));
    box.append(h('p', { class: 'muted small' }, `Evaluation (from ${mover === 'w' ? 'White' : 'Black'}'s side): ${evalLine}`));
    return;
  }
  if (rec.cat === 'good') {
    box.append(h('p', {}, `A good move, slightly below the engine's first choice${rec.bestSan ? ` (${rec.bestSan})` : ''}. It lost about ${rec.loss.toFixed(1)} points of win chance.`));
    box.append(h('p', { class: 'muted small' }, `Evaluation (from ${mover === 'w' ? 'White' : 'Black'}'s side): ${evalLine}`));
    return;
  }
  const ex = rec.explanation;
  if (ex) {
    box.append(
      h('div', { class: `why certainty-${ex.certainty}` },
        h('p', { class: 'why-head' }, h('strong', {}, ex.headline)),
        ex.lines.map((l) => h('p', {}, l)),
        h('p', { class: 'small muted' }, `${CERTAINTY_TEXT[ex.certainty]}. Based on the engine's main line at depth ${res_depth()} – other lines may exist.`)),
    );
  }
  box.append(
    h('dl', { class: 'facts' },
      h('dt', {}, "Engine's best move"), h('dd', {}, rec.bestSan ?? '–'),
      h('dt', {}, 'Evaluation change'), h('dd', {}, `${evalLine} (for ${mover === 'w' ? 'White' : 'Black'})`),
      h('dt', {}, 'Win chance lost'), h('dd', {}, `${rec.loss.toFixed(1)} points out of 100`)),
  );
  if (ex) {
    if (ex.bestLine?.length || ex.replyLine?.length) {
      box.append(h('details', {}, h('summary', {}, 'Engine lines'),
        ex.bestLine?.length ? h('p', { class: 'small' }, h('strong', {}, 'Instead of your move: '), ex.bestLine.join(' ')) : null,
        ex.replyLine?.length ? h('p', { class: 'small' }, h('strong', {}, 'After your move: '), ex.replyLine.join(' ')) : null));
    }
  }
}

/** Lower-case name of the player whose games these are ('' if unknown). */
function focusLower() {
  return (state.focusName || pickFocus(state.games.filter((g) => g.valid), '') || '').toLowerCase();
}

function res_depth() {
  const res = resultFor(state.currentId);
  return res?.meta?.minDepthReached ? `${res.meta.minDepthReached}+` : '?';
}

// ------------------------------------------------------------------ report
function refreshReport() {
  const entries = shownGames().filter((g) => state.results.has(g.id)).map((g) => ({ game: g, result: state.results.get(g.id) }));
  const sec = $('report');
  if (!entries.length) {
    sec.hidden = true;
    return;
  }
  sec.hidden = false;
  const r = buildReport(entries, state.focusName);
  renderReportBody(r, buildTrend(entries, r.focus), buildOpenings(shownGames(), r.focus));
}

function bar(value, max = 100, cls = '') {
  return h('span', { class: `bar ${cls}`, role: 'presentation' }, h('span', { style: `width:${Math.max(0, Math.min(100, (value / max) * 100))}%` }));
}

/** Accuracy per game as a line, oldest game on the left. Each dot opens its game. */
function trendCard(points) {
  const card = h('div', { class: 'rcard' }, h('h4', {}, 'Your accuracy, game by game'));
  if (points.length < 3) {
    card.append(h('p', { class: 'muted' }, 'Analyze at least 3 games to see how your accuracy develops.'));
    return card;
  }
  const W = 320;
  const H = 150;
  const [left, right, top, bottom] = [30, 12, 10, 14];
  const low = Math.min(60, Math.floor((Math.min(...points.map((p) => p.accuracy)) - 5) / 20) * 20);
  const x = (i) => left + (i / (points.length - 1)) * (W - left - right);
  const y = (a) => top + ((100 - a) / (100 - low)) * (H - top - bottom);
  const ns = 'http://www.w3.org/2000/svg';
  const mk = (name, attrs, ...kids) => {
    const e = document.createElementNS(ns, name);
    for (const [k, v] of Object.entries(attrs)) e.setAttribute(k, v);
    e.append(...kids);
    return e;
  };
  const svg = mk('svg', { viewBox: `0 0 ${W} ${H}`, class: 'trend-chart', role: 'group', 'aria-label': 'Accuracy per game, oldest first' });
  for (let a = Math.max(0, low); a <= 100; a += 20) {
    svg.append(mk('line', { x1: left, x2: W - right, y1: y(a), y2: y(a), class: 't-grid' }), mk('text', { x: left - 6, y: y(a) + 4, class: 't-axis' }, a));
  }
  svg.append(mk('polyline', { points: points.map((p, i) => `${x(i)},${y(p.accuracy)}`).join(' '), class: 't-line' }));
  const note = h('p', { class: 'small muted trend-note', 'aria-live': 'polite' });
  const words = { win: 'won', loss: 'lost', draw: 'drew' };
  const say = (p) => { note.textContent = p ? `${p.accuracy.toFixed(1)} accuracy, ${words[p.outcome] ?? 'played'} vs ${p.opponent}` : 'Newest game on the right. Click a dot to open the game.'; };
  points.forEach((p, i) => {
    const dot = mk('g', { class: 't-dot', tabindex: 0, role: 'button', 'aria-label': `${p.accuracy.toFixed(1)} accuracy, ${words[p.outcome] ?? 'played'} against ${p.opponent}. Open this game` },
      mk('circle', { cx: x(i), cy: y(p.accuracy), r: 12, class: 't-hit' }), mk('circle', { cx: x(i), cy: y(p.accuracy), r: 4.5, class: 't-mark' }));
    const open = () => showGame(p.id);
    dot.addEventListener('click', open);
    dot.addEventListener('keydown', (ev) => {
      if (ev.key !== 'Enter' && ev.key !== ' ') return;
      ev.preventDefault();
      open();
    });
    for (const t of ['pointerenter', 'focus']) dot.addEventListener(t, () => say(p));
    for (const t of ['pointerleave', 'blur']) dot.addEventListener(t, () => say(null));
    svg.append(dot);
  });
  say(null);
  card.append(svg, note);
  return card;
}

/** Won / drawn / lost per opening, from every loaded game. */
function openingsCard(list) {
  const card = h('div', { class: 'rcard' }, h('h4', {}, 'Your openings'));
  if (!list.length) {
    card.append(h('p', { class: 'muted' }, 'These games do not name their openings.'));
    return card;
  }
  for (const o of list) {
    card.append(h('div', { class: 'opening-row' },
      h('span', { class: 'phase-name' }, h('span', { class: `dot ${o.color === 'w' ? 'white' : 'black'}`, title: `As ${o.color === 'w' ? 'White' : 'Black'}` }), prettyOpening(o.name)),
      h('span', { class: 'phase-val' }, [[o.win, 'won'], [o.draw, 'drawn'], [o.loss, 'lost']].filter(([n]) => n).map(([n, w]) => `${n} ${w}`).join(' · ')),
      h('span', { class: 'wdl', role: 'presentation' }, ['win', 'draw', 'loss'].filter((k) => o[k]).map((k) => h('span', { class: k, style: `flex:${o[k]}` })))));
  }
  card.append(h('p', { class: 'small muted' }, 'From all loaded games, not only the analyzed ones. The dot is the colour you played.'));
  return card;
}

function renderReportBody(r, trend, openings) {
  const body = $('report-body');
  body.replaceChildren();
  const who = r.pooled ? 'both players in every game (no single player could be identified)' : `“${r.focus}”`;
  body.append(h('p', {}, `Based on ${r.games} analyzed game${r.games === 1 ? '' : 's'} (${r.overall.moves} moves) for ${who}.`));
  if (r.skippedGames) body.append(h('p', { class: 'warning' }, `${r.skippedGames} analyzed game${r.skippedGames === 1 ? '' : 's'} left out because the player name was not found in them.`));
  if (r.smallSample) body.append(h('p', { class: 'warning' }, 'Small sample: patterns from only a few games can be coincidence. Analyze more games for a more reliable picture.'));

  // recommendations
  body.append(h('h3', {}, 'Three most useful things to work on'));
  const ol = h('ol', { class: 'recs' });
  for (const rec of r.recommendations) {
    ol.append(h('li', {}, h('strong', {}, rec.title), h('p', {}, rec.advice), h('p', { class: 'small muted' }, `Evidence: ${rec.evidence}`)));
  }
  if (!r.recommendations.length) ol.append(h('li', {}, 'Not enough data yet.'));
  body.append(ol);

  const grid = h('div', { class: 'report-grid' });
  if (r.focus) grid.append(trendCard(trend), openingsCard(openings));

  // overall + colours
  const cell = {
    Games: (s) => s.games,
    'Won / drawn / lost': (s) => (s.games ? `${s.record.win} / ${s.record.draw} / ${s.record.loss}` : '–'),
    Accuracy: (s) => (s.accuracy == null ? '–' : `${s.accuracy.toFixed(1)}%`),
    'Mistakes per 100 moves': (s) => (s.mistakeRate == null ? '–' : (s.mistakeRate * 100).toFixed(1)),
  };
  const colorTable = h('table', { class: 'tbl' },
    h('thead', {}, h('tr', {}, h('td'), h('th', { scope: 'col' }, 'White'), h('th', { scope: 'col' }, 'Black'))),
    h('tbody', {}, Object.entries(cell).map(([name, of]) =>
      h('tr', {}, h('th', { scope: 'row' }, name), h('td', {}, of(r.colors.w)), h('td', {}, of(r.colors.b))))));
  grid.append(h('div', { class: 'rcard' }, h('h4', {}, 'White vs Black'), colorTable,
    h('p', { class: 'small muted' }, `Overall accuracy: ${r.overall.accuracy == null ? '–' : r.overall.accuracy.toFixed(1) + '%'}`)));

  // phases
  const phaseList = h('div', { class: 'phase-list' });
  for (const [name, s] of Object.entries(r.phases)) {
    phaseList.append(h('div', { class: 'phase-row' },
      h('span', { class: 'phase-name' }, name[0].toUpperCase() + name.slice(1)),
      s.moves ? bar(s.accuracy) : h('span', { class: 'muted' }, 'no moves'),
      h('span', { class: 'phase-val' }, s.moves ? `${s.accuracy.toFixed(0)}% · ${s.mistakes} mistake${s.mistakes === 1 ? '' : 's'} / ${s.moves} moves` : '')));
  }
  grid.append(h('div', { class: 'rcard' }, h('h4', {}, 'Accuracy by phase'), phaseList,
    h('p', { class: 'small muted' }, `Opening: first ${CONFIG.phases.openingMaxFullmove} moves. Endgame: little non-pawn material left (≤ ${CONFIG.phases.endgameMaxNonPawnMaterial} points in total).`)));

  // time
  const t = r.time;
  const timeCard = h('div', { class: 'rcard' }, h('h4', {}, 'Mistakes when low on time'));
  if (!t.hasClocks) {
    timeCard.append(h('p', { class: 'muted' }, 'No clock data in these games (PGNs from Chess.com include it; many other sources do not), so time pressure cannot be measured.'));
  } else if (!t.enough) {
    timeCard.append(h('p', { class: 'muted' }, `Only ${t.low.moves} low-time moves in the data (need ${CONFIG.timePressure.minLowTimeMoves}+), which is too few to draw a conclusion.`));
  } else {
    timeCard.append(h('p', {},
      `Low on time (≤ ${CONFIG.timePressure.absoluteSeconds}s or ${CONFIG.timePressure.fractionOfBase * 100}% of the starting time): `,
      h('strong', {}, `${(t.low.mistakeRate * 100).toFixed(1)}%`), ` of moves were mistakes or blunders (${t.low.moves} moves), versus `,
      h('strong', {}, `${(t.normal.mistakeRate * 100).toFixed(1)}%`), ` otherwise (${t.normal.moves} moves).`));
  }
  grid.append(timeCard);

  // types
  const typeCard = h('div', { class: 'rcard' }, h('h4', {}, 'Most common mistake types'));
  if (!r.types.length) typeCard.append(h('p', { class: 'muted' }, 'No mistakes or blunders found.'));
  for (const t2 of r.types) {
    typeCard.append(h('div', { class: 'phase-row' },
      h('span', { class: 'phase-name wide' }, MISTAKE_TYPE_LABELS[t2.type] ?? t2.type),
      bar(t2.share * 100, 100, 'warn'),
      h('span', { class: 'phase-val' }, `${t2.count}`)));
  }
  typeCard.append(h('p', { class: 'small muted' }, 'Counts mistakes and blunders only. "Other" means no simple pattern was detected; the tool does not guess.'));
  grid.append(typeCard);

  body.append(grid);
}

// ------------------------------------------------------------------ keyboard
function initKeyboard() {
  document.addEventListener('keydown', (ev) => {
    if (ev.altKey || ev.ctrlKey || ev.metaKey) return;
    const t = ev.target;
    if (t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.tagName === 'SELECT' || t.isContentEditable)) return;
    if ($('review').hidden || !$('review').offsetParent) return;
    const keys = { ArrowRight: () => goto(state.ply + 1), ArrowLeft: () => goto(state.ply - 1), Home: () => goto(0), End: () => goto(1e9) };
    if (keys[ev.key]) {
      ev.preventDefault();
      keys[ev.key]();
    }
  });
}

// ------------------------------------------------------------------ share links
async function copyShareLink() {
  const g = currentGame();
  const res = resultFor(state.currentId);
  const status = $('share-status');
  if (!g || !res) return;
  const me = [g.white, g.black].find((n) => n.toLowerCase() === focusLower()) ?? '';
  const code = await encodeShare({
    pgn: gameToPgn(g),
    ply: state.ply,
    preset: res.meta?.preset,
    me,
  });
  const url = `${location.href.split('#')[0]}#share=${code}`;
  const box = $('share-link');
  try {
    await navigator.clipboard.writeText(url);
    box.hidden = true;
    status.textContent = 'Link copied. Anyone who opens it sees this game and move; the game is stored in the link itself, not on a server.';
  } catch {
    // clipboard blocked: show the link so it can be copied by hand
    box.value = url;
    box.hidden = false;
    box.select();
    status.textContent = 'Could not copy automatically. Copy the link below.';
  }
}

/** Open a game from a share link: load it, analyze it here, and jump to the shared move. */
async function openShared(code) {
  while (autoActive()) await stopAuto();
  if (state.running) return;
  const data = await decodeShare(code);
  if (!data) {
    setError('This shared link looks damaged or incomplete, so the game could not be opened.');
    return;
  }
  $('tab-pgn').click();
  $('pgn-text').value = data.pgn;
  $('focus-name').value = data.me;
  if (data.preset && CONFIG.depthPresets[data.preset] && $('preset').value !== data.preset) {
    $('preset').value = data.preset;
    $('preset').dispatchEvent(new Event('change'));
  }
  await loadPgnText(data.pgn);
  const g = state.games.find((x) => x.valid);
  if (!g) return;
  state.selected = new Set([g.id]);
  if (!state.results.has(g.id)) {
    setStatus('Opened a shared game. Analyzing it on your device…');
    await runAnalysis([g], { ply: data.ply });
    if (!state.results.has(g.id)) return;
  } else showGame(g.id, { ply: data.ply });
  setStatus('Opened a shared game.');
}

// ------------------------------------------------------------------ init
function init() {
  initTabs();
  initPresets();
  initKeyboard();
  $('month').value = defaultMonthValue();
  $('month').max = defaultMonthValue();
  $('when').addEventListener('change', () => {
    for (const l of document.querySelectorAll('[data-month]')) l.hidden = $('when').value !== 'month';
  });
  // decoration: Morphy's queen sacrifice from the 1858 opera game
  renderBoard($('hero-board'), '1Q2kb1r/p2n1ppp/4q3/4p1B1/4P3/8/PPP2PPP/2KR4 b k - 1 16', {
    lastMove: { from: 'b3', to: 'b8' }, mark: { sq: 'b8', cat: 'brilliant' },
  });
  $('form-chesscom').addEventListener('submit', onFetch);
  $('form-pgn').addEventListener('submit', (ev) => {
    ev.preventDefault();
    loadPgnText($('pgn-text').value);
  });
  $('load-sample').addEventListener('click', () => {
    $('pgn-text').value = SAMPLE_GAMES_PGN;
    loadPgnText(SAMPLE_GAMES_PGN);
  });
  $('pgn-file').addEventListener('change', async (ev) => {
    const f = ev.target.files?.[0];
    if (!f) return;
    if (f.size > 5 * 1024 * 1024) {
      setError('That file is larger than 5 MB. Please load a smaller PGN.');
      return;
    }
    const text = await f.text();
    $('pgn-text').value = text;
    loadPgnText(text);
  });
  let refill = 0;
  onTypesChange(async () => {
    const resume = autoActive() || state.autoPaused;
    while (autoActive()) await stopAuto();
    if (!state.games.length || state.running) return;
    selectNewest();
    if (state.currentId && !shownGames().some((g) => g.id === state.currentId)) {
      const next = shownGames().find((g) => state.results.has(g.id));
      if (next) showGame(next.id, { scroll: false });
      else {
        state.currentId = null;
        $('review').hidden = true;
      }
    }
    renderGameList();
    refreshReport();
    // leaving a type out can empty the list, so fetch further back to fill it again
    clearTimeout(refill);
    if (state.latestFor && shownGames().length < LATEST_GAMES / 2) {
      refill = setTimeout(() => {
        if (state.running || !state.latestFor) return;
        $('username').value = state.latestFor;
        onFetch(null, { scroll: false, follow: false });
      }, 700);
    } else if (resume) startAuto({ scroll: false });
  });
  $('analyze').addEventListener('click', () => {
    dropLoading();
    runAnalysis();
  });
  $('cancel').addEventListener('click', () => {
    state.cancelled = true;
    $('progress-text').textContent = 'Cancelling…';
    engine.cancel();
  });
  for (const b of document.querySelectorAll('.count-pick button')) {
    b.addEventListener('click', () => {
      state.pick = b.dataset.count === 'all' ? 'all' : Number(b.dataset.count);
      selectNewest();
      renderGameList();
    });
  }
  $('select-none').addEventListener('click', () => {
    state.selected = new Set();
    renderGameList();
  });
  $('clear-cache').addEventListener('click', () => {
    const n = resultCache.clear();
    renderGameList();
    setStatus(`Removed ${n} saved result${n === 1 ? '' : 's'} from this browser.`);
  });
  $('show-best').addEventListener('change', renderPosition);
  $('nav-first').addEventListener('click', () => goto(0));
  $('nav-prev').addEventListener('click', () => goto(state.ply - 1));
  $('nav-next').addEventListener('click', () => goto(state.ply + 1));
  $('nav-last').addEventListener('click', () => goto(1e9));
  $('nav-mistake').addEventListener('click', nextMistake);
  $('share').addEventListener('click', copyShareLink);
  window.addEventListener('hashchange', () => {
    const c = shareCodeFromHash(location.hash);
    if (c) openShared(c);
    else if (isGameHash(location.hash)) openFromBookmark();
  });
  initAuto();
  initReadAloud();
  initBookmark();
  initOffline();
  $('flip').addEventListener('click', () => {
    state.flipped = !state.flipped;
    renderPosition();
  });
  // expose for debugging / automated checks
  window.__movecoach = { state, goto };
  /** Used by the coach: put a finished game into the analyzer and analyze it. */
  window.__movecoach.analyzePgn = async (pgn, me) => {
    while (autoActive()) await stopAuto();
    $('tab-pgn').click();
    $('pgn-text').value = pgn;
    $('focus-name').value = me;
    if (state.running) {
      setError(BUSY);
      return;
    }
    await loadPgnText(pgn);
    const g = state.games.find((x) => x.valid);
    if (g) openGame(g);
  };
  const sharedCode = shareCodeFromHash(location.hash);
  if (sharedCode) openShared(sharedCode);
  // #demo loads the sample games and analyzes them (used for the README screenshots).
  if (location.hash === '#demo') {
    $('tab-pgn').click();
    $('preset').value = 'fast';
    $('preset').dispatchEvent(new Event('change'));
    $('load-sample').click();
    $('analyze').click();
  }
  // returning visitors get their latest games without typing anything
  const known = rememberedUser();
  if (known) $('username').value = known;
  if (isGameHash(location.hash)) openFromBookmark();
  else if (known && !location.hash) loadKnownUser();
}

function loadKnownUser() {
  document.body.classList.add('loaded'); // no jump from the big start panel to the small one
  onFetch(null, { scroll: false });
}

/** Opened by the bookmark: "#game=<address of the Chess.com page>". */
function openFromBookmark() {
  const wanted = wantedFromHash(location.hash);
  if ($('view-analyze').hidden) $('nav-analyze').click(); // this also clears the address
  state.wanted = wanted;
  if (!wanted) forgetWanted(); // clicked on a page without a game: just show the newest ones
  $('tab-chesscom').click();
  if (!$('username').value) $('username').value = rememberedUser();
  if ($('username').value) loadKnownUser();
  else {
    setStatus(wanted ? 'Type your Chess.com username once. The game then opens by itself, also next time.' : 'Type your Chess.com username once.');
    $('username').focus();
  }
}

function initAuto() {
  for (const type of ['pointerdown', 'keydown', 'wheel', 'touchmove']) {
    window.addEventListener(type, () => { touched = true; }, { passive: true });
  }
  $('auto-run').checked = readSetting(AUTO_KEY) !== 'off';
  $('auto-run').addEventListener('change', async () => {
    saveSetting(AUTO_KEY, $('auto-run').checked ? 'on' : 'off');
    if (!$('auto-run').checked) await stopAuto();
    else if (state.latestFor && !state.running) startAuto({ scroll: false });
  });
  document.addEventListener('visibilitychange', checkForNewGames);
  // the other pages need the processor for themselves
  window.addEventListener('movecoach:view', (ev) => {
    if (ev.detail !== 'analyze') {
      if (autoActive()) {
        state.autoPaused = true;
        stopAuto();
      }
      return;
    }
    setTimeout(async () => { // after a game that the coach may be handing over
      if (state.autoPaused) await stopAuto(); // it may still be stopping
      if (state.running) return;
      if (state.autoPaused) startAuto({ scroll: false });
      else if (!state.games.length && rememberedUser() && !state.loadId) loadKnownUser();
    });
  });
}

/** Keep a copy of the site so it opens without internet (sw.js). On a local copy only with "?offline" in the address. */
async function initOffline() {
  if (!navigator.serviceWorker || (isLocalHost(location.hostname) && !/[?&]offline\b/.test(location.search))) return;
  try {
    await navigator.serviceWorker.register('sw.js');
    const { active } = await navigator.serviceWorker.ready;
    await new Promise((r) => setTimeout(r, 8000)); // the analysis comes first
    const used = performance.getEntriesByType('resource').map((r) => r.name).filter((u) => u.startsWith(location.origin));
    const more = [CONFIG.engine.workerUrl, CONFIG.engine.workerUrl.replace(/\.js$/, '.wasm'),
      ...SOUNDS.map(soundUrl)];
    active.postMessage({ type: 'keep', urls: [...new Set([location.href.split(/[?#]/)[0], ...used, ...more.map((u) => new URL(u, document.baseURI).href)])] });
  } catch {
    /* works without it, only not offline */
  }
}

function initBookmark() {
  const link = $('bookmark');
  link.href = bookmarkCode(location.href.split(/[?#]/)[0]);
  link.addEventListener('click', (ev) => {
    ev.preventDefault();
    $('bookmark-note').textContent = 'Do not click it here: hold the mouse button down and drag it onto your bookmarks bar.';
  });
  if (isLocalHost(location.hostname)) {
    $('bookmark-note').textContent = 'This is the copy on your own computer. Drag the button from your live website instead, so that it always works.';
  }
}

init();
