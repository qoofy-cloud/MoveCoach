// Minimal test harness that runs in both the browser (tests.html) and Node (run-node.mjs).

const tests = [];
export function test(name, fn) {
  tests.push({ name, fn });
}

export const assert = {
  ok(v, msg = 'expected truthy') {
    if (!v) throw new Error(msg);
  },
  equal(a, b, msg) {
    if (a !== b) throw new Error(msg || `expected ${JSON.stringify(b)} but got ${JSON.stringify(a)}`);
  },
  deepEqual(a, b, msg) {
    const x = JSON.stringify(a);
    const y = JSON.stringify(b);
    if (x !== y) throw new Error(msg || `expected ${y} but got ${x}`);
  },
  near(a, b, eps = 1e-6, msg) {
    if (!(Math.abs(a - b) <= eps)) throw new Error(msg || `expected ${a} to be within ${eps} of ${b}`);
  },
  match(s, re, msg) {
    if (!re.test(s)) throw new Error(msg || `expected ${JSON.stringify(s)} to match ${re}`);
  },
  throws(fn, re, msg) {
    try {
      fn();
    } catch (e) {
      if (re && !re.test(e.message)) throw new Error(msg || `threw "${e.message}", expected ${re}`);
      return e;
    }
    throw new Error(msg || 'expected function to throw');
  },
  async rejects(promiseOrFn, check, msg) {
    try {
      await (typeof promiseOrFn === 'function' ? promiseOrFn() : promiseOrFn);
    } catch (e) {
      if (check && !check(e)) throw new Error(msg || `rejected with unexpected error: ${e.name}: ${e.message}`);
      return e;
    }
    throw new Error(msg || 'expected promise to reject');
  },
};

export async function runAll(onResult = () => {}) {
  const results = [];
  for (const t of tests) {
    const r = { name: t.name, ok: true, error: null };
    try {
      await t.fn();
    } catch (e) {
      r.ok = false;
      r.error = e?.stack?.split('\n').slice(0, 3).join(' | ') || String(e);
    }
    results.push(r);
    onResult(r);
  }
  return { passed: results.filter((r) => r.ok).length, failed: results.filter((r) => !r.ok).length, results };
}
