// Offline before/after, run manually with node --test. Only the loopback HTTP
// transport and temporary synthetic files are used. No real data root is read.
import assert from 'node:assert/strict';
import test from 'node:test';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { fixture, MiB, digest, data, url } from './transfer-fixture.mjs';
import { rangeKey } from '../../backend/sources/range-transfer.mjs';

async function baseline(t) {
  const source = 'a3bd0eedf33b7a4b426a7ecff4f4bfccde697a86';
  const cwd = fileURLToPath(new URL('../../', import.meta.url));
  const root = await mkdtemp(join(tmpdir(), 'transfer-baseline-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, 'core'));
  await mkdir(join(root, 'sources'));
  await writeFile(join(root, 'package.json'), '{"type":"module"}');
  const modules = ['catalog', 'http', 'transfer-center', 'transfer-store', 'verified-transfer', 'range-transfer', 'download-budget'];
  for (const relative of ['core/errors.js', ...modules.map(name => 'sources/' + name + '.mjs')]) {
    await writeFile(join(root, relative), execFileSync('git', ['show', source + ':backend/' + relative], { cwd }));
  }
  return { Center: (await import(pathToFileURL(join(root, 'sources/transfer-center.mjs')))).TransferCenter,
    download: (await import(pathToFileURL(join(root, 'sources/verified-transfer.mjs')))).downloadWithRetries };
}

test('bounded downloads with distinct per-connection rates', async t => {
  const old = await baseline(t);
  const configurations = {
    uniform: [2, 2, 2, 2],
    slowFirst: [40, 2, 2, 2],
    twoSlow: [40, 31, 2, 2],
    slowHelpers: [31, 2, 2, 2, 38],
    adverse: [31, 2, 2, 2, 100],
    pair: [40, 2, 2],
    pairAdverse: [31, 2, 100],
    resumed: [4, 4, 4, 4],
  };
  for (const [name, delays] of Object.entries(configurations)) {
    for (const [version, transport] of [['a3bd0ee', old], ['current', {}]]) {
      await t.test(name + ' ' + version, async run => {
        const lanes = name.startsWith('pair') ? 2 : 4;
        const f = await fixture(run, { size: lanes * 12 * MiB + 137,
          policy: n => ({ delay: delays[n] ?? delays.at(-1) }), ...transport });
        await f.center.configure({ parallelism: lanes });
        const file = f.task();
        const saved = name === 'resumed' ? 8 * MiB + 37 : 0;
        if (saved) {
          const slot = await f.center.store.reserve(rangeKey(url, file.options, ['core.install', 'A']));
          await writeFile(slot.path, data.subarray(0, saved), { mode: 0o600 });
          await slot.checkpoint({ size: f.size, tag: '"release1"', parts: [{ start: 0, next: saved, end: f.size }] });
          slot.release();
        }
        const start = performance.now();
        const result = await file.start();
        const ms = Math.round(performance.now() - start);
        assert.equal(result.resumedFrom, saved);
        assert.equal(digest(await readFile(file.dest)), f.sha256);
        assert.deepEqual(await f.leftovers(), []);
        assert.ok(f.peak() <= lanes);
        assert.ok(f.requests.length <= lanes + 4);
        if (name === 'uniform') assert.equal(f.requests.length, 4);
        run.diagnostic(JSON.stringify({ name, version, ms, requests: f.requests.length, peak: f.peak(),
          extraSent: f.sent() + saved - f.size, reused: saved, attempts: result.attempts }));
      });
    }
  }
});
