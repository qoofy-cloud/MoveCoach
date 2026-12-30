// The coach's voice: plays sentences made by voice-worker.js. The browser's own robotic voices are never used.

import { sentences, speakable } from './voice-text.js';
import { DEFAULT_VOICE, DOWNLOAD_MB, VOICES, canTryKokoro, firstName } from './voices.js';

const LOUDNESS = 0.13; // every voice is brought to the same level
const PAUSE_S = 0.16; // between sentences
const KEEP_CLIPS = 60; // recently spoken sentences are not made twice

let voice = DEFAULT_VOICE;
const listeners = new Set();
let worker = null;
let ctx = null;
let out = null;
let nextId = 0;
let turn = 0; // changes when the coach is told to stop
let line = Promise.resolve();
let freeAt = 0;
let agreed = false;
let playing = new Set();
const waiting = new Map(); // id -> { resolve, key }
const clips = new Map(); // voice and text -> Promise<{ samples, rate } | null>
const status = { state: 'idle', percent: 0, speaking: false, spare: false };

const update = (change) => {
  Object.assign(status, change);
  listeners.forEach((fn) => fn(status));
};
export const voiceStatus = () => status;

/** On mobile data or in data-saving mode the voice is only downloaded once the player asks for it. */
const onMeteredData = () => {
  const c = navigator.connection;
  return !!c && (c.saveData || c.type === 'cellular');
};

function ask(message) {
  if (!worker) {
    worker = new Worker(new URL('./voice-worker.js', import.meta.url), { type: 'module' });
    worker.onmessage = ({ data }) => receive(data);
    worker.onerror = () => {
      for (const id of [...waiting.keys()]) settle(id, null);
      update({ state: 'failed' });
    };
  }
  worker.postMessage(message);
}

function settle(id, clip) {
  const w = waiting.get(id);
  if (!w) return;
  waiting.delete(id);
  if (!clip) clips.delete(w.key);
  w.resolve(clip);
}

function receive(m) {
  if (m.voice && m.voice !== voice) return; // about a voice that is no longer chosen
  if (m.type === 'progress') update({ state: 'loading', percent: m.total ? Math.round((100 * m.loaded) / m.total) : 0 });
  else if (m.type === 'ready') update({ state: 'ready', spare: !!m.spare });
  else if (m.type === 'speech') settle(m.id, m);
  else if (m.type === 'error') {
    settle(m.id, null);
    update({ state: 'failed' });
  }
}

/** Get the voice ready. Pass true when the player chose it. */
export function loadVoice(chosen = false) {
  agreed ||= chosen;
  if (status.state === 'ready' || status.state === 'loading' || (!agreed && onMeteredData())) return;
  update({ state: 'loading', percent: 0 });
  ask({ type: 'load', voice });
}

export function setVoice(name) {
  if (!VOICES[name] || name === voice) return;
  stopSpeaking();
  voice = name;
  status.state = 'idle';
}

export const onVoiceChange = (fn) => listeners.add(fn);

/** The text for a voice on/off button. */
export const voiceLabel = (on) => (!on ? 'Voice: off' : status.state === 'failed' ? 'Voice: no internet' : status.state === 'loading' && status.percent ? `Voice: ${status.percent}%` : 'Voice: on');

/** One sentence about the state of the voice. */
export function voiceNote(on) {
  const mb = DOWNLOAD_MB[canTryKokoro() ? VOICES[voice].engine : 'piper'];
  if (!on) return 'The voice is off.';
  if (status.state === 'failed') return 'The voice could not be loaded, so I will only write. Check your internet connection.';
  if (status.state === 'ready') return status.spare ? 'This device cannot run the natural voices, so a simpler one is used.' : 'The voice is ready. It runs on your device.';
  if (status.state === 'loading') return status.percent >= 100 ? 'Almost ready…' : `Getting the voice ready${status.percent ? `, ${status.percent}%` : ''}. It is downloaded once (${mb} MB).`;
  return `Pick a voice to download it once (${mb} MB).`;
}

/** Fill a menu with all voices. */
export function fillVoiceMenu(select) {
  for (const [engine, label] of [['kokoro', 'Natural'], ['piper', 'Simple']]) {
    const group = document.createElement('optgroup');
    group.label = label;
    for (const [name, v] of Object.entries(VOICES)) if (v.engine === engine) group.append(new Option(v.label, name));
    select.append(group);
  }
}

/** Switch to a voice and let it introduce itself. */
export function tryVoice(name) {
  setVoice(name);
  stopSpeaking();
  loadVoice(true);
  speak(`Hi, I'm ${firstName(name)}. Nice game! Let's find the move that turned it around.`);
}

function makeClip(text) {
  const key = `${voice}|${text}`;
  if (!clips.has(key)) {
    const id = ++nextId;
    clips.set(key, new Promise((resolve) => waiting.set(id, { resolve, key })));
    ask({ type: 'say', id, text, voice });
    if (clips.size > KEEP_CLIPS) clips.delete(clips.keys().next().value);
  }
  return clips.get(key);
}

function playClip({ samples, rate }) {
  let peak = 0;
  let sum = 0;
  let count = 0;
  for (const v of samples) {
    const a = Math.abs(v);
    if (a > peak) peak = a;
    if (a > 0.01) { // silence does not count towards the loudness
      sum += v * v;
      count++;
    }
  }
  const buffer = ctx.createBuffer(1, samples.length, rate);
  buffer.copyToChannel(samples, 0);
  const level = ctx.createGain();
  level.gain.value = Math.min(LOUDNESS / Math.sqrt(sum / (count || 1) || 1), 0.9 / (peak || 1));
  const src = ctx.createBufferSource();
  src.buffer = buffer;
  src.connect(level).connect(out);
  const at = Math.max(ctx.currentTime + 0.02, freeAt);
  freeAt = at + buffer.duration + PAUSE_S;
  src.start(at);
  playing.add(src);
  update({ speaking: true });
  src.onended = () => {
    playing.delete(src);
    if (!playing.size) update({ speaking: false });
  };
}

/** Browsers keep sound paused until the page is clicked, and some pause it again later. */
function wake() {
  if (ctx && ctx.state !== 'running') ctx.resume().catch(() => {});
}
for (const type of ['pointerdown', 'keydown']) globalThis.addEventListener?.(type, wake, { capture: true });

/** Say something. Without the natural voice the coach stays silent; everything is in the chat as well. */
export function speak(text) {
  const mine = turn;
  const parts = sentences(speakable(text));
  loadVoice();
  if (status.state === 'idle') return; // waiting for permission to use mobile data
  if (!ctx) {
    ctx = new (window.AudioContext || window.webkitAudioContext)();
    out = ctx.createDynamicsCompressor(); // evens out loud and quiet words
    out.threshold.value = -20;
    out.ratio.value = 3;
    out.connect(ctx.destination);
  }
  wake();
  for (const part of parts) {
    const clip = makeClip(part);
    line = line.then(async () => {
      const ready = await clip;
      if (mine === turn && ready) playClip(ready);
    }).catch(() => {});
  }
}

export function stopSpeaking() {
  turn++;
  freeAt = 0;
  line = Promise.resolve();
  const ids = [...waiting.keys()];
  if (ids.length) worker?.postMessage({ type: 'drop', ids });
  ids.forEach((id) => settle(id, null));
  for (const src of playing) src.stop();
  playing = new Set();
  if (status.speaking) update({ speaking: false });
}
