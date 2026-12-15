import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { openDatabase } from '../db/database.js';
import { InstanceRepository, AuditRepository } from '../db/repositories.js';
import { EventBus } from '../server/events.js';
import { SchedulerService, nextOccurrence } from '../runtime/scheduler.js';
import { InstanceMaintenance } from '../runtime/maintenance.js';
import { InstanceLocks } from '../runtime/instance-locks.js';

const MIGRATIONS = fileURLToPath(new URL('../db/migrations/', import.meta.url));
let ctx;
let instanceSeq = 0;
function makeInstance() {
  instanceSeq += 1;
  const id = `0199bbbb-bbbb-7ccc-8ddd-00000000000${instanceSeq}`;
  ctx.instances.insert({ id, name: `sched-${instanceSeq}`, mcVersion: '1.21.4', core: 'vanilla', rootDir: path.join(ctx.dir, 'instances', id), state: 'stopped', createdAtMs: Date.now(), updatedAtMs: Date.now() });
  return id;
}

before(() => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mc001-sched-test-'));
  const db = openDatabase(path.join(dir, 'data', 'mc001.sqlite'), MIGRATIONS);
  const instances = new InstanceRepository(db);
  const audit = new AuditRepository(db);
  const bus = new EventBus({ bufferSize: 100 });
  const consoleCalls = [];
  const processManager = {
    async consoleCommand(instanceId, line, { expect } = {}) {
      consoleCalls.push({ instanceId, line });
      const output = expect ? '[10:00:00] [Server thread/INFO]: Saved the game' : 'ok';
      return { matched: Boolean(expect && expect.test(output)), output, timedOut: false };
    },
  };
  const storageCalls = { scheduled: 0, retention: 0, busy: false };
  const storageProvider = async () => ({
    isBusy: () => ({ busy: storageCalls.busy, kinds: storageCalls.busy ? ['snapshot'] : [], operationIds: [] }),
    async createScheduledSnapshot(instanceId, options) {
      storageCalls.scheduled += 1;
      assert.equal(options.kind, 'scheduled');
      assert.equal('retention' in options, false, 'retention must not be passed to createScheduledSnapshot');
      return { id: 'snap-1', worldId: 'world-1', state: 'ready' };
    },
    async applyRetention() {
      storageCalls.retention += 1;
      return { deleted: [], kept: [] };
    },
  });
  const locks = new InstanceLocks({ db });
  const scheduler = new SchedulerService({ db, instances, processManager, audit, bus, storageProvider, locks, lockWaitMs: 100, tickMs: 60_000 });
  const instance = instances.insert({
    id: '0199aaaa-bbbb-7ccc-8ddd-000000000001',
    name: 'sched',
    mcVersion: '1.21.4',
    core: 'vanilla',
    rootDir: path.join(dir, 'instances', 'sched'),
    state: 'stopped',
    createdAtMs: Date.now(),
    updatedAtMs: Date.now(),
  });
  ctx = { dir, db, instances, scheduler, locks, consoleCalls, storageCalls, instance };
});

after(() => {
  ctx.db.close();
  fs.rmSync(ctx.dir, { recursive: true, force: true });
});

test('wall-clock schedules share a bounded set of calendars without sharing conversions', t => {
  const formatter = t.mock.method(Intl, 'DateTimeFormat');
  const from = Date.parse('2026-03-07T00:00:00Z');
  const daily = 'FREQ=DAILY;BYHOUR=9;BYMINUTE=0';
  assert.equal(nextOccurrence('FREQ=MINUTELY', from), from + 60_000);
  assert.equal(formatter.mock.callCount(), 0);
  assert.equal(nextOccurrence(daily, from, 'America/Chicago'), Date.parse('2026-03-07T15:00:00Z'));
  assert.equal(nextOccurrence(daily, from + 86_400_000, 'America/Chicago'), Date.parse('2026-03-08T14:00:00Z'));
  assert.equal(formatter.mock.callCount(), 1);
  for (let i = 1; i <= 8; i++) nextOccurrence(daily, from, 'Etc/GMT+' + i);
  assert.equal(nextOccurrence(daily, from, 'America/Chicago'), Date.parse('2026-03-07T15:00:00Z'));
  assert.equal(formatter.mock.callCount(), 10, 'oldest calendar evicted');
  for (let i = 0; i < 2; i++) assert.throws(() => nextOccurrence(daily, from, 'Invalid/Zone'), { code: 'BAD_REQUEST' });
});

test('idle ticks reuse a read statement and still claim each newly due plan once', async t => {
  const { db, instances, instance } = ctx;
  const scheduler = new SchedulerService({ db, instances, audit: new AuditRepository(db) });
  const prepare = t.mock.method(db, 'prepare');
  const calls = [];
  scheduler.runOne = async row => calls.push(row.id);
  await scheduler.tick();
  await scheduler.tick();
  assert.equal(prepare.mock.callCount(), 1);
  const plans = [1, 2].map(() => scheduler.create(instance.id, { kind: 'save', rrule: 'FREQ=MINUTELY' }));
  t.after(() => { for (const plan of plans) scheduler.remove(instance.id, plan.id); });
  const now = Math.max(...plans.map(plan => plan.nextRunAtMs));
  prepare.mock.resetCalls();
  await scheduler.tick(now);
  await scheduler.tick(now);
  assert.deepEqual(calls, plans.map(plan => plan.id));
  assert.equal(prepare.mock.callCount(), 1, 'one claim statement for both plans, no new idle statements');
});

test('rrule: timezone, INTERVAL and WEEKLY BYDAY are deterministic', () => {
  // Monday 2026-01-05 10:30 UTC; weekly MO,WE at 10:00 -> Wednesday same week.
  const from = Date.parse('2026-01-05T10:30:00Z');
  assert.equal(nextOccurrence('FREQ=WEEKLY;BYDAY=MO,WE;BYHOUR=10;BYMINUTE=0', from, 'UTC'), Date.parse('2026-01-07T10:00:00Z'));
  // Daily interval 2 skips one day.
  assert.equal(nextOccurrence('FREQ=DAILY;INTERVAL=2;BYHOUR=9;BYMINUTE=0', from, 'UTC'), Date.parse('2026-01-07T09:00:00Z'));
  // Asia/Shanghai local 09:00 = 01:00 UTC.
  assert.equal(nextOccurrence('FREQ=DAILY;BYHOUR=9;BYMINUTE=0', Date.parse('2026-01-05T00:00:00Z'), 'Asia/Shanghai'), Date.parse('2026-01-05T01:00:00Z'));
  // DST zone still yields local 09:00 and a future instant.
  const ny = nextOccurrence('FREQ=DAILY;BYHOUR=9;BYMINUTE=0', Date.parse('2026-03-07T20:00:00Z'), 'America/New_York');
  assert.ok(ny > Date.parse('2026-03-07T20:00:00Z'));
  assert.equal(new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', hour: '2-digit', hour12: false }).format(new Date(ny)).replace(/\D/g, ''), '09');
  // Unsupported syntax must be rejected, not silently ignored.
  assert.throws(() => nextOccurrence('FREQ=SECONDLY', from), (e) => e.code === 'BAD_REQUEST');
  assert.throws(() => nextOccurrence('FREQ=DAILY;FOO=1', from), (e) => e.code === 'BAD_REQUEST');
  assert.throws(() => nextOccurrence('FREQ=WEEKLY;BYDAY=XX', from), (e) => e.code === 'BAD_REQUEST');
  assert.throws(() => nextOccurrence('FREQ=WEEKLY', from), (e) => e.code === 'BAD_REQUEST');
  assert.throws(() => nextOccurrence('FREQ=DAILY', from, 'Not/AZone'), (e) => e.code === 'BAD_REQUEST');
});

test('MINUTELY/HOURLY anchor on from, unsupported combos and duplicate keys rejected', () => {
  const from = Date.parse('2026-01-05T12:00:30Z');
  assert.equal(nextOccurrence('FREQ=MINUTELY;INTERVAL=1', from, 'UTC'), Date.parse('2026-01-05T12:01:30Z'));
  assert.equal(nextOccurrence('FREQ=HOURLY;INTERVAL=2', from, 'UTC'), Date.parse('2026-01-05T14:00:30Z'));
  assert.throws(() => nextOccurrence('FREQ=MINUTELY;BYMINUTE=5', from, 'UTC'), (e) => e.code === 'BAD_REQUEST');
  assert.throws(() => nextOccurrence('FREQ=HOURLY;BYHOUR=3', from, 'UTC'), (e) => e.code === 'BAD_REQUEST');
  assert.throws(() => nextOccurrence('FREQ=DAILY;BYDAY=MO', from, 'UTC'), (e) => e.code === 'BAD_REQUEST');
  assert.throws(() => nextOccurrence('FREQ=DAILY;FREQ=HOURLY', from, 'UTC'), (e) => e.code === 'BAD_REQUEST');
});

test('DST gap skips nonexistent local time (no silent clock shift); fold occurs once', () => {
  // America/New_York 2026-03-08 02:30 does not exist (spring forward).
  const from = Date.parse('2026-03-07T12:00:00Z');
  const next = nextOccurrence('FREQ=DAILY;BYHOUR=2;BYMINUTE=30', from, 'America/New_York');
  const parts = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false }).formatToParts(new Date(next));
  const map = Object.fromEntries(parts.map((p) => [p.type, p.value]));
  assert.equal(`${map.year}-${map.month}-${map.day}`, '2026-03-09', 'skips the nonexistent Mar 8 02:30');
  assert.equal(map.hour, '02');
  assert.equal(map.minute, '30');
});

test('save schedule: stopped skipped, running with confirmation succeeded', async () => {
  const instanceId = makeInstance();
  const schedule = ctx.scheduler.create(instanceId, { kind: 'save', rrule: 'FREQ=MINUTELY;INTERVAL=1' });
  await ctx.scheduler.tick(schedule.nextRunAtMs + 1000);
  let updated = ctx.scheduler.get(schedule.id);
  assert.equal(updated.lastResult.state, 'skipped');
  assert.equal(updated.lastResult.reason, 'stopped');

  ctx.instances.setState(instanceId, 'running', null, Date.now());
  await ctx.scheduler.tick(updated.nextRunAtMs + 1000);
  updated = ctx.scheduler.get(schedule.id);
  assert.equal(updated.lastResult.state, 'succeeded');
  assert.ok(ctx.consoleCalls.some((c) => c.line === 'save-all flush'));
});

test('a scheduler without a process manager can manage plans but never confirms a save', async () => {
  const instanceId = makeInstance();
  const scheduler = new SchedulerService({
    db: ctx.db, instances: ctx.instances, processManager: null, locks: ctx.locks,
    audit: ctx.scheduler.audit, bus: ctx.scheduler.bus, storageProvider: async () => null,
  });
  const plan = scheduler.create(instanceId, { kind: 'save', rrule: 'FREQ=MINUTELY;INTERVAL=1' });
  assert.equal(scheduler.update(instanceId, plan.id, { enabled: false }).enabled, false);
  assert.equal(scheduler.update(instanceId, plan.id, { enabled: true }).enabled, true);
  assert.deepEqual(await scheduler.runSave(instanceId), { state: 'skipped', reason: 'stopped' });

  ctx.instances.setState(instanceId, 'running', null, Date.now());
  await scheduler.runOne(ctx.db.prepare('SELECT * FROM instance_schedule WHERE id = ?').get(plan.id));
  assert.deepEqual(scheduler.get(plan.id).lastResult, { state: 'failed', reason: 'save-confirm-missing' });
  await assert.rejects(scheduler.saveNow(instanceId, { actor: 'test' }), e => e.details?.code === 'SAVE_CONFIRM_UNAVAILABLE');
  assert.equal(ctx.db.prepare("SELECT 1 FROM audit_log WHERE instance_id=? AND action='instance.save'").get(instanceId), undefined);
  scheduler.remove(instanceId, plan.id);
  assert.deepEqual(scheduler.list(instanceId), []);
});

test('manual save confirms game output and respects the same instance lock and storage busy gate', async () => {
  const instanceId = makeInstance();
  const identity = { actor: 'scoped-operator', requestId: 'save-test' };
  await assert.rejects(ctx.scheduler.saveNow(instanceId, identity), error => error.code === 'INSTANCE_NOT_RUNNING');
  ctx.instances.setState(instanceId, 'running', null, Date.now());
  await ctx.locks.withLock(instanceId, { purpose: 'storage-write', operationId: 'owned-snapshot' }, async () => {
    await assert.rejects(ctx.scheduler.saveNow(instanceId, identity), error => error.code === 'INSTANCE_BUSY');
  });
  ctx.storageCalls.busy = true;
  try {
    await assert.rejects(ctx.scheduler.saveNow(instanceId, identity), error => error.details?.code === 'SAVE_STORAGE_BUSY');
  } finally { ctx.storageCalls.busy = false; }
  assert.deepEqual(await ctx.scheduler.saveNow(instanceId, identity), { saved: true });
  assert.equal(ctx.consoleCalls.filter(call => call.instanceId === instanceId).length, 1);
  assert.equal(ctx.db.prepare("SELECT actor FROM audit_log WHERE instance_id=? AND action='instance.save'").get(instanceId)?.actor, identity.actor);
});

test('save is skipped while storage is busy; snapshot delegates to storage + retention', async () => {
  const instanceId = makeInstance();
  ctx.instances.setState(instanceId, 'running', null, Date.now());
  const save = ctx.scheduler.create(instanceId, { kind: 'save', rrule: 'FREQ=MINUTELY;INTERVAL=1' });
  ctx.storageCalls.busy = true;
  await ctx.scheduler.tick(save.nextRunAtMs + 1000);
  assert.equal(ctx.scheduler.get(save.id).lastResult.reason, 'storage-busy:snapshot');
  ctx.storageCalls.busy = false;

  const snapInstance = makeInstance();
  const snap = ctx.scheduler.create(snapInstance, {
    kind: 'snapshot',
    rrule: 'FREQ=MINUTELY;INTERVAL=1',
    snapshotOptions: { mode: 'stopped', clone: true, retention: { keepLast: 3 } },
  });
  await ctx.scheduler.tick(snap.nextRunAtMs + 1000);
  const updated = ctx.scheduler.get(snap.id);
  assert.equal(updated.lastResult.state, 'succeeded');
  assert.equal(updated.lastResult.snapshotId, 'snap-1');
  assert.equal(ctx.storageCalls.scheduled, 1);
  assert.equal(ctx.storageCalls.retention, 1);
});

test('save schedule rejects retention; snapshot without storage is skipped', async () => {
  const instanceId = makeInstance();
  assert.throws(() => ctx.scheduler.create(instanceId, { kind: 'save', rrule: 'FREQ=MINUTELY;INTERVAL=1', retention: { keepLast: 1 } }), (e) => e.code === 'BAD_REQUEST');
  const schedulerNoStorage = new SchedulerService({
    db: ctx.db,
    instances: ctx.instances,
    processManager: { consoleCommand: async () => ({ matched: true, output: '' }) },
    audit: { append() {} },
    bus: { publish() {} },
    storageProvider: async () => null,
    locks: ctx.locks,
    lockWaitMs: 100,
  });
  const snap = schedulerNoStorage.create(instanceId, { kind: 'snapshot', rrule: 'FREQ=MINUTELY;INTERVAL=1' });
  await schedulerNoStorage.tick(snap.nextRunAtMs + 1000);
  assert.equal(schedulerNoStorage.get(snap.id).lastResult.reason, 'storage-unavailable');
});


test('instance maintenance lock serializes save/snapshot work per instance', async () => {
  const maintenance = new InstanceMaintenance();
  const order = [];
  const p1 = maintenance.withLock(ctx.instance.id, async () => {
    order.push('a-start');
    await new Promise((r) => setTimeout(r, 30));
    order.push('a-end');
  });
  const p2 = maintenance.withLock(ctx.instance.id, async () => {
    order.push('b-start');
    order.push('b-end');
  });
  await Promise.all([p1, p2]);
  assert.deepEqual(order, ['a-start', 'a-end', 'b-start', 'b-end']);
  assert.equal(maintenance.isBusy(ctx.instance.id), false);
});

test('isBusy counts queued waiters; abort while waiting rejects without overtaking', async () => {
  const maintenance = new InstanceMaintenance();
  const id = 'instance-busy';
  const order = [];
  const p1 = maintenance.withLock(id, async () => {
    order.push('a');
    await new Promise((r) => setTimeout(r, 50));
    order.push('a-end');
  });
  const controller = new AbortController();
  const p2 = maintenance.withLock(id, async () => {
    order.push('b');
  }, { signal: controller.signal });
  assert.equal(maintenance.isBusy(id), true, 'queued waiter counts as busy');
  controller.abort();
  await assert.rejects(() => p2, (e) => e.name === 'AbortError');
  const p3 = maintenance.withLock(id, async () => {
    order.push('c');
  });
  await Promise.all([p1, p3]);
  assert.deepEqual(order, ['a', 'a-end', 'c']);
  assert.equal(maintenance.isBusy(id), false);
});


test('tick is single-flight for the same due row', async () => {
  const instanceId = makeInstance();
  ctx.instances.setState(instanceId, 'running', null, Date.now());
  const schedule = ctx.scheduler.create(instanceId, { kind: 'save', rrule: 'FREQ=MINUTELY;INTERVAL=1' });
  const before = ctx.consoleCalls.length;
  await Promise.all([
    ctx.scheduler.tick(schedule.nextRunAtMs + 1000),
    ctx.scheduler.tick(schedule.nextRunAtMs + 1000),
  ]);
  const calls = ctx.consoleCalls.slice(before).filter((c) => c.instanceId === instanceId);
  assert.equal(calls.length, 1, 'only one save for one due row');
  const updated = ctx.scheduler.get(schedule.id);
  assert.equal(updated.lastResult.state, 'succeeded');
});


test('DST fold uses the earlier instant once, then moves to the next day', () => {
  // America/New_York 2026-11-01 01:30 occurs twice; choose the earlier (EDT).
  const from = Date.parse('2026-10-31T12:00:00Z');
  const first = nextOccurrence('FREQ=DAILY;BYHOUR=1;BYMINUTE=30', from, 'America/New_York');
  assert.equal(first, Date.parse('2026-11-01T05:30:00Z'));
  const second = nextOccurrence('FREQ=DAILY;BYHOUR=1;BYMINUTE=30', first + 1, 'America/New_York');
  assert.equal(second, Date.parse('2026-11-02T06:30:00Z'));
});

test('MINUTELY;INTERVAL=1 create works and next run is exactly from+60s', () => {
  const instanceId = makeInstance();
  const before = Date.now();
  const schedule = ctx.scheduler.create(instanceId, { kind: 'save', rrule: 'FREQ=MINUTELY;INTERVAL=1' });
  assert.ok(schedule.nextRunAtMs >= before + 60_000 - 5);
  assert.ok(schedule.nextRunAtMs <= Date.now() + 60_000 + 5000);
});


test('scheduled snapshot/save acquire durable gate; two instances and conflict are fail-closed', async () => {
  const a = makeInstance();
  const b = makeInstance();
  const scheduleA = ctx.scheduler.create(a, { kind: 'snapshot', rrule: 'FREQ=MINUTELY;INTERVAL=1' });
  const scheduleB = ctx.scheduler.create(b, { kind: 'snapshot', rrule: 'FREQ=MINUTELY;INTERVAL=1' });
  const held = await ctx.locks.acquire(a, { purpose: 'storage-write', operationId: 'manual-backup' });
  await ctx.scheduler.runOne({ ...ctx.db.prepare('SELECT * FROM instance_schedule WHERE id = ?').get(scheduleA.id) });
  assert.equal(ctx.scheduler.get(scheduleA.id).lastResult.state, 'failed');
  assert.equal(ctx.scheduler.get(scheduleA.id).lastResult.errorCode, 'LOCK_TIMEOUT');
  await ctx.scheduler.runOne({ ...ctx.db.prepare('SELECT * FROM instance_schedule WHERE id = ?').get(scheduleB.id) });
  assert.equal(ctx.scheduler.get(scheduleB.id).lastResult.state, 'succeeded');
  assert.equal(ctx.locks.inspect(b), null, 'scheduler releases gate');
  await held.release();
  await ctx.scheduler.runOne({ ...ctx.db.prepare('SELECT * FROM instance_schedule WHERE id = ?').get(scheduleA.id) });
  assert.equal(ctx.scheduler.get(scheduleA.id).lastResult.state, 'succeeded');
  assert.equal(ctx.locks.inspect(a), null);
});

for (const { rule, interval } of [
  { rule: 'FREQ=MINUTELY;INTERVAL=1', interval: 60_000 },
  { rule: 'FREQ=HOURLY;INTERVAL=2', interval: 7_200_000 },
]) {
  test(`${rule} stays on its original cadence and collapses missed slots after a scheduler restart`, async () => {
    const instanceId = makeInstance();
    const { db, scheduler, locks, instances } = ctx;
    instances.setState(instanceId, 'running', null, Date.now());
    const plan = scheduler.create(instanceId, { kind: 'save', rrule: rule, timezone: 'Asia/Shanghai' });
    const initial = plan.nextRunAtMs;
    await scheduler.tick(initial + 30_000);
    assert.equal(scheduler.get(plan.id).nextRunAtMs, initial + interval);

    const restart = new SchedulerService({
      db, locks, instances, audit: scheduler.audit, bus: scheduler.bus,
      processManager: scheduler.processManager, storageProvider: scheduler.storageProvider,
    });
    const now = initial + 4 * interval + 15_000;
    // Model a daemon that quit with an outstanding durable claim.
    db.prepare('UPDATE instance_schedule SET next_run_at_ms = ? WHERE id = ?').run(now + 1_000, plan.id);
    const before = ctx.consoleCalls.filter(call => call.instanceId === instanceId).length;
    try {
      await restart.tick(now);
      assert.equal(ctx.consoleCalls.filter(call => call.instanceId === instanceId).length, before);
      await restart.tick(now + 1_000);
      await restart.tick(now + 1_000);
      assert.equal(ctx.consoleCalls.filter(call => call.instanceId === instanceId).length, before + 1);
      assert.equal(restart.get(plan.id).nextRunAtMs, initial + 5 * interval);
    } finally {
      scheduler.remove(instanceId, plan.id);
    }
  });
}

test('a claimed plan cannot execute or overwrite a pause or edited cadence while waiting for its gate', async () => {
  const instanceId = makeInstance();
  ctx.instances.setState(instanceId, 'running', null, Date.now());
  for (const replacement of [{ enabled: false }, { rrule: 'FREQ=HOURLY;INTERVAL=2' }]) {
    const plan = ctx.scheduler.create(instanceId, { kind: 'save', rrule: 'FREQ=MINUTELY;INTERVAL=1' });
    let enter;
    let unblock;
    const entered = new Promise(resolve => { enter = resolve; });
    const blocked = new Promise(resolve => { unblock = resolve; });
    const scheduler = new SchedulerService({
      db: ctx.db, instances: ctx.instances, audit: ctx.scheduler.audit, bus: ctx.scheduler.bus,
      processManager: ctx.scheduler.processManager, storageProvider: ctx.scheduler.storageProvider,
      locks: { async withLock(id, options, fn) {
        if (id !== instanceId) return ctx.locks.withLock(id, options, fn);
        enter();
        await blocked;
        return ctx.locks.withLock(id, options, fn);
      } },
    });
    const before = ctx.consoleCalls.filter(call => call.instanceId === instanceId).length;
    const running = scheduler.tick(plan.nextRunAtMs + 1000);
    await entered;
    const revised = scheduler.update(instanceId, plan.id, replacement);
    unblock();
    await running;
    assert.equal(ctx.consoleCalls.filter(call => call.instanceId === instanceId).length, before);
    const saved = scheduler.get(plan.id);
    assert.equal(saved.enabled, revised.enabled);
    assert.equal(saved.nextRunAtMs, revised.nextRunAtMs);
    assert.equal(saved.lastResult.reason, 'plan-updated');
    if (replacement.rrule) assert.equal(saved.nextRunAtMs, plan.createdAtMs + 7_200_000);
    scheduler.remove(instanceId, plan.id);
  }
});
