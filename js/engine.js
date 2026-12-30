// Thin UCI wrapper around the single-threaded "lite" Stockfish WASM build (Stockfish.js).
// The engine runs inside a Web Worker loaded from a local file, so the page stays responsive and
// no special server headers (COOP/COEP) are needed.

import { CONFIG } from './config.js';

export class CancelledError extends Error {
  constructor() {
    super('Analysis cancelled');
    this.name = 'CancelledError';
  }
}

/** Parse one UCI "info" line. Returns null for lines that carry no usable score (or bound scores). */
export function parseInfoLine(line, pvNumber = 1) {
  if (typeof line !== 'string' || !line.startsWith('info ')) return null;
  if (!/\bscore\b/.test(line) || /\b(lowerbound|upperbound)\b/.test(line)) return null;
  const depth = /\bdepth (\d+)/.exec(line);
  const cp = /\bscore cp (-?\d+)/.exec(line);
  const mate = /\bscore mate (-?\d+)/.exec(line);
  if (!depth || (!cp && !mate)) return null;
  const pvIdx = line.indexOf(' pv ');
  const pv = pvIdx >= 0 ? line.slice(pvIdx + 4).trim().split(/\s+/).filter(Boolean) : [];
  const multipv = /\bmultipv (\d+)/.exec(line);
  if ((multipv ? Number(multipv[1]) : 1) !== pvNumber) return null;
  return {
    depth: Number(depth[1]),
    score: cp ? { cp: Number(cp[1]) } : { mate: Number(mate[1]) },
    pv,
    nodes: Number(/\bnodes (\d+)/.exec(line)?.[1] ?? 0),
  };
}

export function parseBestMove(line) {
  const m = /^bestmove\s+(\S+)/.exec(line);
  if (!m) return null;
  return m[1] === '(none)' || m[1] === '0000' ? null : m[1];
}

export class Engine {
  constructor(opts = {}) {
    this.workerUrl = opts.workerUrl ?? CONFIG.engine.workerUrl;
    this.hashMb = opts.hashMb ?? CONFIG.engine.hashMb;
    // Searching from an empty hash makes results independent of scheduling (needed when several
    // engines share the work). A lone engine can reuse its hash, which is faster.
    this.cleanStart = opts.cleanStart ?? true;
    this.WorkerImpl = opts.WorkerImpl ?? globalThis.Worker;
    this.worker = null;
    this.ready = null;
    this.handler = null; // current line listener
    this.pending = null; // { reject }
  }

  _send(cmd) {
    this.worker.postMessage(cmd);
  }

  _spawn() {
    if (!this.WorkerImpl) throw new Error('This browser does not support Web Workers.');
    this.worker = new this.WorkerImpl(this.workerUrl);
    this.worker.onmessage = (ev) => {
      const line = typeof ev.data === 'string' ? ev.data : ev.data?.data;
      if (typeof line === 'string' && this.handler) this.handler(line);
    };
    this.worker.onerror = (ev) => {
      const err = new Error(
        'The chess engine failed to load. Make sure the files in vendor/stockfish/ are served (see README).',
      );
      err.detail = ev?.message;
      if (this.pending) {
        const p = this.pending;
        this.pending = null;
        p.reject(err);
      }
      this.failed = err;
    };
  }

  _waitFor(predicate, timeoutMs, what) {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.handler = null;
        this.pending = null;
        reject(new Error(`The chess engine did not respond (${what}).`));
      }, timeoutMs);
      this.pending = {
        reject: (e) => {
          clearTimeout(timer);
          reject(e);
        },
      };
      this.handler = (line) => {
        if (predicate(line)) {
          clearTimeout(timer);
          this.handler = null;
          this.pending = null;
          resolve(line);
        }
      };
    });
  }

  /** Start the worker and complete the UCI handshake. Safe to call repeatedly. */
  init() {
    if (this.ready) return this.ready;
    this.ready = (async () => {
      this.failed = null;
      this._spawn();
      const uciok = this._waitFor((l) => l === 'uciok', CONFIG.engine.initTimeoutMs, 'uci');
      this._send('uci');
      await uciok;
      this._send(`setoption name Hash value ${this.hashMb}`);
      const ok = this._waitFor((l) => l === 'readyok', CONFIG.engine.initTimeoutMs, 'isready');
      this._send('isready');
      await ok;
    })().catch((e) => {
      this.terminate();
      throw e;
    });
    return this.ready;
  }

  /**
   * Search `fen`. Resolves with { score (side-to-move POV), bestmove, pv, depth, nodes }.
   * `movetimeMs` is a hard safety cap per position.
   */
  async analyze(fen, { depth, movetimeMs, multipv = 1, skill = null }) {
    await this.init();
    // Start every search from a clean slate (empty hash). Otherwise the answer for a position would
    // depend on what the same engine searched before, so results would change with scheduling.
    if (this.cleanStart) {
      const ready = this._waitFor((l) => l === 'readyok', CONFIG.engine.initTimeoutMs, 'isready');
      this._send('ucinewgame');
      this._send('isready');
      await ready;
    }
    let last = null;
    let second = null;
    const byDepth = new Map(); // depth -> { first, second }, to compare lines of equal depth
    const done = new Promise((resolve, reject) => {
      this.pending = { reject };
      this.handler = (line) => {
        const info = parseInfoLine(line);
        if (info && (!last || info.depth >= last.depth)) last = info;
        const alt = multipv > 1 ? parseInfoLine(line, 2) : null;
        if (multipv > 1 && (info || alt)) {
          const d = (info ?? alt).depth;
          byDepth.set(d, { ...byDepth.get(d), ...(info ? { first: info } : { second: alt }) });
        }
        if (line.startsWith('bestmove')) {
          this.handler = null;
          this.pending = null;
          resolve(parseBestMove(line));
        }
      };
    });
    this._send(`setoption name MultiPV value ${multipv}`);
    if (skill != null) this._send(`setoption name Skill Level value ${skill}`); // weaker play for practice games
    this._send(`position fen ${fen}`);
    this._send(`go depth ${depth} movetime ${movetimeMs}`);
    const bestmove = await done;
    if (!last) throw new Error('The engine returned no evaluation for this position.');
    const pair = [...byDepth.values()].reverse().find((p) => p.first && p.second);
    if (pair) {
      last = pair.first;
      second = pair.second;
    }
    return { score: last.score, bestmove: bestmove ?? last.pv[0] ?? null, pv: last.pv, depth: last.depth, nodes: last.nodes, second };
  }

  /** Abort the current search (rejects the pending promise) and stop the worker. */
  cancel() {
    const p = this.pending;
    this.pending = null;
    this.handler = null;
    this.terminate();
    if (p) p.reject(new CancelledError());
  }

  terminate() {
    try {
      this.worker?.terminate();
    } catch {
      /* ignore */
    }
    this.worker = null;
    this.ready = null;
  }
}

/**
 * Several independent engines working side by side. Positions of a game do not depend on each
 * other, so searching them in parallel is a near-linear speed-up (one engine per spare CPU core).
 * Same interface as Engine (analyze / cancel / terminate), plus `size`.
 */
export class EnginePool {
  constructor(size = 1, opts = {}) {
    this.size = Math.max(1, size | 0);
    // memory per engine: keep the hash small when several run at once
    const hashMb = opts.hashMb ?? (this.size > 1 ? 16 : CONFIG.engine.hashMb);
    this.engines = Array.from({ length: this.size }, () => new Engine({ cleanStart: this.size > 1, ...opts, hashMb }));
    this.free = [...this.engines];
    this.waiters = [];
  }

  /**
   * A sensible pool size for this device. "Cores" here are threads, usually two per real core, and engines
   * sharing a core gain little: so one engine per real core, at most 8, and at most 4 if memory is short.
   */
  static defaultSize({ hardwareConcurrency: cores = 2, deviceMemory: gb = 8 } = globalThis.navigator ?? {}) {
    return Math.max(1, Math.min(cores - 1, Math.max(4, cores >> 1), gb >= 8 ? 8 : 4));
  }

  _take() {
    if (this.free.length) return Promise.resolve(this.free.pop());
    return new Promise((resolve, reject) => this.waiters.push({ resolve, reject }));
  }

  _give(engine) {
    const w = this.waiters.shift();
    if (w) w.resolve(engine);
    else this.free.push(engine);
  }

  async analyze(fen, preset) {
    const engine = await this._take();
    try {
      return await engine.analyze(fen, preset);
    } finally {
      this._give(engine);
    }
  }

  cancel() {
    const waiting = this.waiters.splice(0);
    for (const e of this.engines) e.cancel();
    for (const w of waiting) w.reject(new CancelledError());
  }

  terminate() {
    for (const e of this.engines) e.terminate();
  }
}
