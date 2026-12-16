// Run sequentially from the repository root, with and without --baseline:
// node tests/sources/node/loader-cache-benchmark.mjs [--baseline] [--first-gap]
// Replay only the sizes and cache overlap, never the actual artifacts.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { registerHooks } from 'node:module';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { managedLoaderSpec } from '../../../backend/runtime/managed-loader-spec.js';
import { loaderLibraries } from '../../../backend/sources/loader-library-pins.mjs';
import { fixture } from '../pinned-tls-fixture.mjs';

const baseline = process.argv.includes('--baseline');
if (baseline) {
  const originals = new Map(['loader-libraries', 'pack-window', 'transfer-center'].map(name => {
    const file = 'backend/sources/' + name + '.mjs';
    return [new URL('../../../' + file, import.meta.url).href,
      execFileSync('git', ['show', 'f37b2b4ef711bfc3f5b79c46dee2735ae5ec72d5:' + file], { encoding: 'utf8' })];
  }));
  registerHooks({ load(url, context, next) {
    return originals.has(url) ? { shortCircuit: true, format: 'module', source: originals.get(url) } : next(url, context);
  } });
}
const { TransferCenter } = await import('../../../backend/sources/transfer-center.mjs');
const { prepareLoaderLibraries } = await import('../../../backend/sources/loader-libraries.mjs');
const previous = new Set(loaderLibraries(managedLoaderSpec('neoforge', '1.21.1')).map(e => e.sha256));
const external = loaderLibraries(managedLoaderSpec('forge', '1.20.1')).filter(e => !e.bundled);
// Isolate the first miss/hit/miss triplet under slower connections to
// measure the unused lane without timing 52 unrelated file publications.
const firstGap = process.argv.includes('--first-gap');
if (firstGap) external.length = 3;
// One fixture TLS host covered by the local certificate. Use synthetic pins.
const spec = managedLoaderSpec('neoforge', '26.3');
const bodies = external.map((e, i) => Buffer.alloc(e.size, i + 1));
const digest = (body, algo) => createHash(algo).update(body).digest('hex');
const rows = bodies.map((body, i) => ['maven', 'dev.fixture:lib' + i + ':1', body.length,
  digest(body, 'sha1'), digest(body, 'sha256')]);
const entries = loaderLibraries(spec, rows);
const resolver = async () => [{ address: '93.184.216.34', family: 4 }];

for (const parallelism of firstGap ? [2] : [2, 4]) for (const mode of ['mixed', 'reverse', 'cold']) {
  test(mode + ' x' + parallelism, async t => {
    const events = [];
    let active = 0, peak = 0;
    const { root, sockets } = await fixture(t, async (req, res) => {
      const index = entries.findIndex(e => new URL(e.url).pathname === req.url);
      const body = bodies[index];
      events.push({ index, start: performance.now() });
      peak = Math.max(peak, ++active);
      res.on('close', () => active--);
      res.writeHead(200, { 'content-length': body.length });
      await sleep(18);
      const block = 64 * 1024;
      for (let offset = 0; offset < body.length; offset += block) {
        // Swap the fast and slow responses halfway through each body.
        const fast = (index === 0) === (offset < body.length / 2);
        const interval = mode === 'reverse' ? (fast ? 1 : 5) : 3;
        if (offset) await sleep(interval * (firstGap ? 4 : 1));
        res.write(body.subarray(offset, offset + block));
      }
      res.end();
    });
    const center = new TransferCenter(root);
    await center.initialize();
    await center.configure({ parallelism });
    const missing = [];
    for (const [i, entry] of entries.entries()) {
      if (mode === 'cold' || !previous.has(external[i].sha256)) { missing.push(i); continue; }
      const dir = join(root, 'cache', 'loader-libraries', entry.sha256);
      await mkdir(dir, { recursive: true, mode: 0o700 });
      await writeFile(join(dir, 'blob'), bodies[i], { mode: 0o400 });
    }
    const job = await mkdtemp(join(root, 'job-')), work = join(job, 'work');
    await mkdir(work);
    const op = { kind: 'core.installer.install', id: 'sample', instanceId: 'fixture',
      controller: new AbortController(), state: 'running', cancellable: true, progress: {} };
    center.register(op);
    const start = performance.now();
    const result = await prepareLoaderLibraries({ managerRoot: root, job, work, spec, resolver,
      signal: op.controller.signal, progress(p) { op.progress = p; },
    }, rows).finally(() => center.finish(op));
    const elapsedMs = Math.round(performance.now() - start);
    const [{ receivedBytes, libraries }] = center.list();
    assert.deepEqual(result, entries);
    assert.deepEqual(events.map(e => e.index).sort((a, b) => a - b), missing);
    assert.equal(receivedBytes, missing.reduce((sum, i) => sum + bodies[i].length, 0));
    assert.equal(libraries.verifiedBytes, bodies.reduce((sum, b) => sum + b.length, 0));
    assert.equal(peak, firstGap && baseline && mode !== 'cold' ? 1 : parallelism);
    assert.ok(sockets.every(s => s.destroyed));
    t.diagnostic(JSON.stringify({ baseline, firstGap, mode, parallelism, elapsedMs, secondMs: Math.round(events[1].start - start),
      peak, requests: events.length, receivedBytes, verifiedBytes: libraries.verifiedBytes }));
  });
}
