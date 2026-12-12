import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { removeCached } from '../../../backend/sources/cache.mjs';
import { downloadArtifact } from '../../../backend/sources/download.mjs';

const unit = 1024 * 1024;
const data = Buffer.concat(Array.from({ length: 6 }, (_, i) => Buffer.alloc(unit, i)));
const sha256 = createHash('sha256').update(data).digest('hex');
const reset = () => Object.assign(new Error('disconnected'), { code: 'ECONNRESET' });

async function setup(t) {
  const root = await mkdtemp(join(tmpdir(), 'transfer-'));
  const downloadsRoot = join(root, 'downloads');
  t.after(async () => {
    try { assert.deepEqual(await readdir(downloadsRoot), []); }
    finally {
      await removeCached(join(root, 'artifacts'), sha256);
      await rm(root, { recursive: true, force: true });
    }
  });
  return {
    artifact: { source: 'mojang', url: 'https://piston-data.mojang.com/test.jar',
      hashes: { sha256 }, size: data.length },
    resolver: async () => [{ address: '93.184.216.34', family: 4 }],
    cacheRoot: join(root, 'artifacts'), downloadsRoot, retryDelayMs: 0,
  };
}

function response(start, stop, body = data) {
  return {
    status: start ? 206 : 200,
    headers: start ? { 'content-range': `bytes ${start}-${body.length - 1}/${body.length}` } : {},
    stream: (async function* () {
      yield body.subarray(start, stop);
      if (stop < body.length) throw reset();
    })(),
  };
}

test('five advancing resets resume exactly and publish a single complete verified artifact', async t => {
  const options = await setup(t);
  let count = 0, stores = 0;
  const result = await downloadArtifact({ ...options, beforeStore: () => stores++,
    requestImpl: async (_, { headers }) => {
      const start = count++ * unit;
      assert.equal(headers.range, start ? 'bytes=' + start + '-' : undefined);
      return response(start, start + unit);
    } });
  assert.equal(count, 6);
  assert.equal(result.attempts, 6);
  assert.equal(stores, 1);
  assert.equal(result.sha256, sha256);
  assert.deepEqual(await readFile(result.cachePath), data);
});

for (const [name, retries, expected] of [
  ['ignored Range cannot renew credit', undefined, 4],
  ['explicit retries are fixed', 1, 2],
  ['zero retries', 0, 1],
]) test(name, async t => {
  let count = 0;
  await assert.rejects(downloadArtifact({ ...await setup(t), retries, requestImpl: async (_, { headers }) => {
    assert.equal(headers.range, count++ ? 'bytes=' + unit + '-' : undefined);
    return response(0, unit);
  } }), { code: 'ECONNRESET' });
  assert.equal(count, expected);
});

for (const status of [416, 206]) test('invalid resume response ' + status + ' discards the prefix', async t => {
  const ranges = [];
  const result = await downloadArtifact({ ...await setup(t), requestImpl: async (_, { headers }) => {
    ranges.push(headers.range);
    if (ranges.length === 1) return response(0, unit);
    if (ranges.length === 2) return { status, headers: {}, stream: [] };
    return response(0, data.length);
  } });
  assert.deepEqual(ranges, [undefined, 'bytes=' + unit + '-', undefined]);
  assert.equal(result.sha256, sha256);
});

test('resumed wrong bytes fail full verification without retry or publication', async t => {
  let count = 0;
  await assert.rejects(downloadArtifact({ ...await setup(t), beforeStore: () => assert.fail(),
    requestImpl: async () => ++count === 1 ? response(0, unit) : response(unit, data.length, Buffer.alloc(data.length)),
  }), { code: 'HASH_MISMATCH' });
  assert.equal(count, 2);
});

for (const [status, expected] of [[403, 1], [404, 1], [502, 3], [429, 3]]) {
  test('HTTP ' + status + ' with no prefix', async t => {
    let count = 0;
    await assert.rejects(downloadArtifact({ ...await setup(t), requestImpl: async () => {
      count++;
      return { status, headers: {}, stream: [] };
    } }), { code: 'HTTP_ERROR' });
    assert.equal(count, expected);
  });
}

test('cancel while waiting to resume stops before another GET', { timeout: 3000 }, async t => {
  const controller = new AbortController();
  let count = 0;
  await assert.rejects(downloadArtifact({ ...await setup(t), signal: controller.signal, retryDelayMs: 10000,
    requestImpl: async () => {
      count++;
      setTimeout(() => controller.abort(), 50);
      return response(0, unit);
    },
  }), { code: 'CANCELED' });
  assert.equal(count, 1);
});

test('invented partial offsets and progress cannot grant credit, and errors do not disclose transport details', async t => {
  let count = 0;
  await assert.rejects(downloadArtifact({ ...await setup(t), onProgress() {},
    downloadImpl: async (_, opts) => {
      assert.equal(opts.resumeFrom, null);
      opts.onProgress(++count * unit);
      throw Object.assign(new Error('https://example.invalid/private'), {
        code: 'NETWORK_ERROR', partialPath: '/private/test', partialBytes: count * unit,
      });
    },
  }), error => {
    assert.equal(error.code, 'NETWORK_ERROR');
    assert.doesNotMatch(error.message + JSON.stringify(error), /private/);
    return true;
  });
  assert.equal(count, 3);
});

test('a missing upstream hash does not allow range stitching or additional credit', async t => {
  const options = await setup(t);
  delete options.artifact.hashes;
  let count = 0;
  await assert.rejects(downloadArtifact({ ...options, requestImpl: async (_, { headers }) => {
    assert.equal(headers.range, undefined);
    return response(0, ++count * unit);
  } }), { code: 'ECONNRESET' });
  assert.equal(count, 3);
});

test('each reconnect checks address policy again, even with a reusable prefix', async t => {
  let calls = 0;
  await assert.rejects(downloadArtifact({ ...await setup(t),
    resolver: async () => [{ address: calls ? '127.0.0.1' : '93.184.216.34', family: 4 }],
    requestImpl: async () => { calls++; return response(0, unit); },
  }), { code: 'PRIVATE_ADDRESS' });
  assert.equal(calls, 1);
});

for (const code of ['SIZE_MISMATCH', 'ENOSPC']) {
  test(code + ' is not retried', async t => {
    let count = 0;
    await assert.rejects(downloadArtifact({ ...await setup(t), downloadImpl: async () => {
      count++;
      throw Object.assign(new Error('private'), { code });
    } }), { code });
    assert.equal(count, 1);
  });
}

test('when origin metadata lacks length a resumed body must still match the promised range total', async t => {
  const options = await setup(t);
  delete options.artifact.size;
  let count = 0;
  await assert.rejects(downloadArtifact({ ...options, requestImpl: async () => {
    if (++count === 1) return response(0, unit);
    const rest = response(unit, data.length);
    rest.headers['content-range'] = 'bytes ' + unit + '-' + data.length + '/' + (data.length + 1);
    return rest;
  } }), { code: 'SIZE_MISMATCH' });
  assert.equal(count, 2);
});
