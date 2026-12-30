// SVG board renderer (own code). Piece artwork: see pieces.js for the license.

import { PIECE_SVG } from './pieces.js';
import { drawBadge } from './badges.js';

const NS = 'http://www.w3.org/2000/svg';
const S = 100; // square size in SVG units
const FILES = 'abcdefgh';

function el(name, attrs = {}, parent) {
  const e = document.createElementNS(NS, name);
  for (const [k, v] of Object.entries(attrs)) e.setAttribute(k, v);
  if (parent) parent.appendChild(e);
  return e;
}

function sqXY(sq, flipped) {
  const f = FILES.indexOf(sq[0]);
  const r = Number(sq[1]) - 1;
  return flipped ? { x: (7 - f) * S, y: r * S } : { x: f * S, y: (7 - r) * S };
}

/** Which square (e.g. "e4") did this mouse or touch event land on? */
export function squareFromEvent(svg, ev, flipped) {
  const r = svg.getBoundingClientRect();
  const col = Math.floor(((ev.clientX - r.left) / r.width) * 8);
  const row = Math.floor(((ev.clientY - r.top) / r.height) * 8);
  if (col < 0 || col > 7 || row < 0 || row > 7) return null;
  return FILES[flipped ? 7 - col : col] + (flipped ? row + 1 : 8 - row);
}

/** Parse the piece placement part of a FEN into [{sq, color, type}]. */
export function fenToPieces(fen) {
  const out = [];
  const rows = fen.split(' ')[0].split('/');
  rows.forEach((row, i) => {
    let f = 0;
    for (const ch of row) {
      if (/\d/.test(ch)) f += Number(ch);
      else {
        out.push({ sq: FILES[f] + (8 - i), color: ch === ch.toUpperCase() ? 'w' : 'b', type: ch.toLowerCase() });
        f++;
      }
    }
  });
  return out;
}

/**
 * Compare two positions: which pieces travelled, which disappeared and which are new.
 * Returns { moved: [{ from, to }], gone: [piece], added: [piece] }.
 */
export function pieceChanges(before, after) {
  const same = (a, b) => a.sq === b.sq && a.color === b.color && a.type === b.type;
  const dist = (a, b) => Math.hypot(a.sq.charCodeAt(0) - b.sq.charCodeAt(0), a.sq[1] - b.sq[1]);
  let gone = before.filter((p) => !after.some((q) => same(p, q)));
  let added = after.filter((p) => !before.some((q) => same(p, q)));
  const moved = [];
  const match = (fits) => {
    for (const p of [...added]) {
      const from = gone.filter((q) => q.color === p.color && fits(q, p)).sort((a, b) => dist(a, p) - dist(b, p))[0];
      if (!from) continue;
      moved.push({ from: from.sq, to: p.sq });
      gone = gone.filter((q) => q !== from);
      added = added.filter((q) => q !== p);
    }
  };
  match((q, p) => q.type === p.type);
  match((q, p) => (q.type === 'p') !== (p.type === 'p') && dist(q, p) < 2); // promotion, or taking one back
  return { moved, gone, added };
}

const SLIDE_MS = 220;
const MAX_MOVED = 4; // more than this is a jump to another position, which is shown at once
const boards = new WeakMap(); // svg -> { pieces, key, flipped, anim, dropped }

/** The piece from this square was just dropped by hand, so it must not slide there again. */
export const markDropped = (svg, sq) => { if (boards.has(svg)) boards.get(svg).dropped = sq; };

/** The running animation of this board, started now if the position just changed. */
function animationFor(svg, fen, flipped) {
  const key = fen.split(' ')[0];
  const old = boards.get(svg);
  if (old?.key === key && old.flipped === flipped) {
    if (old.anim && performance.now() - old.anim.start > SLIDE_MS) old.anim = null;
    return old.anim;
  }
  const pieces = fenToPieces(fen);
  let anim = null;
  if (old && old.flipped === flipped && !matchMedia('(prefers-reduced-motion: reduce)').matches) {
    const c = pieceChanges(old.pieces, pieces);
    if (c.moved.length && c.moved.length <= MAX_MOVED) {
      anim = { start: performance.now(), byHand: c.moved.some((m) => m.from === old.dropped), ...c, moved: c.moved.filter((m) => m.from !== old.dropped) };
    }
  }
  boards.set(svg, { pieces, key, flipped, anim, dropped: null });
  return anim;
}

/** Run (or, after a redraw, carry on) one part of the animation. */
function animate(node, anim, frames, easing = 'ease-out') {
  node.animate(frames, { duration: SLIDE_MS, easing, fill: 'both' }).currentTime = performance.now() - anim.start;
}

/**
 * Draw a board into `svg`. Pieces slide from the position shown before.
 * opts: { flipped, lastMove: {from,to}, arrow: {from,to}|null, mark: {sq, cat}|null,
 *         selected: sq, hint: sq, targets: [{sq, capture}], danger: true (red arrow), better: true (green arrow) }
 */
export function renderBoard(svg, fen, opts = {}) {
  const flipped = !!opts.flipped;
  const anim = animationFor(svg, fen, flipped);
  svg.replaceChildren();
  svg.setAttribute('viewBox', `0 0 ${S * 8} ${S * 8}`);
  svg.setAttribute('role', 'img');

  const defs = el('defs', {}, svg);
  const marker = el('marker', { id: `arrowhead-${svg.id}`, markerWidth: 4, markerHeight: 4, refX: 2.4, refY: 2, orient: 'auto' }, defs);
  const tone = opts.danger ? ' danger' : opts.better ? ' better' : '';
  el('path', { d: 'M0,0 L4,2 L0,4 z', class: `arrow-head${tone}` }, marker);

  for (let r = 0; r < 8; r++) {
    for (let f = 0; f < 8; f++) {
      const file = flipped ? 7 - f : f;
      const rank = flipped ? r : 7 - r;
      const sq = FILES[file] + (rank + 1);
      const light = (file + rank) % 2 === 1;
      const cls = 'sq ' + (light ? 'light' : 'dark');
      el('rect', { x: f * S, y: r * S, width: S, height: S, class: cls, 'data-sq': sq }, svg);
      if (f === 0) {
        const t = el('text', { x: f * S + 5, y: r * S + 20, class: 'coord ' + (light ? 'on-light' : 'on-dark') }, svg);
        t.textContent = String(rank + 1);
      }
      if (r === 7) {
        const t = el('text', { x: f * S + S - 5, y: r * S + S - 6, class: 'coord ' + (light ? 'on-light' : 'on-dark'), 'text-anchor': 'end' }, svg);
        t.textContent = FILES[file];
      }
    }
  }

  if (opts.lastMove) {
    for (const sq of [opts.lastMove.from, opts.lastMove.to]) {
      const { x, y } = sqXY(sq, flipped);
      el('rect', { x, y, width: S, height: S, class: 'hl-last' }, svg);
    }
  }

  for (const [sq, cls] of [[opts.selected, 'hl-select'], [opts.hint, 'hl-hint']]) {
    if (!sq) continue;
    const { x, y } = sqXY(sq, flipped);
    el('rect', { x, y, width: S, height: S, class: cls }, svg);
  }

  const drawPiece = (p, attrs) => {
    const { x, y } = sqXY(p.sq, flipped);
    const g = el('g', { transform: `translate(${x} ${y}) scale(${S / 45})`, class: 'piece', ...attrs }, svg);
    const inner = el('g', {}, g); // the animated part; the outer group holds the place on the board
    inner.innerHTML = PIECE_SVG[p.color + p.type.toUpperCase()];
    return inner;
  };
  // a captured piece stays until the other one arrives
  if (anim && !anim.byHand) for (const p of anim.gone) animate(drawPiece(p, { 'data-ghost': p.sq }), anim, [{ opacity: 1 }, { opacity: 1, offset: 0.5 }, { opacity: 0 }]);
  const cameFrom = new Map(anim?.moved.map((m) => [m.to, m.from]));
  const all = fenToPieces(fen);
  for (const p of [...all.filter((q) => !cameFrom.has(q.sq)), ...all.filter((q) => cameFrom.has(q.sq))]) { // moving pieces on top
    const node = drawPiece(p, { 'data-piece': p.sq });
    if (cameFrom.has(p.sq)) {
      const a = sqXY(cameFrom.get(p.sq), flipped);
      const b = sqXY(p.sq, flipped);
      const k = 45 / S; // the drawing is scaled, so distances are too
      animate(node, anim, [{ transform: `translate(${(a.x - b.x) * k}px, ${(a.y - b.y) * k}px)` }, { transform: 'translate(0px, 0px)' }], 'cubic-bezier(.25, .1, .25, 1)');
    } else if (anim?.added.some((q) => q.sq === p.sq)) animate(node, anim, [{ opacity: 0 }, { opacity: 1 }]);
  }
  for (const n of anim ? svg.querySelectorAll('[data-ghost]') : []) setTimeout(() => n.remove(), Math.max(0, SLIDE_MS - (performance.now() - anim.start)));

  // legal destinations of the selected piece
  for (const t of opts.targets ?? []) {
    const { x, y } = sqXY(t.sq, flipped);
    el('circle', { cx: x + S / 2, cy: y + S / 2, r: t.capture ? 42 : 15, class: t.capture ? 'target-ring' : 'target-dot' }, svg);
  }

  if (opts.arrow) {
    const a = sqXY(opts.arrow.from, flipped);
    const b = sqXY(opts.arrow.to, flipped);
    const x1 = a.x + S / 2, y1 = a.y + S / 2, x2 = b.x + S / 2, y2 = b.y + S / 2;
    const len = Math.hypot(x2 - x1, y2 - y1) || 1;
    const shorten = 22; // leave room for the arrow head
    const line = el('line', {
      x1, y1, x2: x2 - ((x2 - x1) / len) * shorten, y2: y2 - ((y2 - y1) / len) * shorten,
      class: `arrow${tone}`, 'marker-end': `url(#arrowhead-${svg.id})`,
    }, svg);
    if (anim) animate(line, anim, [{ opacity: 0 }, { opacity: 0, offset: 0.7 }, { opacity: 1 }]); // appears once the piece has landed
  }

  if (opts.mark) {
    const { x, y } = sqXY(opts.mark.sq, flipped);
    // 34-unit badge in the square's top-right corner
    const g = el('g', { class: 'badge', transform: `translate(${x + S - 34} ${y}) scale(1.7)` }, svg);
    drawBadge(g, opts.mark.cat);
    if (anim) animate(g, anim, [{ opacity: 0 }, { opacity: 0, offset: 0.7 }, { opacity: 1 }]);
  }
}
