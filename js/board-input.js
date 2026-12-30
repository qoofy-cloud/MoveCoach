// Moving pieces on a board: click the piece and then the square, or drag it. Works with mouse and touch.

import { squareFromEvent, markDropped } from './board.js';

const DRAG_PX = 6; // smaller movements count as a click

/** The rook's home square that belongs to a castling move, e.g. g1 -> h1. */
const rookSquare = (to) => (to[0] === 'g' ? 'h' : 'a') + to[1];

/** Where the piece on `from` ends up if you point at `sq`, or null. The king may also be put on its rook to castle. */
export function moveTarget(chess, from, sq) {
  const moves = chess.moves({ square: from, verbose: true });
  if (moves.some((m) => m.to === sq)) return sq;
  return moves.find((m) => m.san.startsWith('O-O') && rookSquare(m.to) === sq)?.to ?? null;
}

/** If this looks like an attempt to castle that the rules forbid, say why. Otherwise null. */
export function castleProblem(chess, from, sq) {
  const king = chess.get(from);
  const row = king?.color === 'b' ? '8' : '1';
  if (king?.type !== 'k' || from !== `e${row}` || sq[1] !== row || !'ghac'.includes(sq[0]) || moveTarget(chess, from, sq)) return null;
  const short = 'gh'.includes(sq[0]);
  const enemy = king.color === 'w' ? 'b' : 'w';
  if (!chess.getCastlingRights(king.color)[short ? 'k' : 'q']) return 'You cannot castle on that side, because your king or that rook has already moved or the rook is gone.';
  if (chess.isCheck()) return 'You cannot castle while you are in check. Deal with the check first.';
  if ((short ? ['f', 'g'] : ['b', 'c', 'd']).some((f) => chess.get(f + row))) return 'You cannot castle yet. There is still a piece between your king and your rook.';
  if ((short ? ['f', 'g'] : ['c', 'd']).some((f) => chess.isAttacked(f + row, enemy))) return 'You cannot castle right now, because your king would cross or land on an attacked square.';
  return null;
}

/**
 * Let the player move pieces on `svg`. `game()` returns null when it is not their turn, otherwise
 * { chess, color, selected, flipped, select(sq|null), move(from, to), blocked?(message) }.
 */
export function attachBoard(svg, game) {
  let drag = null;
  const tell = (g, from, sq) => {
    const why = g.blocked && castleProblem(g.chess, from, sq);
    if (why) g.blocked(why);
  };

  svg.addEventListener('pointerdown', (ev) => {
    const g = game();
    if (!g || ev.button !== 0 || !ev.isPrimary) return;
    const sq = squareFromEvent(svg, ev, g.flipped);
    if (!sq) return;
    ev.preventDefault();
    const from = g.selected;
    const to = from && moveTarget(g.chess, from, sq);
    if (to) {
      g.move(from, to);
      return;
    }
    const own = g.chess.get(sq)?.color === g.color;
    if (from && from !== sq) tell(g, from, sq);
    if (from !== sq) g.select(own ? sq : null);
    if (!own) return;
    drag = { from: sq, again: from === sq, x: ev.clientX, y: ev.clientY, moved: false, id: ev.pointerId };
    try {
      svg.setPointerCapture(ev.pointerId); // keep following the pointer outside the board
    } catch { /* the pointer is already gone */ }
  });

  svg.addEventListener('pointermove', (ev) => {
    if (!drag || ev.pointerId !== drag.id) return;
    if (!drag.moved && Math.hypot(ev.clientX - drag.x, ev.clientY - drag.y) < DRAG_PX) return;
    drag.moved = true;
    const piece = svg.querySelector(`[data-piece="${drag.from}"]`);
    if (!piece) return;
    if (piece !== svg.lastChild) svg.append(piece); // on top of everything else
    const r = svg.getBoundingClientRect();
    const x = ((ev.clientX - r.left) / r.width) * 800 - 50;
    const y = ((ev.clientY - r.top) / r.height) * 800 - 50;
    piece.setAttribute('transform', `translate(${x} ${y}) scale(${100 / 45})`);
  });

  svg.addEventListener('pointerup', (ev) => {
    if (!drag || ev.pointerId !== drag.id) return;
    const { from, again, moved } = drag;
    drag = null;
    const g = game();
    if (!g) return;
    if (!moved) {
      if (again) g.select(null);
      return;
    }
    const sq = squareFromEvent(svg, ev, g.flipped);
    const to = sq && moveTarget(g.chess, from, sq);
    if (to) {
      markDropped(svg, from);
      g.move(from, to);
      return;
    }
    if (sq && sq !== from) tell(g, from, sq);
    g.select(from); // puts the piece back
  });

  svg.addEventListener('pointercancel', (ev) => {
    if (!drag || ev.pointerId !== drag.id) return;
    drag = null;
    game()?.select(null);
  });
}
