import assert from 'node:assert/strict';
import test from 'node:test';
import { TransferRate } from '../../../backend/sources/transfer-rate.mjs';
import { TransferCenter, transferFor } from '../../../backend/sources/transfer-center.mjs';

const MiB = 1024 ** 2;
const starting = { speed: 0, eta: null, meter: 'starting' };

test('a cold first write cannot turn connection time into an hours-long remaining time', () => {
  const m = new TransferRate();
  assert.deepEqual(m.read(190 * MiB, 8000), starting);
  m.write(13 * 1024, 8123);
  assert.deepEqual(m.read(190 * MiB, 8300), starting);
  m.write(MiB + 13 * 1024, 8623);
  assert.deepEqual(m.read(189 * MiB, 8623), { speed: 2 * MiB, eta: null, meter: 'active' });
  m.write(2 * MiB + 13 * 1024, 9123);
  m.write(3 * MiB + 13 * 1024, 9623);
  assert.deepEqual(m.read(186 * MiB, 9623), { speed: 2 * MiB, eta: 93, meter: 'active' });
  assert.equal(m.read(null, 9623).eta, null);
  assert.equal(m.read(0, 9623).eta, null);
});

test('the recent window tracks continuous changes, ages during silence and rewarms after a stall', () => {
  const m = new TransferRate();
  let bytes = 1000;
  m.write(bytes, 0);
  for (let i = 1; i <= 20; i++) m.write(bytes += 40, i * 100);
  assert.equal(m.read(1000, 2000).speed, 400);
  for (let i = 1; i <= 60; i++) m.write(bytes += 200, 2000 + i * 50);
  assert.deepEqual(m.read(12001, 5000), { speed: 4000, eta: 4, meter: 'active' });
  m.write(bytes, 6500); // a repeated notification is not another write
  assert.deepEqual(m.read(12001, 6500), { speed: 3000, eta: null, meter: 'active' });
  assert.deepEqual(m.read(12001, 8500), { speed: 0, eta: null, meter: 'stalled' });
  m.write(bytes + 1000, 9000);
  assert.deepEqual(m.read(12001, 9000), starting);
  m.write(bytes + 2000, 9500);
  assert.equal(m.read(12001, 9500).speed, 2000);
  m.write(1, 9534);
  assert.deepEqual(m.read(24000, 9534), starting);
});

test('resumption counts only newly written bytes and resets on retry, rollback and limit change', async t => {
  let now = 0;
  t.mock.method(performance, 'now', () => now);
  const center = new TransferCenter('/unused');
  const op = { kind: 'core.install', controller: new AbortController(), state: 'running', id: 'test', progress: {} };
  center.register(op);
  t.after(() => center.finish(op));
  const task = transferFor(op.controller.signal);
  task.status = 'downloading';
  task.resumedBytes = 50 * MiB;
  task.measure(50 * MiB, 100 * MiB);
  now = 6600;
  task.measure(50 * MiB + 512, 100 * MiB);
  assert.equal(task.view().eta, null);
  assert.equal(task.view().speed, 0);
  for (let i = 1; i <= 3; i++) {
    now += 500;
    task.measure((50 + i) * MiB + 512, 100 * MiB);
  }
  assert.equal(task.view().speed, 2 * MiB);
  assert.equal(task.view().eta, 24);
  task.measure(task.bytes, 100 * MiB, 2);
  assert.equal(task.view().speed, 0);
  now += 5200;
  task.measure(56 * MiB, 100 * MiB, 2);
  assert.equal(task.view().eta, null);
  task.resumedBytes = 0;
  task.measure(128, 100 * MiB, 2);
  now += 500;
  task.measure(640, 100 * MiB, 2);
  assert.equal(task.view().speed, 1024);
  t.mock.method(center.store, 'write', async () => {});
  await center.configure({ limitKiBps: 2048 });
  assert.equal(task.view().speed, 0);
  task.status = 'verifying';
  assert.equal(task.view().meter, null);
});
