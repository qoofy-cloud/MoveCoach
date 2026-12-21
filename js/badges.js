// Round move-quality badges (own artwork): a coloured disc with a white symbol.

const NS = 'http://www.w3.org/2000/svg';

export const BADGE_COLORS = {
  brilliant: '#06aea4',
  great: '#4e8db2',
  best: '#8cbd32',
  excellent: '#8cbd32',
  good: '#8fb086',
  book: '#ae875f',
  inaccuracy: '#fbbb18',
  mistake: '#f38b00',
  miss: '#fc604d',
  blunder: '#de1d25',
};

// All icons are drawn inside a 20 x 20 box centred on (10, 10).
const TEXT = { brilliant: '!!', great: '!', inaccuracy: '?!', mistake: '?', blunder: '??' };
const PATHS = {
  best: 'M10 3.3l1.9 4.2 4.6.5-3.4 3.1.9 4.6-4-2.3-4 2.3.9-4.6L3.5 8l4.6-.5z',
  // thumbs up
  excellent: 'M4 9.2h2.5v6.6H4zM7.3 9.2l2.6-5c1.500-.3 2.3.800 1.9 2.400L11.300 8.600h3.6c1 0 1.600.900 1.300 1.8l-1.3 4.300c-.2.700-.8 1.100-1.500 1.100H7.300z',
  good: 'M3.6 10.4l2.3-2.3 2.6 2.6 5.7-5.7 2.3 2.3-8 8z',
  book: 'M3.6 5.2c2.4-.5 4.4 0 5.9 1.2v9c-1.5-1-3.5-1.4-5.9-.9zM16.4 5.2c-2.4-.5-4.4 0-5.9 1.2v9c1.5-1 3.5-1.4 5.9-.9z',
  miss: 'M4.8 7l2.2-2.2 3 3 3-3L15.2 7l-3 3 3 3-2.2 2.2-3-3-3 3L4.8 13l3-3z',
};

function el(name, attrs, parent) {
  const e = document.createElementNS(NS, name);
  for (const [k, v] of Object.entries(attrs)) e.setAttribute(k, v);
  parent?.appendChild(e);
  return e;
}

/** Draw the badge for `cat` into an SVG group whose 20x20 box starts at (0,0). */
export function drawBadge(parent, cat) {
  el('circle', { cx: 10, cy: 10, r: 10, fill: BADGE_COLORS[cat] ?? '#888' }, parent);
  if (PATHS[cat]) {
    el('path', { d: PATHS[cat], fill: '#fff' }, parent);
  } else {
    const t = el('text', {
      x: 10, y: 10.5, fill: '#fff', 'text-anchor': 'middle', 'dominant-baseline': 'central',
      'font-family': 'system-ui, sans-serif', 'font-weight': 800,
      'font-size': TEXT[cat]?.length > 1 ? 11.5 : 14,
    }, parent);
    t.textContent = TEXT[cat] ?? '';
  }
}

/** A standalone inline <svg> icon for use in HTML. */
export function badgeIcon(cat) {
  const svg = el('svg', { viewBox: '0 0 20 20', class: 'qbadge', 'aria-hidden': 'true' });
  drawBadge(svg, cat);
  return svg;
}
