// MoveCoach UI wiring. All user-visible text is inserted with textContent / DOM nodes (never innerHTML)
// because names and comments inside PGN files are untrusted input.

import { CONFIG } from './config.js';
import { parsePgn, PgnError } from './pgn.js';
import { ApiError, fetchMonths, monthsBack, parseMonthValue, validateUsername } from './chesscom.js';
import { Engine, CancelledError } from './engine.js';
import { analyzeGame } from './analyzer.js';
import { resultCache, cacheKey } from './cache.js';
import { renderBoard } from './board.js';
import { buildReport } from './report.js';
import { CERTAINTY_TEXT, MISTAKE_TYPE_LABELS } from './explain.js';
import { CATEGORY_LABELS, CATEGORY_SYMBOLS, formatScore, winChance } from './classify.js';
import { SAMPLE_GAMES_PGN } from './sample.js';
import { play, soundForSan, isSoundEnabled, setSoundEnabled } from './sound.js';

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
  cachedFlags: new Set(),
  currentId: null,
  ply: 0,
  flipped: false,
  running: false,
  cancelled: false,
  focusName: '',
};

const engine = new Engine();

// ------------------------------------------------------------------ theme (not persisted on purpose)
function initTheme() {
  const dark = window.matchMedia?.('(prefers-color-scheme: dark)').matches;
  document.documentElement.dataset.theme = dark ? 'dark' : 'light';
  $('theme-toggle').addEventListener('click', () => {
    const next = document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark';
    document.documentElement.dataset.theme = next;
  });
}

// ------------------------------------------------------------------ sound (preference is remembered)
function initSound() {
  const btn = $('sound-toggle');
  const paint = () => {
    const on = isSoundEnabled();
    btn.textContent = on ? '♪ Sound on' : '♪ Sound off';
    btn.setAttribute('aria-pressed', String(on));
    btn.setAttribute('aria-label', on ? 'Sound effects on. Click to mute.' : 'Sound effects off. Click to turn on.');
  };
  btn.addEventListener('click', () => {
    setSoundEnabled(!isSoundEnabled());
    paint();
    if (isSoundEnabled()) play('move'); // a small confirmation tick
  });
  paint();
}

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
async function onFetch(ev) {
  ev.preventDefault();
  setError('');
  const btn = $('fetch-btn');
  try {
    const username = validateUsername($('username').value);
    const { year, month } = parseMonthValue($('month').value);
    const extra = Math.min(CONFIG.api.maxExtraMonths, Number($('extra-months').value) || 0);
    btn.disabled = true;
    const { games: raw, skipped } = await fetchMonths(username, monthsBack(year, month, extra), {}, setStatus);
    setStatus('');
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
    if (!games.length) throw new ApiError('no_games', 'Chess.com returned games, but none could be read as standard chess.');
    state.focusName = username;
    const notes = [];
    if (skipped) notes.push(`${skipped} entr${skipped === 1 ? 'y was' : 'ies were'} skipped (variants or missing PGN)`);
    if (unreadable) notes.push(`${unreadable} game${unreadable === 1 ? '' : 's'} could not be read`);
    setGames(games, notes.join('; '));
    setStatus(`Loaded ${games.length} game${games.length === 1 ? '' : 's'} for ${username}.`);
  } catch (e) {
    setStatus('');
    if (e instanceof ApiError || e instanceof PgnError) setError(e.message);
    else setError(`Something went wrong: ${e.message}`);
  } finally {
    btn.disabled = false;
  }
}

function loadPgnText(text) {
  setError('');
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

function setGames(games, warning) {
  if (state.running) return;
  state.games = games;
  state.results = new Map();
  state.cachedFlags = new Set();
  state.currentId = null;
  state.selected = new Set(games.filter((g) => g.valid).slice(0, 10).map((g) => g.id));
  // restore cached results
  const preset = $('preset').value;
  for (const g of games) {
    if (!g.valid) continue;
    const hit = resultCache.get(cacheKey(g, preset));
    if (hit) {
      state.results.set(g.id, hit);
      state.cachedFlags.add(g.id);
    }
  }
  $('games').hidden = false;
  $('games-warning').hidden = !warning;
  $('games-warning').textContent = warning || '';
  renderGameList();
  $('review').hidden = true;
  $('report').hidden = true;
  const first = games.find((g) => state.results.has(g.id));
  if (first) showGame(first.id);
  refreshReport();
  $('games').scrollIntoView({ behavior: 'smooth', block: 'start' });
}

// ------------------------------------------------------------------ game list
function gameTitle(g) {
  return `${g.white} vs ${g.black}`;
}
function gameSubtitle(g) {
  const bits = [];
  const m = g.meta;
  const date = g.headers.Date && !g.headers.Date.includes('?') ? g.headers.Date.replace(/\./g, '-') : null;
  if (date) bits.push(date);
  if (m?.timeClass) bits.push(m.timeClass);
  bits.push(g.result);
  bits.push(`${Math.ceil(g.moves.length / 2)} moves`);
  if (g.hasClocks) bits.push('clock data');
  return bits.join(' · ');
}

function renderGameList() {
  const ul = $('game-list');
  ul.replaceChildren();
  for (const g of state.games) {
    const res = state.results.get(g.id);
    const cb = h('input', {
      type: 'checkbox', 'aria-label': `Select ${gameTitle(g)}`,
      ...(g.valid ? {} : { disabled: true }),
    });
    cb.checked = state.selected.has(g.id);
    cb.disabled = !g.valid || state.running;
    cb.addEventListener('change', () => {
      if (cb.checked) state.selected.add(g.id);
      else state.selected.delete(g.id);
      updateAnalyzeButton();
    });
    const open = h('button', {
      class: 'game-open', type: 'button', disabled: res ? null : true,
      onclick: () => showGame(g.id),
    },
      h('span', { class: 'game-title' }, gameTitle(g)),
      h('span', { class: 'game-sub muted' }, g.valid ? gameSubtitle(g) : `Cannot analyze: ${g.error}`));
    const status = res
      ? h('span', { class: 'chip ok' },
        `Acc ${res.accuracy.w?.toFixed(0) ?? '–'} / ${res.accuracy.b?.toFixed(0) ?? '–'}`,
        state.cachedFlags.has(g.id) ? ' · saved' : '')
      : h('span', { class: 'chip' + (g.valid ? '' : ' bad') }, g.valid ? 'not analyzed' : 'invalid');
    ul.append(h('li', { class: 'game-row' + (g.id === state.currentId ? ' current' : '') }, cb, open, status));
  }
  updateAnalyzeButton();
}

function updateAnalyzeButton() {
  const n = [...state.selected].filter((id) => state.games.some((g) => g.id === id && g.valid)).length;
  $('analyze').disabled = state.running || n === 0;
  $('analyze').textContent = n ? `Analyze ${n} selected game${n === 1 ? '' : 's'}` : 'Analyze selected';
}

// ------------------------------------------------------------------ analysis run
function initPresets() {
  const sel = $('preset');
  for (const [key, p] of Object.entries(CONFIG.depthPresets)) {
    sel.append(h('option', { value: key }, `${p.label} (depth ${p.depth})`));
  }
  sel.value = CONFIG.defaultPreset;
  const help = () => {
    const p = CONFIG.depthPresets[sel.value];
    $('preset-help').textContent =
      `Depth ${p.depth}, at most ${(p.movetimeMs / 1000).toFixed(1)} s per position. Deeper analysis is more reliable but slower; all of it runs on your device.`;
  };
  sel.addEventListener('change', () => {
    help();
    // re-check cache for the newly chosen depth
    for (const g of state.games) {
      state.results.delete(g.id);
      state.cachedFlags.delete(g.id);
      if (!g.valid) continue;
      const hit = resultCache.get(cacheKey(g, sel.value));
      if (hit) {
        state.results.set(g.id, hit);
        state.cachedFlags.add(g.id);
      }
    }
    renderGameList();
    if (state.currentId && !state.results.has(state.currentId)) $('review').hidden = true;
    else if (state.currentId) renderReview();
    refreshReport();
  });
  help();
}

function setRunning(running) {
  state.running = running;
  $('cancel').hidden = !running;
  $('progress-wrap').hidden = !running && $('progress-text').textContent === '';
  $('preset').disabled = running;
  $('select-all').disabled = running;
  $('select-none').disabled = running;
  renderGameList();
}

async function runAnalysis() {
  const presetKey = $('preset').value;
  const todo = state.games.filter((g) => g.valid && state.selected.has(g.id)).slice(0, CONFIG.analysis.maxGamesPerRun);
  if (!todo.length) return;
  if (state.selected.size > todo.length) {
    $('games-warning').hidden = false;
    $('games-warning').textContent = `Only the first ${CONFIG.analysis.maxGamesPerRun} selected games are analyzed per run.`;
  }
  state.cancelled = false;
  setRunning(true);
  $('progress-wrap').hidden = false;
  const bar = $('progress');
  const txt = $('progress-text');
  const totalPositions = todo.reduce((s, g) => s + (state.results.has(g.id) ? 0 : g.moves.length + 1), 0);
  let donePositions = 0;
  const started = performance.now();
  bar.max = Math.max(1, totalPositions);
  bar.value = 0;
  txt.textContent = 'Starting the engine…';

  try {
    for (let gi = 0; gi < todo.length; gi++) {
      const g = todo[gi];
      if (state.results.has(g.id)) continue;
      const base = donePositions;
      const result = await analyzeGame(g, engine, {
        presetKey,
        onProgress: ({ done, total }) => {
          donePositions = base + done;
          bar.value = donePositions;
          const elapsed = (performance.now() - started) / 1000;
          const eta = donePositions ? (elapsed / donePositions) * (totalPositions - donePositions) : null;
          txt.textContent =
            `Game ${gi + 1} of ${todo.length} – position ${done}/${total} (${Math.round((donePositions / totalPositions) * 100)}%)` +
            (eta != null && donePositions > 3 ? ` · about ${formatDuration(eta)} left` : '');
        },
      });
      state.results.set(g.id, result);
      resultCache.set(cacheKey(g, presetKey), result);
      renderGameList();
      if (!state.currentId || gi === 0) showGame(g.id, { scroll: false });
      refreshReport();
    }
    txt.textContent = `Done. Analyzed ${todo.length} game${todo.length === 1 ? '' : 's'} in ${formatDuration((performance.now() - started) / 1000)}.`;
    play('done');
  } catch (e) {
    if (e instanceof CancelledError) {
      txt.textContent = 'Cancelled. Finished games are kept.';
    } else {
      txt.textContent = '';
      $('games-warning').hidden = false;
      $('games-warning').textContent = `Analysis stopped: ${e.message}`;
      engine.terminate();
    }
  } finally {
    setRunning(false);
    $('progress-wrap').hidden = false;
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

function showGame(id, { scroll = true } = {}) {
  state.currentId = id;
  const res = state.results.get(id);
  if (!res) return;
  state.ply = 0;
  const g = currentGame();
  // jump to the first serious mistake by the focus player, if any, else start
  const first = res.moves.find((m) => m.cat === 'mistake' || m.cat === 'blunder');
  state.ply = first ? first.ply : 0;
  state.flipped = !!state.focusName && g.black.toLowerCase() === state.focusName.toLowerCase() && g.white.toLowerCase() !== state.focusName.toLowerCase();
  $('review').hidden = false;
  renderGameList();
  renderReview();
  if (scroll) $('review').scrollIntoView({ behavior: 'smooth', block: 'start' });
}

function moveLabel(ply, san) {
  const n = Math.ceil(ply / 2);
  return `${n}${ply % 2 === 1 ? '.' : '...'} ${san}`;
}

function renderReview() {
  const g = currentGame();
  const res = state.results.get(state.currentId);
  if (!g || !res) return;

  // players + summary
  const side = (c) => {
    const name = c === 'w' ? g.white : g.black;
    const acc = res.accuracy[c];
    const cnt = res.counts[c];
    return h('div', { class: 'player' },
      h('span', { class: `dot ${c === 'w' ? 'white' : 'black'}`, 'aria-hidden': 'true' }),
      h('strong', {}, name),
      h('span', { class: 'acc' }, acc == null ? '–' : `${acc.toFixed(1)}% accuracy`),
      h('span', { class: 'muted small' },
        [['inaccuracy', 'inaccuracies'], ['mistake', 'mistakes'], ['blunder', 'blunders']].map(([s, p]) => `${cnt[s]} ${cnt[s] === 1 ? s : p}`).join(' · ')));
  };
  $('players').replaceChildren(side('w'), side('b'));
  const meta = res.meta || {};
  $('summary').textContent =
    `Result ${g.result} · Stockfish 19 lite, ${CONFIG.depthPresets[meta.preset]?.label ?? meta.preset} (target depth ${meta.targetDepth}, shallowest reached ${meta.minDepthReached}).`;
  renderMoveList(res);
  renderGraph(res);
  renderPosition();
  $('legend').textContent =
    'Marks: ' + Object.keys(CATEGORY_LABELS).map((k) => `${CATEGORY_SYMBOLS[k]} ${CATEGORY_LABELS[k]}`).join(' · ') +
    `. Thresholds are win-chance points lost: best ≤ ${CONFIG.classification.best}, good ≤ ${CONFIG.classification.good}, inaccuracy ≤ ${CONFIG.classification.inaccuracy}, mistake ≤ ${CONFIG.classification.mistake}, blunder above that.`;
}

function renderMoveList(res) {
  const ol = $('movelist');
  ol.replaceChildren();
  const btn = (m) =>
    h('button', {
      type: 'button', class: `mv cat-${m.cat}`, 'data-ply': m.ply,
      'aria-label': `${moveLabel(m.ply, m.san)}, ${CATEGORY_LABELS[m.cat]}`,
      onclick: () => goto(m.ply),
    }, m.san, h('span', { class: 'mark', 'aria-hidden': 'true' }, CATEGORY_SYMBOLS[m.cat]));
  for (let i = 0; i < res.moves.length; i += 2) {
    const w = res.moves[i];
    const b = res.moves[i + 1];
    ol.append(h('li', {}, h('span', { class: 'num' }, `${Math.ceil(w.ply / 2)}.`), btn(w), b ? btn(b) : h('span')));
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
    if (m.cat === 'mistake' || m.cat === 'blunder') {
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

function goto(ply) {
  const res = state.results.get(state.currentId);
  if (!res) return;
  const prev = state.ply;
  state.ply = Math.max(0, Math.min(res.moves.length, ply));
  renderPosition();
  // Only stepping forward one move makes a sound; jumps and going back stay silent.
  if (state.ply === prev + 1) {
    const g = currentGame();
    play(soundForSan(g?.moves[state.ply - 1]?.san));
  }
}

function renderPosition() {
  const g = currentGame();
  const res = state.results.get(state.currentId);
  if (!g || !res) return;
  const ply = state.ply;
  const mv = ply > 0 ? g.moves[ply - 1] : null;
  const rec = ply > 0 ? res.moves[ply - 1] : null;
  const fen = mv ? mv.fenAfter : g.moves[0].fenBefore;

  let arrow = null;
  if (rec && $('show-best').checked && rec.bestUci && rec.cat !== 'best') {
    arrow = { from: rec.bestUci.slice(0, 2), to: rec.bestUci.slice(2, 4) };
  }
  renderBoard($('board'), fen, {
    flipped: state.flipped,
    lastMove: mv ? { from: mv.from, to: mv.to } : null,
    arrow,
    mark: rec && rec.cat !== 'good' ? { sq: mv.to, cat: rec.cat } : null,
  });
  $('board').setAttribute('aria-label', mv ? `Board after ${moveLabel(ply, mv.san)}` : 'Starting position');

  // eval bar
  const score = res.positions[ply].score;
  const wc = res.winChances[ply];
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

function pct(n) {
  return `${n.toFixed(1)}%`;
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
  box.append(
    h('h3', {},
      moveLabel(rec.ply, rec.san), ' ',
      h('span', { class: `badge-cat cat-${rec.cat}` }, `${CATEGORY_SYMBOLS[rec.cat]} ${CATEGORY_LABELS[rec.cat]}`)),
    h('p', { class: 'muted small' }, `Played by ${who}`),
  );
  const evalLine = `${formatScore(rec.evalBefore, mover)} → ${formatScore(rec.evalAfter, mover)}`;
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
  box.append(
    h('dl', { class: 'facts' },
      h('dt', {}, "Engine's best move"), h('dd', {}, rec.bestSan ?? '–'),
      h('dt', {}, 'Evaluation change'), h('dd', {}, `${evalLine} (for ${mover === 'w' ? 'White' : 'Black'})`),
      h('dt', {}, 'Win chance lost'), h('dd', {}, `${pct(rec.loss)} points`)),
  );
  if (ex) {
    box.append(
      h('div', { class: `why certainty-${ex.certainty}` },
        h('p', { class: 'why-head' }, h('strong', {}, ex.headline)),
        ex.lines.map((l) => h('p', {}, l)),
        h('p', { class: 'small muted' }, `${CERTAINTY_TEXT[ex.certainty]}. Based on the engine's main line at depth ${res_depth()} – other lines may exist.`)),
    );
    if (ex.bestLine?.length || ex.replyLine?.length) {
      box.append(h('details', {}, h('summary', {}, 'Engine lines'),
        ex.bestLine?.length ? h('p', { class: 'small' }, h('strong', {}, 'Instead of your move: '), ex.bestLine.join(' ')) : null,
        ex.replyLine?.length ? h('p', { class: 'small' }, h('strong', {}, 'After your move: '), ex.replyLine.join(' ')) : null));
    }
  }
}

function res_depth() {
  const res = state.results.get(state.currentId);
  return res?.meta?.minDepthReached ? `${res.meta.minDepthReached}+` : '?';
}

// ------------------------------------------------------------------ report
function refreshReport() {
  const entries = state.games.filter((g) => state.results.has(g.id)).map((g) => ({ game: g, result: state.results.get(g.id) }));
  const sec = $('report');
  if (!entries.length) {
    sec.hidden = true;
    return;
  }
  sec.hidden = false;
  const r = buildReport(entries, state.focusName);
  renderReportBody(r);
}

function bar(value, max = 100, cls = '') {
  return h('span', { class: `bar ${cls}`, role: 'presentation' }, h('span', { style: `width:${Math.max(0, Math.min(100, (value / max) * 100))}%` }));
}

function renderReportBody(r) {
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

  // overall + colours
  const colorTable = h('table', { class: 'tbl' },
    h('thead', {}, h('tr', {}, ['', 'Games', 'W/D/L', 'Accuracy', 'Mistakes per 100 moves'].map((t) => h('th', {}, t)))),
    h('tbody', {}, ['w', 'b'].map((c) => {
      const s = r.colors[c];
      return h('tr', {},
        h('th', { scope: 'row' }, c === 'w' ? 'With White' : 'With Black'),
        h('td', {}, s.games),
        h('td', {}, s.games ? `${s.record.win} / ${s.record.draw} / ${s.record.loss}` : '–'),
        h('td', {}, s.accuracy == null ? '–' : `${s.accuracy.toFixed(1)}%`),
        h('td', {}, s.mistakeRate == null ? '–' : (s.mistakeRate * 100).toFixed(1)));
    })));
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
    if ($('review').hidden) return;
    const keys = { ArrowRight: () => goto(state.ply + 1), ArrowLeft: () => goto(state.ply - 1), Home: () => goto(0), End: () => goto(1e9) };
    if (keys[ev.key]) {
      ev.preventDefault();
      keys[ev.key]();
    }
  });
}

// ------------------------------------------------------------------ init
function init() {
  initTheme();
  initSound();
  initTabs();
  initPresets();
  initKeyboard();
  $('month').value = defaultMonthValue();
  $('month').max = defaultMonthValue();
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
  $('analyze').addEventListener('click', runAnalysis);
  $('cancel').addEventListener('click', () => {
    state.cancelled = true;
    $('progress-text').textContent = 'Cancelling…';
    engine.cancel();
  });
  $('select-all').addEventListener('click', () => {
    state.selected = new Set(state.games.filter((g) => g.valid).map((g) => g.id));
    renderGameList();
  });
  $('select-none').addEventListener('click', () => {
    state.selected = new Set();
    renderGameList();
  });
  $('clear-cache').addEventListener('click', () => {
    const n = resultCache.clear();
    state.cachedFlags = new Set();
    renderGameList();
    setStatus(`Removed ${n} saved result${n === 1 ? '' : 's'} from this browser.`);
  });
  $('show-best').addEventListener('change', renderPosition);
  $('nav-first').addEventListener('click', () => goto(0));
  $('nav-prev').addEventListener('click', () => goto(state.ply - 1));
  $('nav-next').addEventListener('click', () => goto(state.ply + 1));
  $('nav-last').addEventListener('click', () => goto(1e9));
  $('flip').addEventListener('click', () => {
    state.flipped = !state.flipped;
    renderPosition();
  });
  // expose for debugging / automated checks
  window.__movecoach = { state, goto };
  // #demo loads the sample games and analyzes them (used for the README screenshots).
  if (location.hash === '#demo') {
    $('tab-pgn').click();
    $('preset').value = 'fast';
    $('preset').dispatchEvent(new Event('change'));
    $('load-sample').click();
    $('analyze').click();
  }
}

init();
