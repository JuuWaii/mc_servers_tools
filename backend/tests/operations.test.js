import { test, before, after } from 'node:test';
import { once } from 'node:events';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { openDatabase } from '../db/database.js';
import { InstanceRepository } from '../db/repositories.js';
import { EventBus } from '../server/events.js';
import { OperationService } from '../runtime/operations.js';
import { activeOwnedTasks, spawnOwnedTask } from '../runtime/owned-task-processes.js';

const MIGRATIONS = fileURLToPath(new URL('../db/migrations/', import.meta.url));
let ctx;
before(() => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mc001-ops-'));
  const db = openDatabase(path.join(dir, 'data', 'mc001.sqlite'), MIGRATIONS);
  const bus = new EventBus({ bufferSize: 100 });
  const events = [];
  const original = bus.publish.bind(bus);
  bus.publish = (type, payload, meta) => { events.push({ type, payload, meta }); return original(type, payload, meta); };
  ctx = { dir, db, bus, events, operations: new OperationService({ db, bus, audit: { append() {} } }) };
});
after(() => { ctx.db.close(); fs.rmSync(ctx.dir, { recursive: true, force: true }); });

test('cancel while run is finishing stays cancelled (OP-1)', async () => {
  const op = ctx.operations.create({ kind: 'test.cancel-race' });
  let release;
  ctx.operations.start(op, () => new Promise((resolve) => { release = resolve; }));
  await new Promise((resolve) => setImmediate(resolve));
  ctx.operations.cancel(op.id);
  release({ ok: true });
  await ctx.operations.whenSettled(op.id);
  assert.equal(ctx.operations.get(op.id).state, 'cancelled');
  const row = ctx.db.prepare('SELECT state FROM operation WHERE id = ?').get(op.id);
  assert.equal(row.state, 'cancelled');
  assert.equal(ctx.events.some((e) => e.payload?.state === 'succeeded' && e.payload?.operationId === op.id), false);
});

test('normal run still succeeds; cancel after terminal state is a no-op', async () => {
  const op = ctx.operations.create({ kind: 'test.success' });
  ctx.operations.start(op, async () => ({ ok: true }));
  await ctx.operations.whenSettled(op.id);
  assert.equal(ctx.operations.get(op.id).state, 'succeeded');
  assert.equal(ctx.operations.cancel(op.id).state, 'succeeded');
});


test('beginCommit barrier: cancel before commit -> no file write; cancel after commit -> 409 and success stable', async () => {
  const file = path.join(ctx.dir, 'commit-artifact.bin');
  const before = ctx.operations.create({ kind: 'test.core-write-before' });
  let proceed;
  ctx.operations.start(before, async (runCtx) => {
    await new Promise((resolve) => { proceed = resolve; });
    runCtx.beginCommit(); // must throw because cancel was accepted
    fs.writeFileSync(file, 'should-not-write');
    return { ok: true };
  });
  await new Promise((resolve) => setImmediate(resolve));
  ctx.operations.cancel(before.id);
  proceed();
  await ctx.operations.whenSettled(before.id);
  assert.equal(ctx.operations.get(before.id).state, 'cancelled');
  assert.equal(fs.existsSync(file), false, 'no selected files changed after accepted cancel');

  const after = ctx.operations.create({ kind: 'test.core-write-after' });
  let release;
  ctx.operations.start(after, async (runCtx) => {
    runCtx.beginCommit();
    await new Promise((resolve) => { release = resolve; });
    fs.writeFileSync(file, 'committed');
    return { ok: true };
  });
  await new Promise((resolve) => setImmediate(resolve));
  assert.throws(() => ctx.operations.cancel(after.id), (e) => e.code === 'OPERATION_COMMITTING');
  release();
  await ctx.operations.whenSettled(after.id);
  assert.equal(ctx.operations.get(after.id).state, 'succeeded');
  assert.equal(fs.readFileSync(file, 'utf8'), 'committed');
  fs.rmSync(file, { force: true });
});

test('terminal progress is not resurrected as running; cancel twice is idempotent', async () => {
  const op = ctx.operations.create({ kind: 'test.progress-terminal' });
  let runCtx;
  ctx.operations.start(op, async (ctxArg) => {
    runCtx = ctxArg;
    await new Promise(() => {}); // never resolves
  });
  await new Promise((resolve) => setImmediate(resolve));
  ctx.operations.cancel(op.id);
  const before = ctx.events.length;
  runCtx.progress({ phase: 'late', done: 1 });
  assert.equal(ctx.operations.get(op.id).state, 'cancelled');
  assert.equal(ctx.events.length, before, 'no running event after terminal state');
  assert.equal(ctx.operations.cancel(op.id).state, 'cancelled');
});


test('late commit warning is persisted for polling after success; only safe code stored', async () => {
  const op = ctx.operations.create({ kind: 'test.core-durability' });
  ctx.operations.start(op, async (runCtx) => {
    runCtx.beginCommit();
    assert.equal(ctx.operations.get(op.id).state, 'running');
    assert.equal(ctx.operations.get(op.id).cancellable, false);
    runCtx.commitWarning({ code: 'DIR_FSYNC_FAILED', path: '/secret/path', token: 'nope' });
    return { committed: true };
  });
  await ctx.operations.whenSettled(op.id);
  const view = ctx.operations.get(op.id);
  assert.equal(view.state, 'succeeded');
  assert.equal(view.progress.durability.state, 'warning');
  assert.equal(view.progress.durability.warningCode, 'DIR_FSYNC_FAILED');
  const persisted = JSON.stringify(view.progress);
  assert.equal(persisted.includes('/secret/path'), false);
  assert.equal(persisted.includes('nope'), false);
  const dbRow = ctx.db.prepare('SELECT progress_json FROM operation WHERE id = ?').get(op.id);
  assert.match(dbRow.progress_json, /DIR_FSYNC_FAILED/);
});

test('loader installation progress stays scoped and shutdown waits for owned cancellation', async () => {
  const ops = new OperationService({ db: ctx.db, bus: ctx.bus, audit: { append() {} } });
  const instanceId = '01990000-0000-7000-8000-000000000002';
  const now = Date.now();
  new InstanceRepository(ctx.db).insert({
    id: instanceId, name: 'loader-install', core: 'forge', mcVersion: '26.3',
    rootDir: path.join(ctx.dir, 'loader-instance'), state: 'stopped', createdAtMs: now, updatedAtMs: now,
  });
  const interrupted = ops.create({ kind: 'core.installer.install', instanceId });
  ops.reconcileInterruptedLoaderInstalls();
  const restarted = new OperationService({ db: ctx.db, bus: ctx.bus, audit: { append() {} } });
  assert.equal(restarted.get(interrupted.id).error.code, 'INSTALLER_INTERRUPTED');

  const running = restarted.create({ kind: 'core.installer.install', instanceId });
  let cleanupFinished = false;
  restarted.start(running, ({ signal }) => new Promise(resolve => {
    signal.addEventListener('abort', () => setImmediate(() => {
      cleanupFinished = true;
      resolve();
    }), { once: true });
  }));
  await new Promise(resolve => setImmediate(resolve));
  await restarted.stopLoaderInstalls();
  assert.equal(restarted.get(running.id).state, 'cancelled');
  assert.equal(cleanupFinished, true);
  assert.ok(ctx.events.filter(event => event.payload?.operationId === running.id)
    .every(event => event.meta?.instanceId === instanceId));
  assert.throws(() => restarted.create({ kind: 'core.installer.install', instanceId }),
    error => error.details?.code === 'INSTALLER_SHUTDOWN');
});

test('shutdown cancels a real owned task child, waits for exit, and preserves in-flight commit', async () => {
  const operations = new OperationService({ db: ctx.db, bus: ctx.bus, audit: { append() {} } });
  const cancellable = operations.create({ kind: 'test.shutdown-cancellable' });
  const committing = operations.create({ kind: 'test.shutdown-committing' });
  let child;
  let exit;
  const childReady = new Promise(resolve => {
    operations.start(cancellable, async ({ signal }) => {
      child = spawnOwnedTask('fixture', '/bin/sleep', ['120'], { stdio: 'ignore' });
      exit = once(child, 'close');
      signal.addEventListener('abort', () => child.kill('SIGTERM'), { once: true });
      await once(child, 'spawn');
      resolve();
      await exit;
    });
  });
  let finishCommit;
  operations.start(committing, async ({ beginCommit }) => {
    beginCommit();
    await new Promise(resolve => { finishCommit = resolve; });
  });
  try {
    await childReady;
    const [ownedChild] = activeOwnedTasks();
    assert.equal(ownedChild.pid, child.pid);
    const drained = operations.beginShutdown();
    assert.deepEqual(drained.map(op => op.id), [cancellable.id, committing.id]);
    assert.throws(() => operations.create({ kind: 'test.shutdown-closed' }), error => error.details?.code === 'DAEMON_CLOSING');
    assert.equal(cancellable.state, 'cancelled');
    assert.equal(cancellable.settled, undefined);
    assert.equal(committing.controller.signal.aborted, false);
    assert.deepEqual(await exit, [null, 'SIGTERM']);
    assert.equal(ownedChild.exited, true);
    assert.equal(ownedChild.signal, 'SIGTERM');
    assert.deepEqual(activeOwnedTasks(), []);
    await operations.whenSettled(cancellable.id);
    assert.equal(cancellable.settled, true);
    assert.equal(committing.settled, undefined);
    finishCommit();
    await operations.whenSettled(committing.id);
    assert.equal(committing.state, 'succeeded');
    assert.equal(committing.settled, true);
  } finally {
    finishCommit?.();
    if (child?.exitCode === null && child.signalCode === null) child.kill('SIGTERM');
    operations.resumeAfterShutdown();
  }
  assert.doesNotThrow(() => operations.create({ kind: 'test.shutdown-reopened' }));
});
