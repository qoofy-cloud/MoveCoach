// Tiny synthesized sound effects (Web Audio). No audio files are loaded, so there is
// nothing to license or download. Everything is deliberately quiet and short.
//
// Browsers only allow audio after a user gesture, so the AudioContext is created
// lazily on the first sound, which always follows a click or key press.

const PREF_KEY = 'movecoach.sound';
const MASTER_GAIN = 0.65; // overall loudness; individual sounds are quieter still
const MIN_GAP_MS = 45; // ignore sounds closer together than this (held arrow keys)

let ctx = null;
let master = null;
let noiseBuf = null;
let lastPlay = 0;

function readPref() {
  try {
    return localStorage.getItem(PREF_KEY) !== 'off';
  } catch {
    return true;
  }
}
let enabled = readPref();

export function isSoundEnabled() {
  return enabled;
}

export function setSoundEnabled(on) {
  enabled = !!on;
  try {
    localStorage.setItem(PREF_KEY, enabled ? 'on' : 'off');
  } catch {
    /* storage unavailable: preference just lasts for this visit */
  }
}

function ensureContext() {
  if (ctx) {
    if (ctx.state === 'suspended') ctx.resume().catch(() => {});
    return ctx;
  }
  const AC = window.AudioContext || window.webkitAudioContext;
  if (!AC) return null;
  try {
    ctx = new AC();
  } catch {
    return null;
  }
  // A gentle low-pass keeps everything soft; the compressor stops stacked sounds from spiking.
  const lp = ctx.createBiquadFilter();
  lp.type = 'lowpass';
  lp.frequency.value = 5200;
  const comp = ctx.createDynamicsCompressor();
  master = ctx.createGain();
  master.gain.value = MASTER_GAIN;
  master.connect(lp).connect(comp).connect(ctx.destination);

  // one shared second of white noise, reused for every "wood" click
  noiseBuf = ctx.createBuffer(1, ctx.sampleRate, ctx.sampleRate);
  const d = noiseBuf.getChannelData(0);
  for (let i = 0; i < d.length; i++) d[i] = Math.random() * 2 - 1;
  return ctx;
}

const jitter = (amount = 0.05) => 1 + (Math.random() * 2 - 1) * amount;

/** Short filtered noise burst: the "tap" of a piece landing on the board. */
function tap(t, { freq, q = 1.2, gain, dur = 0.05 }) {
  const src = ctx.createBufferSource();
  src.buffer = noiseBuf;
  const bp = ctx.createBiquadFilter();
  bp.type = 'bandpass';
  bp.frequency.value = freq * jitter();
  bp.Q.value = q;
  const g = ctx.createGain();
  g.gain.setValueAtTime(0, t);
  g.gain.linearRampToValueAtTime(gain, t + 0.002);
  g.gain.exponentialRampToValueAtTime(0.0001, t + dur);
  src.connect(bp).connect(g).connect(master);
  src.start(t, Math.random() * 0.5);
  src.stop(t + dur + 0.02);
}

/** Soft sine "body" under the tap, with a small pitch drop so it sounds like wood. */
function thump(t, { freq, gain, dur = 0.11 }) {
  const o = ctx.createOscillator();
  o.type = 'sine';
  const f = freq * jitter();
  o.frequency.setValueAtTime(f * 1.25, t);
  o.frequency.exponentialRampToValueAtTime(f, t + 0.03);
  const g = ctx.createGain();
  g.gain.setValueAtTime(0, t);
  g.gain.linearRampToValueAtTime(gain, t + 0.003);
  g.gain.exponentialRampToValueAtTime(0.0001, t + dur);
  o.connect(g).connect(master);
  o.start(t);
  o.stop(t + dur + 0.02);
}

/** A pure, quiet note with a slow-ish fade, used for the check / finish cues. */
function tone(t, { freq, gain, dur = 0.35, attack = 0.01 }) {
  const o = ctx.createOscillator();
  o.type = 'sine';
  o.frequency.value = freq;
  const g = ctx.createGain();
  g.gain.setValueAtTime(0, t);
  g.gain.linearRampToValueAtTime(gain, t + attack);
  g.gain.exponentialRampToValueAtTime(0.0001, t + dur);
  o.connect(g).connect(master);
  o.start(t);
  o.stop(t + dur + 0.02);
}

const SOUNDS = {
  move(t) {
    tap(t, { freq: 1500, gain: 0.5, dur: 0.045 });
    thump(t, { freq: 190, gain: 0.45 });
  },
  capture(t) {
    tap(t, { freq: 1000, q: 0.9, gain: 0.8, dur: 0.07 });
    thump(t, { freq: 140, gain: 0.6, dur: 0.14 });
    tap(t + 0.045, { freq: 1900, gain: 0.25, dur: 0.03 }); // second, lighter click
  },
  castle(t) {
    SOUNDS.move(t);
    tap(t + 0.085, { freq: 1350, gain: 0.45, dur: 0.045 });
    thump(t + 0.085, { freq: 175, gain: 0.4 });
  },
  check(t) {
    SOUNDS.move(t);
    tone(t + 0.02, { freq: 880, gain: 0.07, dur: 0.22 });
  },
  mate(t) {
    SOUNDS.capture(t);
    tone(t + 0.05, { freq: 392, gain: 0.08, dur: 0.6 });
    tone(t + 0.05, { freq: 523.25, gain: 0.06, dur: 0.6 });
  },
  // Analysis finished: a soft rising two-note chime.
  done(t) {
    tone(t, { freq: 659.25, gain: 0.09, dur: 0.5 });
    tone(t + 0.13, { freq: 880, gain: 0.08, dur: 0.7 });
  },
};

export function play(name) {
  if (!enabled) return;
  const now = performance.now();
  if (now - lastPlay < MIN_GAP_MS) return;
  const fn = SOUNDS[name];
  if (!fn) return;
  if (!ensureContext()) return;
  lastPlay = now;
  fn(ctx.currentTime + 0.005);
}

/** Pick the sound for a move from its SAN text (e.g. "Nxf3+", "O-O", "Qh7#"). */
export function soundForSan(san) {
  if (!san) return 'move';
  if (san.includes('#')) return 'mate';
  if (san.includes('+')) return 'check';
  if (san.startsWith('O-O')) return 'castle';
  if (san.includes('x')) return 'capture';
  return 'move';
}
