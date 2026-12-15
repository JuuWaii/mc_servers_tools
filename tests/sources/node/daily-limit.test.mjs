import assert from 'node:assert/strict';
import { getEventListeners } from 'node:events';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { TransferCenter } from '../../../backend/sources/transfer-center.mjs';
import { fixture, savedAfterPause, observeRates, withActivePair, waitFor, data, MiB } from '../transfer-fixture.mjs';

const evening = { start: '18:00', end: '23:00', limitKiBps: 512 };
const night = { start: '23:30', end: '06:15', limitKiBps: 256 };
const admin = center => center.preferences(true, true);
const local = (h, m, day = 10) => new Date(2026, 0, day, h, m).getTime();
const allow = () => true;

async function setup(t) {
  const root = await mkdtemp(join(tmpdir(), 'blockisle-daily-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const center = new TransferCenter(root);
  await center.initialize();
  return { root, center };
}

test('window is local, start inclusive, end exclusive and may span midnight or a clock adjustment', async t => {
  const { center } = await setup(t);
  t.mock.timers.enable({ apis: ['Date'], now: local(18, 0) });
  const initial = admin(center);
  assert.equal(initial.dailyLimit, null);
  assert.equal(initial.dailyLimitActive, false);
  assert.equal(initial.serverTime, '18:00');
  assert.ok(initial.serverTimeZone);
  const timer = t.mock.method(globalThis, 'setTimeout');
  for (const [dailyLimit, cases] of [
    [evening, [[17, 59, false], [18, 0, true], [22, 59, true], [23, 0, false], [18, 0, true]]],
    [night, [[23, 29, false], [23, 30, true], [0, 0, true, 11], [6, 14, true, 11], [6, 15, false, 11],
      [12, 0, false, 19], [0, 1, true, 9]]],
  ]) {
    await center.configure({ dailyLimit });
    for (const [hour, minute, active, day] of cases) {
      t.mock.timers.setTime(local(hour, minute, day));
      const effective = active ? dailyLimit.limitKiBps : 0;
      assert.equal(center.bandwidth.limitKiBps, effective);
      assert.deepEqual(admin(center), { ...initial, dailyLimit, dailyLimitActive: active,
        effectiveLimitKiBps: effective, limitReason: active ? 'daily' : 'disabled',
        serverTime: [hour, minute].map(n => String(n).padStart(2, '0')).join(':') });
    }
  }
  await center.configure({ dailyLimit: null });
  assert.equal(center.bandwidth.limitKiBps, 0);
  assert.equal(timer.mock.callCount(), 0);
});

test('local clock follows missing and repeated hours without converting the configured times to UTC', async t => {
  const { center } = await setup(t);
  const previous = process.env.TZ;
  t.after(() => { if (previous === undefined) delete process.env.TZ; else process.env.TZ = previous; });
  process.env.TZ = 'America/New_York';
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  await center.configure({ dailyLimit: { ...evening, start: '01:30', end: '02:30' } });
  for (const [stamp, time, on] of [
    ['2026-03-08T06:59Z', '01:59', true], ['2026-03-08T07:00Z', '03:00', false],
    ['2026-11-01T05:30Z', '01:30', true], ['2026-11-01T06:00Z', '01:00', false],
    ['2026-11-01T06:30Z', '01:30', true], ['2026-11-01T07:30Z', '02:30', false],
  ]) {
    t.mock.timers.setTime(Date.parse(stamp));
    const view = admin(center);
    assert.equal(view.serverTimeZone, 'America/New_York');
    assert.equal(view.serverTime, time);
    assert.equal(view.dailyLimitActive, on);
  }
});

test('only the lowest enabled cap wins and equal limits do not reset a live meter', async t => {
  const { center } = await setup(t);
  t.mock.timers.enable({ apis: ['Date'], now: local(19, 0) });
  const check = (limit, reason) => {
    const view = admin(center);
    assert.equal(view.dailyLimitActive, true);
    assert.equal(view.effectiveLimitKiBps, limit);
    assert.equal(center.limitReason, reason);
    assert.equal(center.bandwidth.limitKiBps, limit);
  };
  await center.configure({ dailyLimit: evening, limitKiBps: 1024, gameLimitKiBps: 128 });
  check(512, 'daily');
  center.setGameActive(true);
  check(128, 'game');
  await center.configure({ gameLimitKiBps: 512 });
  check(512, 'game');
  const revision = center.bandwidth.revision;
  await center.configure({ limitKiBps: 512 });
  check(512, 'normal');
  center.setGameActive(false);
  check(512, 'idle');
  await center.configure({ gameLimitKiBps: 0 });
  check(512, 'disabled');
  await center.configure({ limitKiBps: 0 });
  check(512, 'daily');
  assert.equal(center.bandwidth.revision, revision);
  assert.deepEqual(center.preferences(false), { parallelism: 2, limitKiBps: 0 });
});

test('an old bucket cannot spend credit after crossing a boundary even with no UI or new take', async t => {
  const { center } = await setup(t);
  const dailyLimit = { ...evening, limitKiBps: 1 };
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: local(18, 0) - 10 });
  let elapsed = 0;
  t.mock.method(performance, 'now', () => elapsed);
  const tick = ms => { elapsed += ms; t.mock.timers.tick(ms); };
  await center.configure({ limitKiBps: 1024, dailyLimit });
  const file = {};
  const block = 65536;
  const { signal } = new AbortController();
  const take = () => center.bandwidth.take(file, block, signal);
  const pending = take();
  tick(50);
  tick(50);
  assert.equal(await pending, 51);
  // Crossing back to unlimited drains queued requests and removes listeners.
  await center.configure({ limitKiBps: 0 });
  const queued = [take(), take()];
  t.mock.timers.setTime(local(23, 0));
  tick(50);
  assert.deepEqual(await Promise.all(queued), [block, block]);
  assert.equal(getEventListeners(signal, 'abort').length, 0);
  assert.equal(take(), block);
  t.mock.timers.setTime(local(18, 1, 15));
  const firstAfterSleep = take();
  tick(50);
  assert.equal(await firstAfterSleep, 51);
});

test('only valid settings persist, daily and pack reuse survive each other and restart', async t => {
  const { root, center } = await setup(t);
  t.mock.timers.enable({ apis: ['Date'], now: local(19, 0) });
  for (const dailyLimit of [
    false, 'off', 1, [], undefined, {}, { ...evening, end: evening.start }, { ...evening, timeZone: 'UTC' },
    ...['6:00', '06:0', '24:00', '16:60', '1e:20', '19:00 ', '19:00\n', ' 18:00', 1800, null, ['20:00']]
      .flatMap(time => [{ ...evening, start: time }, { ...evening, end: time }]),
    ...[0, -1, 1.1, '333', true, null, Infinity, NaN, MiB + 1].map(limitKiBps => ({ ...evening, limitKiBps })),
  ]) {
    await assert.rejects(center.configure({ dailyLimit, parallelism: 4 }), { code: 'BAD_REQUEST' });
  }
  assert.equal(center.parallelism, 2);
  assert.equal(await center.store.read('preferences.json'), null);
  const draft = { ...evening };
  const saving = center.configure({ dailyLimit: draft, gameLimitKiBps: 1024 });
  draft.limitKiBps = 1;
  await saving;
  await center.configurePackCache(true, allow);
  await center.configure({ parallelism: 4, limitKiBps: 4096 });
  const stored = { parallelism: 4, limitKiBps: 4096, gameLimitKiBps: 1024, packReuse: true };
  assert.deepEqual(await center.store.read('preferences.json'), { ...stored, dailyLimit: evening });
  t.mock.timers.setTime(local(12, 0, 11));
  const next = new TransferCenter(root);
  await next.initialize();
  assert.equal(next.bandwidth.limitKiBps, 4096);
  assert.equal((await next.packCacheStatus(allow)).enabled, true);
  assert.deepEqual(admin(next).dailyLimit, evening);
  await next.configurePackCache(false, allow);
  t.mock.timers.setTime(local(18, 0, 11));
  assert.equal(next.bandwidth.limitKiBps, 512);
  await next.configure({ dailyLimit: null });
  assert.deepEqual(await center.store.read('preferences.json'), { parallelism: 4, limitKiBps: 4096, gameLimitKiBps: 1024 });
  await center.store.write('preferences.json', { ...stored, dailyLimit: { ...evening, end: 123 } });
  const invalid = new TransferCenter(root);
  await invalid.initialize();
  assert.equal(admin(invalid).dailyLimit, null);
  assert.equal(invalid.bandwidth.limitKiBps, 4096);
  assert.equal((await invalid.packCacheStatus(allow)).enabled, true);
});

test('preference changes serialize with cache settings, use the clock at commit and survive write failure', async t => {
  const { center } = await setup(t);
  t.mock.timers.enable({ apis: ['Date'], now: local(17, 59) });
  await center.configure({ limitKiBps: 2048, gameLimitKiBps: 1024 });
  const write = center.store.write.bind(center.store);
  let finish;
  center.store.write = async (...args) => {
    await new Promise((resolve, reject) => { finish = error => error ? reject(error) : resolve(); });
    await write(...args);
  };
  const update = center.configure({ dailyLimit: evening });
  await assert.rejects(center.configurePackCache(true, allow), { code: 'CONFLICT' });
  t.mock.timers.setTime(local(18, 0));
  center.setGameActive(true);
  assert.equal(center.bandwidth.limitKiBps, 1024);
  finish();
  await update;
  assert.equal(center.bandwidth.limitKiBps, 512);
  const failed = center.configure({ dailyLimit: null, limitKiBps: 1 });
  await assert.rejects(center.configure({ dailyLimit: night }), { code: 'CONFLICT' });
  finish(Object.assign(new Error('disk full'), { code: 'ENOSPC' }));
  await assert.rejects(failed, { code: 'ENOSPC' });
  assert.deepEqual(admin(center).dailyLimit, evening);
  assert.equal(center.bandwidth.limitKiBps, 512);
  assert.deepEqual(await readdir(center.store.root), ['preferences.json']);
  t.mock.timers.setTime(local(23, 0));
  assert.equal(center.bandwidth.limitKiBps, 1024);
});

test('loopback HTTP: four lanes and one single stream share a nightly cap with no extra GET', async t => {
  const f = await fixture(t, { size: data.length });
  // Change only the calendar. The sockets, disk, credits and sampling
  // windows use real time. No browser polls or configuration writes.
  t.mock.timers.enable({ apis: ['Date'], now: local(23, 29) });
  await f.center.configure({ parallelism: 4, limitKiBps: 2048, dailyLimit: { ...night, limitKiBps: 512 } });
  const files = [f.task(f.center, 'runtime.library.install', null), f.task(f.center, 'components.install', 'B')];
  const { sample, counts } = observeRates(t, f.center, files);
  const results = await withActivePair(files, async () => {
    await sample(2048);
    t.mock.timers.setTime(local(23, 30));
    await sample(512);
    t.mock.timers.setTime(local(6, 15, 11));
    await sample(2048);
    await f.center.configure({ limitKiBps: 0 });
  });
  assert.deepEqual(counts(), [data.length, data.length]);
  assert.ok(results.every(result => result.attempts === 1 && result.hashes.sha256 === f.sha256));
  assert.equal(f.requests.length, 5);
  assert.equal(f.sent(), data.length * 2);
  assert.deepEqual(await f.leftovers(), []);
});

test('crossing a boundary leaves paused files parked and applies the new cap to the same resumed range', async t => {
  const f = await fixture(t);
  t.mock.timers.enable({ apis: ['Date'], now: local(17, 59) });
  await f.center.configure({ limitKiBps: 1024, dailyLimit: { ...evening, limitKiBps: 1 } });
  const file = f.task();
  const done = file.start();
  try {
    await waitFor(() => file.view().bytes > 64 * 1024);
    const batch = action => f.center.controlQueue(f.center.list('owner'), action, 'owner');
    assert.equal(batch('pause'), 1);
    const { frozen, saved } = await savedAfterPause(f, file);
    const previous = f.requests.length;
    t.mock.timers.setTime(local(18, 0));
    assert.equal(admin(f.center).limitReason, 'daily');
    assert.equal(file.view().state, 'paused');
    assert.equal(file.view().bytes, frozen);
    assert.equal(file.view().pauseCheckpoint.bytes, saved);
    assert.equal(f.requests.length, previous);
    assert.equal(batch('resume'), 1);
    await waitFor(() => file.view().bytes > saved);
    assert.equal(file.view().resumedBytes, saved);
    assert.equal(f.center.bandwidth.limitKiBps, 1);
    assert.ok(f.requests.length > previous);
    assert.ok(f.requests.slice(previous).every(r => r.start > 0 && r.guard === '"release1"'));
    t.mock.timers.setTime(local(23, 0));
    await f.center.configure({ limitKiBps: 0 });
    assert.equal((await done).hashes.sha256, f.sha256);
    assert.deepEqual(await f.leftovers(), []);
  } finally {
    file.op.controller.abort();
    await Promise.allSettled([done]);
  }
});
