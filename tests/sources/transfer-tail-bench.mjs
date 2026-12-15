// node --test tests/sources/transfer-tail-bench.mjs (requires the 0.56 Git object).
// Same origin, bytes, timing policy and disk path scheme for both implementations.
// Only the TLS transport is replaced by HTTP on loopback; no external requests.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { after } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { fixture, digest, MiB } from './transfer-fixture.mjs';

const revision = '2d4e69964f4fcfc34a421bd749a495ad5db755ab';
const KiB = 1024;

async function baseline() {
  const cwd = fileURLToPath(new URL('../../', import.meta.url));
  const root = await mkdtemp(join(tmpdir(), 'blockisle-tail-before-'));
  after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, 'core'));
  await mkdir(join(root, 'sources'));
  const modules = ['catalog', 'http', 'transfer-center', 'transfer-store', 'transfer-checkpoint',
    'transfer-rate', 'bandwidth', 'pack-window', 'verified-transfer', 'download-budget',
    'range-transfer', 'range-balance', 'range-progress', 'range-space'];
  for (const name of ['package.json', 'core/errors.js', ...modules.map(name => 'sources/' + name + '.mjs')]) {
    await writeFile(join(root, name), execFileSync('git', ['show', revision + ':backend/' + name], { cwd }));
  }
  return {
    Center: (await import(pathToFileURL(join(root, 'sources/transfer-center.mjs')))).TransferCenter,
    download: (await import(pathToFileURL(join(root, 'sources/verified-transfer.mjs')))).downloadWithRetries,
  };
}

async function sample(t, name, version, transport) {
  const slow = name === 'slow-source';
  const bursts = name === 'bursts' || name === 'bursts-late';
  const size = slow ? 8 * MiB : 56_880_250;
  const lanes = slow ? 2 : 4;
  const chunkBytes = 16 * KiB;
  const end = Math.floor(size / lanes);
  const tail = name === 'small' ? 192 * KiB : 1_380_000;
  const cut = Math.floor((end - tail) / chunkBytes) * chunkBytes;
  let tailAt, replacementAt, firstEnd = 0;
  const policy = n => {
    if (n >= lanes) {
      replacementAt = performance.now();
      return name === 'worse-peer' ? { delay: 200, chunkBytes } : { delay: 1 };
    }
    if (name === 'uniform') return { delay: 2 };
    // Finish the siblings slightly later to move a fourth burst inside
    // the two observation windows without changing the slow stream.
    if (n) return slow ? { delay: 125, chunkBytes: 32 * KiB } : { delay: name === 'bursts-late' ? 5 : 2 };
    return {
      // Reach the tail before the peers close, so the first slow window
      // does not straddle the fast prefix according to timer jitter.
      chunkBytes, delay: slow ? 62 : 0,
      mapChunk(chunk, offset) {
        // Track exactly how far the old response got on the server. Its
        // last write can already be in flight when the client closes it.
        firstEnd = offset + chunk.length;
        if (offset >= cut - chunkBytes) {
          tailAt ??= performance.now();
          if (name === 'silence') {
            // One delayed packet disarms the 12 s fast-idle rule. Nothing
            // further arrives until the unchanged ordinary timeout fires.
            this.delay = offset < cut ? 3250 : 0;
            this.stopAfter = cut + chunkBytes;
          } else if (bursts) {
            this.delay = (offset + chunkBytes - cut) % (192 * KiB) === 0 ? 1550 : 1;
          } else this.delay = 150;
        }
        return chunk;
      },
    };
  };
  const f = await fixture(t, { ...transport, size, policy });
  await f.center.configure({ parallelism: lanes });
  const file = f.task();
  const start = performance.now();
  const result = await file.start();
  const finish = performance.now();
  const row = file.view();
  assert.equal(digest(await readFile(file.dest)), f.sha256);
  assert.equal(row.receivedBytes, size);
  assert.equal(row.bytes, size);
  assert.ok(f.peak() <= lanes);
  assert.equal(f.requests.length, lanes + Number(Boolean(replacementAt)));
  let inFlight = 0;
  if (replacementAt) {
    const last = f.requests.at(-1);
    assert.equal(last.guard, '"release1"');
    assert.equal(last.end, end);
    assert.ok(last.start >= cut && last.start < end);
    assert.equal(f.requests[0].start, 0);
    assert.equal(f.requests[0].end, end);
    // Only the slow first response can have queued bytes that the client
    // never consumed. A burst sends at most twelve chunks in one tick group.
    inFlight = firstEnd - last.start;
    assert.ok(inFlight >= 0 && inFlight <= (bursts ? 12 : 1) * chunkBytes);
  }
  assert.equal(f.sent(), size + inFlight);
  if (['uniform', 'small', 'slow-source'].includes(name)) assert.equal(f.requests.length, lanes);
  assert.deepEqual(await f.leftovers(), []);
  const ms = Math.round(finish - start);
  t.diagnostic(JSON.stringify({ name, version, ms, tailMs: tailAt && Math.round(finish - tailAt),
    replacementMs: replacementAt && Math.round(replacementAt - tailAt), peak: f.peak(),
    requests: f.requests.length, attempts: result.attempts, slowRestarts: row.slowRestarts ?? 0,
    bytes: row.receivedBytes, extraBytes: row.receivedBytes - size, serverBytes: f.sent(), inFlight }));
}

const old = await baseline();
for (const name of ['steady', 'bursts', 'bursts-late', 'silence', 'small', 'uniform', 'slow-source', 'worse-peer']) {
  for (const [version, transport] of [[revision.slice(0, 8), old], ['current', {}]]) {
    test(name + ' ' + version, t => sample(t, name, version, transport));
  }
}
