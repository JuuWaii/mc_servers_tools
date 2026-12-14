import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { PassThrough } from 'node:stream';
import { setImmediate as turn } from 'node:timers/promises';
import { fileBody } from '../../../backend/sources/http.mjs';
import { fixture, MiB, digest } from '../transfer-fixture.mjs';

const block = Buffer.alloc(64 * 1024);

test('a suddenly silent verified single stream and a range resume at their written offsets', { timeout: 40_000 }, async t => {
  // Two separate local servers. Do not scale down the production timeout.
  await Promise.all([2 * MiB, 9 * MiB].map(async size => {
    // The remaining 512 KiB in the first lane is too small to hand off.
    const prefix = size > 8 * MiB ? 4 * MiB : 4 * block.length;
    const f = await fixture(t, { size, policy: n => n === 0 ? { stopAfter: prefix } : {} });
    const transfer = f.task();
    const requestImpl = async (...args) => {
      const res = await f.requestImpl(...args);
      res.headers['accept-ranges'] = 'bytes';
      return res;
    };
    const start = performance.now();
    const result = await transfer.start({ requestImpl });
    const elapsed = Math.round(performance.now() - start);
    t.diagnostic(JSON.stringify({ size, prefix, elapsed, attempts: result.attempts }));
    assert.ok(elapsed >= 11900 && elapsed < 36_000);
    assert.equal(result.attempts, 2);
    assert.ok(f.requests.some(r => r.range?.startsWith('bytes=' + prefix + '-')));
    assert.equal(f.sent(), size);
    assert.equal(digest(await readFile(transfer.dest)), f.sha256);
    assert.equal((await f.leftovers()).length, 0);
  }));
});

function clock(t) {
  let time = 0;
  // Model Timeout.refresh(), including rearming an expired timer while
  // a disk write is pending. Node 22 MockTimers does not preserve it.
  const pending = new Set();
  t.mock.method(performance, 'now', () => time);
  t.mock.method(globalThis, 'setTimeout', (fn, ms) => ({
    fn, refresh() { this.at = time + ms; pending.add(this); return this; },
  }).refresh());
  t.mock.method(globalThis, 'clearTimeout', timer => pending.delete(timer));
  return async ms => {
    await turn();
    const stop = time + ms;
    for (;;) {
      const timer = [...pending].sort((a, b) => a.at - b.at)[0];
      if (!timer || timer.at > stop) break;
      time = timer.at;
      pending.delete(timer);
      timer.fn();
      await turn();
    }
    time = stop;
    await turn();
  };
}

// Real streams with a virtual clock isolate the idle policy from HTTP headers.
for (const mode of ['no range', 'late cap', 'cap', 'slow', 'tiny', 'finished', 'sink', 'quota']) {
  test('ordinary timeout remains available for ' + mode, async t => {
    const tick = clock(t);
    const input = new PassThrough();
    let limited = mode === 'cap';
    let grant;
    const body = fileBody(input, {
      idleTimeoutMs: 60_000,
      earlyResume: mode === 'no range' ? undefined : () => !limited,
      size: mode === 'finished' ? block.length : 2 * block.length,
      take: mode === 'quota' ? n => new Promise(resolve => { grant = () => resolve(n); }) : undefined,
    });
    const next = body.next();
    if (mode === 'slow') await tick(3200);
    input.write(mode === 'tiny' ? block.subarray(0, 4096) : block);
    if (mode === 'quota') {
      await tick(61_000);
      assert.equal(input.destroyed, false);
      grant();
    }
    await next;
    if (mode === 'sink') await tick(61_000);
    assert.equal(input.destroyed, false);
    const tail = body.next();
    if (mode === 'late cap') limited = true;
    if (!['sink', 'quota'].includes(mode)) {
      await tick(12_000);
      await tick(47_999);
      assert.equal(input.destroyed, false);
    }
    input.end();
    assert.ok((await tail).done);
  });
}

test('after a live cap intervenes the next chunk gets a fresh full minute', async t => {
  const tick = clock(t);
  const input = new PassThrough();
  let limited = false;
  const body = fileBody(input, { idleTimeoutMs: 60_000, size: 3 * block.length, earlyResume: () => !limited });
  input.write(block);
  await body.next();
  const resumed = body.next();
  await tick(5000);
  limited = true;
  await tick(10_000);
  input.write(block);
  await resumed;
  const tail = body.next();
  await tick(59_999);
  assert.equal(input.destroyed, false);
  input.end();
  assert.ok((await tail).done);
});

test('timely progress refreshes the short interval and a newly imposed cap restores the remaining minute', async t => {
  const tick = clock(t);
  const input = new PassThrough();
  let limited = false;
  const body = fileBody(input, { idleTimeoutMs: 60_000, size: 4 * block.length, earlyResume: () => !limited });
  for (let i = 0; i < 3; i++) {
    const next = body.next();
    await tick(2000);
    input.write(block);
    await next;
  }
  const rejected = assert.rejects(body.next(), { code: 'TIMEOUT' });
  await tick(11_999);
  limited = true;
  await tick(1);
  await tick(47_999);
  assert.equal(input.destroyed, false);
  await tick(1);
  await rejected;
});
