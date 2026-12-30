// Sound effects: MoveCoach's own wooden sounds, computed by assets/sound/make-sounds.py.
//
// Browsers only allow audio after a click or key press, so the files are loaded on the first one.

const VOLUME = 0.6;
const AFTER_MOVE_MS = 350; // the end-of-game sounds let the last move sound first
const MIN_GAP_MS = 45; // ignore sounds closer together than this (held arrow keys)
const TOO_LATE_MS = 400; // a sound that is not loaded by then is skipped instead of played late
export const SOUNDS = ['move', 'capture', 'castle', 'check', 'promote', 'win', 'loss', 'draw', 'done'];
export const soundUrl = (name) => new URL(`../assets/sound/${name}.wav`, import.meta.url).href;
const ON_BOARD = ['move', 'capture', 'castle', 'check']; // these vary a little in pitch, as real pieces do

let ctx = null;
let out = null;
let loading = null;
let lastPlay = -Infinity;
const clips = {}; // name -> { buffer, start }

/** Where the sound really begins, so that moves never feel late. */
function firstSample(buffer) {
  const d = buffer.getChannelData(0);
  const i = d.findIndex((v) => Math.abs(v) > 0.004);
  return Math.max(0, i) / buffer.sampleRate;
}

function load() {
  if (loading) {
    if (ctx?.state === 'suspended') ctx.resume().catch(() => {});
    return loading;
  }
  const AC = window.AudioContext || window.webkitAudioContext;
  if (!AC) return (loading = Promise.resolve());
  ctx = new AC();
  out = ctx.createGain();
  out.gain.value = VOLUME;
  out.connect(ctx.destination);
  loading = Promise.all(SOUNDS.map(async (name) => {
    try {
      const res = await fetch(soundUrl(name));
      if (!res.ok) return;
      const buffer = await ctx.decodeAudioData(await res.arrayBuffer());
      clips[name] = { buffer, start: firstSample(buffer) };
    } catch { /* this sound stays silent */ }
  }));
  return loading;
}

function start(name) {
  const clip = clips[name];
  if (!clip) return;
  const src = ctx.createBufferSource();
  src.buffer = clip.buffer;
  if (ON_BOARD.includes(name)) src.playbackRate.value = 0.98 + Math.random() * 0.04;
  src.connect(out);
  src.start(0, clip.start);
}

export function play(name) {
  const now = performance.now();
  const gap = now - lastPlay;
  if (!ON_BOARD.includes(name) && name !== 'promote' && gap < AFTER_MOVE_MS) {
    setTimeout(play, AFTER_MOVE_MS - gap + 5, name);
    return;
  }
  if (gap < MIN_GAP_MS) return;
  lastPlay = now;
  const ready = load();
  if (clips[name]) start(name);
  else ready.then(() => { if (performance.now() - now < TOO_LATE_MS) start(name); });
}

/** The sound for a move, from its SAN text (e.g. "Nxf3+", "O-O", "Qh7#"): one per move, the most important wins. */
export function soundForSan(san) {
  const text = san ?? '';
  if (/[+#]/.test(text)) return 'check';
  if (text.includes('=')) return 'promote';
  if (text.startsWith('O-O')) return 'castle';
  return text.includes('x') ? 'capture' : 'move';
}

for (const type of ['pointerdown', 'keydown']) globalThis.addEventListener?.(type, load, { once: true, capture: true });
