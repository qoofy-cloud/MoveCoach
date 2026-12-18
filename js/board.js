// SVG board renderer (own code). Piece artwork: see pieces.js for the license.

import { PIECE_SVG } from './pieces.js';
import { CATEGORY_SYMBOLS } from './classify.js';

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
 * Draw a board into `svg`.
 * opts: { flipped, lastMove: {from,to}, arrow: {from,to}|null, mark: {sq, cat}|null }
 */
export function renderBoard(svg, fen, opts = {}) {
  const flipped = !!opts.flipped;
  svg.replaceChildren();
  svg.setAttribute('viewBox', `0 0 ${S * 8} ${S * 8}`);
  svg.setAttribute('role', 'img');

  const defs = el('defs', {}, svg);
  const marker = el('marker', { id: 'arrowhead', markerWidth: 4, markerHeight: 4, refX: 2.4, refY: 2, orient: 'auto' }, defs);
  el('path', { d: 'M0,0 L4,2 L0,4 z', class: 'arrow-head' }, marker);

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

  for (const p of fenToPieces(fen)) {
    const { x, y } = sqXY(p.sq, flipped);
    const g = el('g', { transform: `translate(${x} ${y}) scale(${S / 45})`, class: 'piece' }, svg);
    g.innerHTML = PIECE_SVG[p.color + p.type.toUpperCase()];
  }

  if (opts.arrow) {
    const a = sqXY(opts.arrow.from, flipped);
    const b = sqXY(opts.arrow.to, flipped);
    const x1 = a.x + S / 2, y1 = a.y + S / 2, x2 = b.x + S / 2, y2 = b.y + S / 2;
    const len = Math.hypot(x2 - x1, y2 - y1) || 1;
    const shorten = 22; // leave room for the arrow head
    el('line', {
      x1, y1, x2: x2 - ((x2 - x1) / len) * shorten, y2: y2 - ((y2 - y1) / len) * shorten,
      class: 'arrow', 'marker-end': 'url(#arrowhead)',
    }, svg);
  }

  if (opts.mark) {
    const { x, y } = sqXY(opts.mark.sq, flipped);
    const g = el('g', { class: `badge cat-${opts.mark.cat}` }, svg);
    el('circle', { cx: x + S - 16, cy: y + 16, r: 15 }, g);
    const t = el('text', { x: x + S - 16, y: y + 16, 'text-anchor': 'middle', 'dominant-baseline': 'central' }, g);
    t.textContent = CATEGORY_SYMBOLS[opts.mark.cat] ?? '';
  }
}
