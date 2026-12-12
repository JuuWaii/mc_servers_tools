import { test } from 'node:test';
import assert from 'node:assert/strict';
import { watchDownload } from './library-download-watch.mjs';

const kind = 'runtime.library.install';
const receipt = { id: 'job', kind, state: 'running' };
function run(read, options) {
  let time = 0;
  return watchDownload({ kind, receipt, note() {}, now: () => time, sleep: async ms => { time += ms; },
    read: id => { assert.equal(id, receipt.id); return read(time); }, ...options });
}

test('a moving download survives 1000 seconds and a lost status read', async () => {
  const result = await run(time => {
    if (time === 9000) throw new TypeError('offline');
    if (time >= 1_100_000) return { ...receipt, state: 'succeeded', result: { runtimeId: 'managed-17' } };
    return { ...receipt, progress: { phase: 'download', bytes: time, attempt: Math.ceil(time / 300_000) } };
  });
  assert.equal(result.runtimeId, 'managed-17');
});

test('idle and hard limits are independent and bounded', async () => {
  await assert.rejects(run(() => receipt, { idleMs: 2000 }), /No progress/);
  await assert.rejects(run(bytes => ({ ...receipt, progress: { bytes } }), { limitMs: 3000 }), /Overall limit/);
});

test('rejects unrelated results and reports terminal errors immediately without logging the upstream message', async () => {
  for (const change of [{ id: 'other' }, { instanceId: 'another' }, { kind: 'core.install' }]) {
    await assert.rejects(run(() => ({ ...receipt, ...change, state: 'succeeded' })), /Unrelated/);
  }
  for (const state of ['failed', 'cancelled']) {
    let calls = 0;
    await assert.rejects(run(() => {
      calls++;
      return { ...receipt, state, error: { code: 'STOPPED', message: 'private-value' } };
    }), e => e.message.includes('STOPPED') && !e.message.includes('private-value'));
    assert.equal(calls, 1);
  }
  let reads = 0;
  await assert.rejects(run(() => { reads++; throw new TypeError(); }), /Cannot read operation/);
  assert.equal(reads, 3);
});
