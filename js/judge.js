// Full-strength ratings of single positions, one search at a time. Repeated questions are free.

import { Engine } from './engine.js';
import { terminalScore } from './analyzer.js';
import { engineScoreToWhite } from './classify.js';

export class Judge {
  constructor(preset) {
    this.preset = preset;
    this.known = new Map();
    this.queue = Promise.resolve();
    this.engine = null;
    this.stopped = false;
  }

  /** Resolves with { score (White's view), best, pv }. */
  rate(fen) {
    if (this.known.has(fen)) return this.known.get(fen);
    const job = this.queue.then(async () => {
      if (this.stopped) throw new Error('stopped');
      const over = terminalScore(fen);
      if (over) return { score: over, best: null, pv: [] };
      this.engine ??= new Engine({ cleanStart: false, hashMb: 16 });
      const r = await this.engine.analyze(fen, this.preset);
      return { score: engineScoreToWhite(r.score, fen.split(' ')[1]), best: r.bestmove, pv: r.pv };
    });
    this.known.set(fen, job);
    this.queue = job.catch(() => { this.known.delete(fen); });
    return job;
  }

  stop() {
    this.stopped = true;
    this.engine?.cancel();
    this.engine = null;
  }
}
