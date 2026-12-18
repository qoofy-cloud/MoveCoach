// Optional: run the unit tests in Node 18+ (no dependencies):  node tests/run-node.mjs
// The same tests run in a browser by opening tests/tests.html through a local web server.
// The cache test needs localStorage, so we install a tiny in-memory stand-in.
const mem = new Map();
globalThis.localStorage ??= {
  getItem: (k) => (mem.has(k) ? mem.get(k) : null),
  setItem: (k, v) => void mem.set(k, String(v)),
  removeItem: (k) => void mem.delete(k),
};
const { runAll } = await import('./harness.js');
await import('./tests.js');
const res = await runAll((r) => console.log((r.ok ? 'PASS ' : 'FAIL ') + r.name + (r.ok ? '' : '\n     ' + r.error)));
console.log(`\n${res.passed} passed, ${res.failed} failed`);
process.exit(res.failed ? 1 : 0);
