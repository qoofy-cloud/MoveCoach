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
export function parseInfoLine(line) {
  if (typeof line !== 'string' || !line.startsWith('info ')) return null;
  if (!/\bscore\b/.test(line) || /\b(lowerbound|upperbound)\b/.test(line)) return null;
  const depth = /\bdepth (\d+)/.exec(line);
  const cp = /\bscore cp (-?\d+)/.exec(line);
  const mate = /\bscore mate (-?\d+)/.exec(line);
  if (!depth || (!cp && !mate)) return null;
  const pvIdx = line.indexOf(' pv ');
  const pv = pvIdx >= 0 ? line.slice(pvIdx + 4).trim().split(/\s+/).filter(Boolean) : [];
  const multipv = /\bmultipv (\d+)/.exec(line);
  if (multipv && multipv[1] !== '1') return null;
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
  async analyze(fen, { depth, movetimeMs }) {
    await this.init();
    let last = null;
    const done = new Promise((resolve, reject) => {
      this.pending = { reject };
      this.handler = (line) => {
        const info = parseInfoLine(line);
        if (info && (!last || info.depth >= last.depth)) last = info;
        if (line.startsWith('bestmove')) {
          this.handler = null;
          this.pending = null;
          resolve(parseBestMove(line));
        }
      };
    });
    this._send(`position fen ${fen}`);
    this._send(`go depth ${depth} movetime ${movetimeMs}`);
    const bestmove = await done;
    if (!last) throw new Error('The engine returned no evaluation for this position.');
    return { score: last.score, bestmove: bestmove ?? last.pv[0] ?? null, pv: last.pv, depth: last.depth, nodes: last.nodes };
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
