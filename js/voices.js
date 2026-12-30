// The voices the coach can use.
//
// kokoro: natural voices. One model of 92 MB for all of them; needs a computer with a graphics chip the browser can use.
// piper:  simpler voices, 63 MB each, for every other device. `spare` names the one that steps in for a natural voice.

export const VOICES = {
  heart: { label: 'Heart (American woman)', engine: 'kokoro', id: 'af_heart', spare: 'kristin' },
  bella: { label: 'Bella (American woman)', engine: 'kokoro', id: 'af_bella', spare: 'kristin' },
  michael: { label: 'Michael (American man)', engine: 'kokoro', id: 'am_michael', spare: 'john' },
  puck: { label: 'Puck (American man)', engine: 'kokoro', id: 'am_puck', spare: 'john' },
  emma: { label: 'Emma (British woman)', engine: 'kokoro', id: 'bf_emma', spare: 'cori' },
  george: { label: 'George (British man)', engine: 'kokoro', id: 'bm_george', spare: 'john' },
  kristin: { label: 'Kristin (American woman)', engine: 'piper', id: 'en_US/kristin/medium/en_US-kristin-medium' },
  john: { label: 'John (American man)', engine: 'piper', id: 'en_US/john/medium/en_US-john-medium' },
  cori: { label: 'Cori (British woman)', engine: 'piper', id: 'en_GB/cori/medium/en_GB-cori-medium' },
};
export const DEFAULT_VOICE = 'heart';
export const DOWNLOAD_MB = { kokoro: 92, piper: 63 };
export const firstName = (name) => VOICES[name].label.split(' ')[0];

/** Phones and tablets get the simpler voice: the big model could use up their memory. */
export const canTryKokoro = (nav = globalThis.navigator) =>
  !!nav?.gpu && !/Android|iPhone|iPad|Mobile/i.test(nav.userAgent) && !(nav.maxTouchPoints > 1 && /Macintosh/.test(nav.userAgent));

/** Turn eSpeak's sounds into the ones Kokoro was trained on (rules from kokoro.js, Apache-2.0). */
export function kokoroSounds(sounds, british = false) {
  const s = sounds.replace(/ʲ/g, 'j').replace(/r/g, 'ɹ').replace(/x/g, 'k').replace(/ɬ/g, 'l')
    .replace(/(?<=[a-zɹː])(?=hˈʌndɹɪd)/g, ' ').replace(/ z(?=[;:,.!? ]|$)/g, 'z');
  return (british ? s : s.replace(/(?<=nˈaɪn)ti(?!ː)/g, 'di')).trim();
}

/** Kokoro's input: every sound as a number with a 0 at both ends. The model takes at most 510 sounds at once. */
export const kokoroIds = (sounds, vocab) => [0, ...[...sounds].map((c) => vocab[c]).filter((v) => v != null).slice(0, 509), 0];
