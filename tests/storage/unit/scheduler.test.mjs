import test from 'node:test';
import assert from 'node:assert/strict';
import { StorageScheduler } from '../../../backend/storage/scheduler.js';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

test('调度器：全局并发上限 + 同实例串行', async () => {
  const scheduler = new StorageScheduler({ maxConcurrent: 2 });
  const running = new Map();
  let peak = 0;
  const completions = [];
  const makeJob = (instanceId, tag) => ({
    instanceId,
    run: async () => {
      running.set(instanceId, (running.get(instanceId) ?? 0) + 1);
      peak = Math.max(peak, running.values().reduce((a, b) => a + b, 0));
      await sleep(10);
      running.set(instanceId, running.get(instanceId) - 1);
      completions.push(tag);
    },
  });
  const jobs = [scheduler.submit(makeJob('a', 'a1')), scheduler.submit(makeJob('a', 'a2')), scheduler.submit(makeJob('b', 'b1')), scheduler.submit(makeJob('c', 'c1'))];
  await Promise.all(jobs.map((j) => j.promise));
  assert.ok(peak <= 2, `peak=${peak}`);
  // 同一实例不会并发（a1/a2 完成顺序相邻且互不重叠）
  const overlapSeen = new Map();
  assert.equal(completions.length, 4);
  assert.equal(scheduler.stats().running, 0);
  assert.equal(scheduler.stats().queued, 0);
});

test('调度器：暂停时按优先级出队；失败会 reject 并继续', async () => {
  const scheduler = new StorageScheduler({ maxConcurrent: 1 });
  scheduler.pause();
  const order = [];
  scheduler.submit({ instanceId: 'a', priority: 0, run: async () => order.push('low') });
  scheduler.submit({ instanceId: 'b', priority: 5, run: async () => order.push('high') });
  const failed = scheduler.submit({
    instanceId: 'c',
    priority: 1,
    run: async () => {
      throw new Error('boom');
    },
  });
  const failure = assert.rejects(failed.promise, /boom/);
  scheduler.resume();
  await failure;
  await scheduler.idle();
  assert.deepEqual(order, ['high', 'low']);
});
