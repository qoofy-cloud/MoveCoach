// Turns text into speech on this device, away from the page so nothing stutters.
// Steps: eSpeak NG (phonemizer) turns words into sounds, a voice model (Kokoro or Piper) turns the sounds into audio.
// The programs come from this site; the voice models come from Hugging Face once and are then kept by the browser.

import { phonemize } from '../vendor/phonemizer/phonemizer.js';
import { phonemeIds, splitForSpeech } from './voice-text.js';
import { VOICES, canTryKokoro, kokoroIds, kokoroSounds } from './voices.js';

// fixed versions, so a voice cannot change unnoticed
const PIPER = 'https://huggingface.co/rhasspy/piper-voices/resolve/b35e8d70c72a6e090b48d2886a80bce91d8a9593/en/';
const KOKORO = 'https://huggingface.co/onnx-community/Kokoro-82M-v1.0-ONNX/resolve/1939ad2a8e416c0acfeecc08a694d14ef25f2231/';
const CACHE = 'movecoach-voice-v1';
const TOO_SLOW = 1.5; // seconds of work per second of speech: slower than this means long silences

class NetworkError extends Error {}

async function download(url, onProgress) {
  const store = await caches.open(CACHE).catch(() => null); // not available in some private windows
  const kept = await store?.match(url);
  if (kept) return kept.arrayBuffer();
  const parts = [];
  try {
    const res = await fetch(url);
    if (!res.ok) throw new Error(`download failed (${res.status})`);
    const total = Number(res.headers.get('content-length')) || 0;
    let loaded = 0;
    for (const reader = res.body.getReader(); ;) {
      const { done, value } = await reader.read();
      if (done) break;
      parts.push(value);
      loaded += value.length;
      onProgress?.(loaded, total);
    }
  } catch (e) {
    throw new NetworkError(String(e?.message ?? e));
  }
  const blob = new Blob(parts);
  await store?.put(url, new Response(blob)).catch(() => {}); // no space left: it is downloaded again next time
  return blob.arrayBuffer();
}
const json = async (url) => JSON.parse(new TextDecoder().decode(await download(url)));

/** Run `make` once per key; a failure may be tried again. */
const made = new Map();
function once(key, make) {
  if (!made.has(key)) {
    const job = make();
    made.set(key, job);
    job.catch(() => made.delete(key));
  }
  return made.get(key);
}

async function soundsOf(text, language) {
  let sounds = '';
  for (const part of splitForSpeech(text)) sounds += part.words ? (await phonemize(part.words, language)).join(' ') : part.mark;
  return sounds;
}

async function library(folder, file) {
  const ort = await import(`../vendor/${folder}/${file}`);
  ort.env.wasm.wasmPaths = new URL(`../vendor/${folder}/`, import.meta.url).href;
  ort.env.wasm.numThreads = 1;
  ort.env.logLevel = 'error';
  return ort;
}

// ------------------------------------------------------------------ Piper
const piper = (id, onProgress) => once(id, async () => {
  const ort = await library('onnxruntime', 'ort.wasm.min.mjs');
  const config = await json(`${PIPER}${id}.onnx.json`);
  const session = await ort.InferenceSession.create(new Uint8Array(await download(`${PIPER}${id}.onnx`, onProgress)), { executionProviders: ['wasm'], logSeverityLevel: 3 });
  const { noise_scale: noise, length_scale: length, noise_w: rhythm } = config.inference;
  return async (text) => {
    const ids = phonemeIds(await soundsOf(text, config.espeak.voice), config.phoneme_id_map);
    const result = await session.run({
      input: new ort.Tensor('int64', BigInt64Array.from(ids, BigInt), [1, ids.length]),
      input_lengths: new ort.Tensor('int64', BigInt64Array.of(BigInt(ids.length)), [1]),
      scales: new ort.Tensor('float32', Float32Array.of(noise, length, rhythm), [3]),
    });
    return { samples: Float32Array.from(Object.values(result)[0].data), rate: config.audio.sample_rate };
  };
});

// ------------------------------------------------------------------ Kokoro
const STYLE = 256;

const kokoroModel = (onProgress) => once('kokoro', async () => {
  const adapter = canTryKokoro() && (await navigator.gpu.requestAdapter());
  if (!adapter || adapter.info?.isFallbackAdapter || adapter.isFallbackAdapter) throw new Error('no graphics chip');
  const { prepareModel } = await import('./kokoro-model.js');
  const ort = await library('onnxruntime-webgpu', 'ort.webgpu.min.mjs');
  const { model: { vocab } } = await json(`${KOKORO}tokenizer.json`);
  const halves = prepareModel(new Uint8Array(await download(`${KOKORO}onnx/model_quantized.onnx`, onProgress)));
  const plan = await ort.InferenceSession.create(halves.plan, { executionProviders: ['wasm'], logSeverityLevel: 3 });
  const sound = await ort.InferenceSession.create(halves.sound, { executionProviders: ['webgpu'], logSeverityLevel: 3 });
  const run = async (styles, text, british) => {
    const ids = kokoroIds(kokoroSounds(await soundsOf(text, british ? 'en' : 'en-us'), british), vocab);
    const at = (ids.length - 2) * STYLE; // a voice has its own style for every sentence length
    const style = new ort.Tensor('float32', styles.slice(at, at + STYLE), [1, STYLE]);
    const planned = await plan.run({
      input_ids: new ort.Tensor('int64', BigInt64Array.from(ids, BigInt), [1, ids.length]), style, speed: new ort.Tensor('float32', Float32Array.of(1), [1]),
    });
    const { waveform } = await sound.run({ ...planned, style });
    const samples = Float32Array.from(waveform.data);
    if (!samples.length || !Number.isFinite(samples.reduce((a, v) => a + v, 0))) throw new Error('no usable sound');
    return { samples, rate: 24000 };
  };
  // the first sentence prepares the graphics chip, the second shows how fast it is
  const styles = await stylesOf(VOICES.heart.id);
  await run(styles, 'Let us look at your game together.');
  const t = performance.now();
  const { samples, rate } = await run(styles, 'Let us look at your game together.');
  if ((performance.now() - t) / 1000 > TOO_SLOW * (samples.length / rate)) throw new Error('too slow');
  return run;
});
const stylesOf = (id) => once(id, async () => new Float32Array(await download(`${KOKORO}voices/${id}.bin`)));

/** The function that speaks with this voice. Where the natural voice cannot run, its spare steps in. */
const spares = new Set();
async function speaker(name) {
  const { engine, id, spare } = VOICES[name];
  const onProgress = (loaded, total) => postMessage({ type: 'progress', voice: name, loaded, total });
  if (engine === 'kokoro' && !spares.has('all')) {
    try {
      const [run, styles] = [await kokoroModel(onProgress), await stylesOf(id)];
      return (text) => run(styles, text, id.startsWith('b'));
    } catch (e) {
      if (e instanceof NetworkError) throw e;
      useSpares(e);
    }
  }
  return piper(engine === 'kokoro' ? VOICES[spare].id : id, onProgress);
}
function useSpares(e) {
  spares.add('all');
  made.delete('kokoro');
  console.info(`Natural voice not available: ${e?.message ?? e}`);
}

const dropped = new Set();
let queue = Promise.resolve();
onmessage = ({ data }) => {
  if (data.type === 'drop') {
    data.ids.forEach((id) => dropped.add(id));
    return;
  }
  queue = queue.then(async () => {
    await new Promise((r) => setTimeout(r)); // let a waiting "drop" message in first
    if (dropped.delete(data.id)) return;
    const natural = () => VOICES[data.voice].engine === 'kokoro' && !spares.has('all');
    try {
      let say = await speaker(data.voice);
      if (data.type === 'load') {
        postMessage({ type: 'ready', voice: data.voice, spare: VOICES[data.voice].engine === 'kokoro' && !natural() });
        return;
      }
      const t = performance.now();
      let clip;
      try {
        clip = await say(data.text);
      } catch (e) {
        if (!natural()) throw e;
        useSpares(e); // the graphics chip gave up, for example after the computer slept
        say = await speaker(data.voice);
        clip = await say(data.text);
        postMessage({ type: 'ready', voice: data.voice, spare: true });
      }
      postMessage({ type: 'speech', id: data.id, ...clip, ms: performance.now() - t }, [clip.samples.buffer]);
    } catch (e) {
      postMessage({ type: 'error', id: data.id, voice: data.voice, message: String(e?.message ?? e) });
    }
  });
};
