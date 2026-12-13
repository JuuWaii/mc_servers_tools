import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { openDatabase } from '../db/database.js';
import { InstanceRepository, AuditRepository, JavaBindingRepository } from '../db/repositories.js';
import { InstanceService } from '../runtime/instance-service.js';
import { InstanceLocks } from '../runtime/instance-locks.js';
import { SchedulerService } from '../runtime/scheduler.js';
import { saveFormatFor } from '../runtime/save-confirmation.js';
import { ProcessManager } from '../runtime/process-manager.js';
import { createApp } from '../server/app.js';
import { EventBus } from '../server/events.js';

const migrations = fileURLToPath(new URL('../db/migrations/', import.meta.url));
const ack = '[12:13:14] [Server thread/INFO]: ThreadedAnvilChunkStorage: All dimensions are saved';
const worker = `
  const readline = require('node:readline');
  const [message, exit, reply] = process.argv.slice(1);
  let marker;
  readline.createInterface({ input: process.stdin }).on('line', line => {
    if (line.startsWith('function mc001:save_')) marker = line.slice(9);
    if (line === 'save-all flush' && reply) {
      const output = reply.replaceAll('@marker@', marker);
      if (output.startsWith('stderr:')) console.error(output.slice(7));
      else console.log(output);
    }
    if (line !== 'stop') return;
    console.log('stop received');
    setTimeout(() => {
      if (message.startsWith('stderr:')) console.error(message.slice(7));
      else console.log(message);
      process.exitCode = Number(exit);
      process.stdin.destroy();
    }, 250);
  });
  console.log('waiting');
`;

async function fixture(t, { message = ack, exit = 0, reply = '', onGameActivity, game = { core: 'vanilla', mcVersion: '1.20.4' } } = {}) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mc001-stop-fixture-'));
  const db = openDatabase(path.join(dataDir, 'data', 'fixture.sqlite'), migrations);
  const bus = new EventBus({ bufferSize: 100 });
  const instances = new InstanceRepository(db);
  const audit = new AuditRepository(db);
  const bindings = new JavaBindingRepository(db);
  const locks = new InstanceLocks({ db });
  const manager = new ProcessManager({ db, instances, audit, bindings, bus, dataDir, locks, onGameActivity,
    memory: { reserve() { return {}; }, release() {} } });
  const instanceService = new InstanceService({ dataDir, instances, bindings, audit, bus,
    saveRestriction: instance => manager.saveRestriction(instance) });
  const { id } = instanceService.create({ name: 'Test child', ...game });
  const child = spawn(process.execPath, ['-e', worker, message, String(exit), reply], {
    cwd: dataDir, env: { HOME: dataDir }, stdio: 'pipe',
  });
  manager.watchGameProcess(child);
  const closed = once(child, 'close');
  await once(child.stdout, 'data');
  const procStartText = execFileSync('ps', ['-p', String(child.pid), '-o', 'lstart='], { encoding: 'utf8' }).trim();
  db.prepare(`INSERT INTO instance_process (instance_id,pid,start_token,bound_java_path,started_at_ms,proc_start_text)
    VALUES (?,?,?,?,?,?)`).run(id, child.pid, 'test', process.execPath, Date.now(), procStartText);
  instances.setState(id, 'running', null, Date.now());
  const rec = { child, procStartText, stopping: false };
  manager.children.set(id, rec);
  manager.observeChild(id, rec);
  const scheduler = new SchedulerService({ db, instances, processManager: manager, locks, audit, bus,
    storageProvider: async () => null });
  const secret = randomBytes(32).toString('hex');
  const viewer = randomBytes(32).toString('hex');
  const app = createApp({
    config: { dataDir, host: '127.0.0.1', port: 0, token: secret, limits: { maxBodyBytes: 8192 } },
    services: { instances, instanceService, processManager: manager, instanceLocks: locks, audit, bindings, scheduler }, bus,
    tokenStore: {
      verify(header) {
        if (header === 'Bearer ' + secret) return { actor: 'test', scopes: ['read', 'operate'], instanceIds: [id] };
        if (header === 'Bearer ' + viewer) return { actor: 'reader', scopes: ['read'], instanceIds: [id] };
        return null;
      },
      hasScope(session, scope) { return session.scopes.includes(scope); },
    },
  });
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    await closed;
    await new Promise(resolve => app.server.close(resolve));
    assert.equal(app.activeRequests(), 0);
    db.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
  });
  await new Promise(resolve => app.server.listen(0, '127.0.0.1', resolve));
  const endpoint = 'http://127.0.0.1:' + app.server.address().port + '/api/v1/instances/' + id;
  const request = async (body, { signal, token = secret } = {}) => {
    const response = await fetch(endpoint + (body ? '/actions' : ''), {
      headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
      method: body ? 'POST' : 'GET', body: body && JSON.stringify(body), signal,
    });
    return { status: response.status, ...await response.json() };
  };
  return { db, manager, id, child, rec, request, closed, viewer, instances, scheduler };
}

test('independent stop deadlines send one command, never signal and preserve a late save and close', async t => {
  const activity = [];
  const { request, child, rec, manager, id } = await fixture(t, { onGameActivity: active => activity.push(active) });
  const kill = t.mock.method(child, 'kill');
  const write = t.mock.method(child.stdin, 'write');
  const longer = request({ action: 'stop', graceful: true, timeoutMs: 3000 });
  const short = await request({ action: 'stop', timeoutMs: 10 });
  assert.equal(short.status, 202);
  assert.deepEqual(short.result, { state: 'stopping', pid: child.pid, stopped: false, graceful: false, save: 'unconfirmed' });
  assert.equal((await request()).instance.state, 'stopping');
  assert.deepEqual(activity, [true]);
  assert.throws(() => manager.writeConsole(id, 'list'), /正在停服/);
  const final = await longer;
  assert.deepEqual(activity, [true, false]);
  assert.equal(final.status, 200);
  assert.deepEqual(final.result, { state: 'stopped', stopped: true, graceful: true, save: 'confirmed', pid: child.pid });
  assert.equal(write.mock.callCount(), 1);
  assert.equal(kill.mock.callCount(), 0);
  assert.equal(rec.stopAttempt.waiters.size, 0);
  assert.equal((await request()).instance.stateReason, 'stop-save-confirmed');
});

test('retry after the only observer timed out follows the original process without signalling it', async t => {
  const { request, child, rec } = await fixture(t);
  const write = t.mock.method(child.stdin, 'write');
  const signal = t.mock.method(child, 'kill');
  const pending = await request({ action: 'stop', timeoutMs: 5 });
  assert.equal(pending.status, 202);
  assert.equal(rec.stopAttempt.waiters.size, 0);
  const retried = await request({ action: 'stop', gracefulOnly: true });
  assert.equal(retried.status, 200);
  assert.equal(retried.result.save, 'confirmed');
  assert.equal(retried.result.pid, pending.result.pid);
  assert.equal(write.mock.callCount(), 1);
  assert.equal(signal.mock.callCount(), 0);
});

test('disconnect during stop keeps tracking the child without a second command', async t => {
  const { request, child, rec, closed, instances, id } = await fixture(t);
  const abort = new AbortController();
  const result = request({ action: 'stop' }, { signal: abort.signal });
  for (let i = 0; !rec.stopping && i < 200; i++) await delay(5);
  assert.equal(rec.stopping, true);
  abort.abort();
  await assert.rejects(result, { name: 'AbortError' });
  await closed;
  assert.equal(child.signalCode, null);
  assert.equal(instances.get(id).state, 'stopped');
  assert.equal((await request()).instance.stateReason, 'stop-save-confirmed');
});

test('missing proof and abnormal exits are not successful saves or successful restarts', async t => {
  const { manager, id, instances } = await fixture(t, { message: '<Steve> ' + ack });
  manager._resolveLaunchInputs = async () => ({ binding: {} });
  const launch = t.mock.method(manager, '_startLocked', () => assert.fail('must not replace process'));
  await assert.rejects(manager.restart(id), error => error.details?.code === 'RESTART_STOP_UNCONFIRMED' && error.details.save === 'unconfirmed');
  assert.equal(launch.mock.callCount(), 0);
  assert.equal(instances.get(id).stateReason, 'stop-save-unconfirmed');
});

test('a late clean exit after a restart timeout never triggers a background replacement', async t => {
  const { manager, id, closed, instances, child } = await fixture(t);
  manager._resolveLaunchInputs = async () => ({ binding: {} });
  const stop = manager._stopLocked.bind(manager);
  t.mock.method(manager, '_stopLocked', (id, options, ctx) => stop(id, { ...options, timeoutMs: 5 }, ctx));
  const launch = t.mock.method(manager, '_startLocked', () => assert.fail('unexpected replacement'));
  await assert.rejects(manager.restart(id), error => error.details?.code === 'RESTART_STOP_UNCONFIRMED'
    && error.details.state === 'stopping' && !error.details.stopped);
  assert.equal(instances.get(id).state, 'stopping');
  await closed;
  assert.equal(child.signalCode, null);
  assert.equal(instances.get(id).stateReason, 'stop-save-confirmed');
  assert.equal(launch.mock.callCount(), 0);
});

test('explicit kill during stop respects hot backup exclusion and cannot confirm a save', async t => {
  const { manager, id, request, child } = await fixture(t);
  assert.equal((await request({ action: 'stop', timeoutMs: 5 })).status, 202);
  manager.hotCritical.set(id, {});
  assert.equal((await request({ action: 'kill' })).error.code, 'STORAGE_HOT_BUSY');
  assert.equal(child.killed, false);
  manager.hotCritical.delete(id);
  const result = await request({ action: 'kill' });
  assert.equal(result.status, 200);
  assert.equal(result.result.forced, true);
  assert.equal(result.result.save, 'unconfirmed');
});

test('abnormal exit after acknowledgement is a failure and retains crash state', async t => {
  const { request } = await fixture(t, { exit: 7 });
  const failed = await request({ action: 'stop' });
  assert.equal(failed.status, 409);
  assert.equal(failed.error.code, 'INSTANCE_STOP_FAILED');
  assert.equal(failed.error.details.save, 'unconfirmed');
  assert.equal((await request()).instance.state, 'crashed');
});

test('invalid legacy options do not escalate, and explicit kill awaits authorization, identity and process close', async t => {
  const { request, viewer, child, db, id, manager } = await fixture(t);
  for (const body of [{ graceful: false }, { graceful: 1 }, { timeoutMs: -2 }, { timeoutMs: '2' }, { timeoutMs: 120001 }]) {
    assert.equal((await request({ action: 'stop', ...body })).status, 400);
  }
  assert.equal((await request({ action: 'kill' }, { token: viewer })).status, 403);
  db.prepare("UPDATE instance_process SET proc_start_text='mismatch' WHERE instance_id=?").run(id);
  assert.equal((await request({ action: 'kill' })).error.code, 'PROCESS_IDENTITY_MISMATCH');
  assert.equal(child.killed, false);
  db.prepare('UPDATE instance_process SET proc_start_text=? WHERE instance_id=?').run(manager.children.get(id).procStartText, id);
  const killed = await request({ action: 'kill' });
  assert.equal(killed.status, 200);
  assert.equal(killed.result.killed, true);
  assert.equal(killed.result.pid, child.pid);
  assert.equal(killed.result.graceful, false);
  assert.equal(killed.result.save, 'unconfirmed');
  assert.equal(manager.status(id).running, false);
  assert.equal((await request()).instance.stateReason, 'stop-forced');
});

test('failed command delivery does not leave a live process stuck in stopping', async t => {
  const { request, child } = await fixture(t);
  t.mock.method(child.stdin, 'write', (_line, callback) => { queueMicrotask(() => callback(Error('unavailable'))); return false; });
  const response = await request({ action: 'stop' });
  assert.equal(response.status, 409);
  assert.equal(response.error.code, 'INSTANCE_STOP_FAILED');
  assert.equal((await request()).instance.state, 'running');
  assert.equal(child.killed, false);
});

const loaderPrefix = '[01:01:25] [Server thread/INFO] [minecraft/MinecraftServer]: ';
const loaderReady = '[01:01:25] [Server thread/INFO] [minecraft/DedicatedServer]: Done (2.001s)! For help, type "help"';
const loaderReplies = ['Unknown function @marker@', 'Saving the game (this may take a moment!)', 'Saved the game']
  .map(text => loaderPrefix + 'System chat: ' + text).join('\n');
const savingChunks = loaderPrefix + 'Saving chunks for level ServerLevel[world]';

async function modernFixture(t, { reply = loaderReplies, message = savingChunks, ready = true, exit } = {}) {
  const ctx = await fixture(t, { reply, message, exit });
  const { rec, child } = ctx;
  rec.saveFormat = saveFormatFor({ core: 'forge', mcVersion: '26.3', loader: 'forge', loaderVersion: '66.1.8' },
    { receipt: { provider: 'forge', gameVersion: '26.3' }, loader: {} });
  assert.ok(rec.saveFormat);
  if (ready) child.stdout.emit('data', Buffer.from(loaderReady + '\n'));
  return { ...ctx, writes: t.mock.method(child.stdin, 'write') };
}

test('26.3 manual, scheduled and stop requests use distinct markers and one write per transaction', async t => {
  const { request, id, scheduler, writes, manager, instances } = await modernFixture(t);
  manager.allowHotBackups = true;
  assert.equal(manager.canHotBackup(id), false);
  assert.equal((await request({ action: 'save' })).result.saved, true);
  assert.deepEqual(await scheduler.runSave(id, 1000), {
    state: 'succeeded', evidence: loaderPrefix + 'System chat: Saved the game',
  });
  const first = await request({ action: 'stop', timeoutMs: 5 });
  assert.equal(first.status, 202);
  assert.equal(first.result.save, 'unconfirmed');
  const stop = await request({ action: 'stop', timeoutMs: 2000 });
  assert.equal(stop.result.save, 'confirmed');
  assert.equal(instances.get(id).stateReason, 'stop-save-confirmed');
  const commands = writes.mock.calls.map(call => call.arguments[0]);
  assert.equal(commands.length, 3);
  assert.equal(new Set(commands.map(line => line.split('\n')[0])).size, 3);
  for (const [index, line] of commands.entries()) {
    assert.match(line, /^function mc001:save_[0-9a-f]{32}\nsave-all flush\n(?:stop\n)?$/);
    assert.equal(line.endsWith('stop\n'), index === 2);
  }
});

test('26.3 restart launches once and only after this child has saved and exited normally', async t => {
  const { manager, id, child } = await modernFixture(t);
  manager._resolveLaunchInputs = async () => ({ binding: {} });
  const launch = t.mock.method(manager, '_startLocked', async () => {
    assert.equal(child.exitCode, 0);
    assert.equal(manager.children.has(id), false);
    return { pid: 12345 };
  });
  const result = await manager.restart(id);
  assert.equal(launch.mock.callCount(), 1);
  assert.equal(result.previousPid, child.pid);
  assert.equal(result.save, 'confirmed');
});

for (const [reason, options] of [
  ['stderr', { reply: 'stderr:' + loaderReplies }],
  ['missing completion even with old stop line', { reply: loaderReplies.split('\n').slice(0, 2).join('\n'), message: ack }],
  ['reported failure after flush', { message: loaderPrefix + 'System chat: Saving failed' }],
  ['failed write during shutdown', { message: '[01:01:26] [IO-Worker/ERROR] [minecraft/ChunkMap]: Failed to write chunk' }],
  ['abnormal exit', { exit: 4 }],
]) {
  test('26.3 restart refuses ' + reason, async t => {
    const { manager, id } = await modernFixture(t, options);
    manager._resolveLaunchInputs = async () => ({ binding: {} });
    t.mock.method(manager, '_startLocked', () => assert.fail('unexpected replacement'));
    await assert.rejects(manager.restart(id), e => e.details?.code === 'RESTART_STOP_UNCONFIRMED'
      && e.details.save === 'unconfirmed');
  });
}

test('incomplete startup cannot issue game control probes, chat and stderr cannot arm them', async t => {
  const { scheduler, manager, writes, child, id } = await modernFixture(t, { ready: false });
  child.stderr.emit('data', Buffer.from(loaderReady + '\n'));
  child.stdout.emit('data', Buffer.from('<Player> ' + loaderReady + '\n'));
  assert.equal((await scheduler.runSave(id, 500)).state, 'failed');
  const result = await manager.stop(id);
  assert.equal(result.save, 'unconfirmed');
  assert.deepEqual(writes.mock.calls.map(call => call.arguments[0]), ['stop\n']);
});

test('force overrides a 26.3 acknowledgement before normal exit', async t => {
  const { manager, id, rec } = await modernFixture(t);
  await manager.stop(id, { timeoutMs: 5 });
  for (let i = 0; !rec.stopAttempt.saved && i < 30; i++) await delay(5);
  assert.equal(rec.stopAttempt.saved, true);
  const result = await manager.kill(id);
  assert.equal(result.forced, true);
  assert.equal(result.save, 'unconfirmed');
});

test('an expired flush cannot supply a proof to the following save or another child', async t => {
  const { scheduler, id, child, writes, manager, rec } = await modernFixture(t, { reply: '' });
  assert.equal((await scheduler.runSave(id, 100)).reason, 'save-confirm-timeout');
  const previous = writes.mock.calls[0].arguments[0].split('\n')[0].slice(9);
  const ongoing = scheduler.runSave(id, 200);
  for (let i = 0; i < 100 && writes.mock.callCount() < 2; i++) await delay(2);
  assert.equal(writes.mock.callCount(), 2);
  child.stdout.emit('data', Buffer.from(loaderReplies.replace('@marker@', previous) + '\n'));
  assert.equal((await ongoing).reason, 'save-confirm-timeout');
  const replaced = scheduler.runSave(id, 500);
  for (let i = 0; i < 100 && writes.mock.callCount() < 3; i++) await delay(2);
  assert.equal(writes.mock.callCount(), 3);
  const marker = writes.mock.calls[2].arguments[0].split('\n')[0].slice(9);
  manager.children.set(id, { ...rec });
  try {
    child.stdout.emit('data', Buffer.from(loaderReplies.replace('@marker@', marker) + '\n'));
    assert.equal((await replaced).state, 'failed');
    assert.equal(rec.manualFlush, null);
  } finally {
    manager.children.set(id, rec);
  }
});

test('a partial stdout line from before a flush cannot complete the fresh marker', async t => {
  const { child, id, scheduler } = await modernFixture(t, { reply: loaderReplies.slice(loaderReplies.indexOf('@marker@')) });
  child.stdout.emit('data', Buffer.from(loaderPrefix + 'System chat: Unknown function '));
  assert.equal((await scheduler.runSave(id, 200)).reason, 'save-confirm-timeout');
});

test('26.3 vanilla manual save and stop accept only the vanilla logger and still require exit', async t => {
  const plain = text => text.replaceAll(' [minecraft/MinecraftServer]', '').replaceAll(' [minecraft/DedicatedServer]', '');
  const { rec, child, request } = await fixture(t, { reply: plain(loaderReplies), message: plain(savingChunks) });
  rec.saveFormat = saveFormatFor({ core: 'vanilla', mcVersion: '26.3' },
    { receipt: { provider: 'mojang', gameVersion: '26.3' } });
  child.stdout.emit('data', Buffer.from(plain(loaderReady) + '\n'));
  assert.equal((await request({ action: 'save' })).result.saved, true);
  const { result } = await request({ action: 'stop', timeoutMs: 2000 });
  assert.equal(result.save, 'confirmed');
  assert.equal(child.exitCode, 0);
});

test('manual and scheduled save report failure when a failure precedes an apparent success', async t => {
  const { id, scheduler, request } = await modernFixture(t, {
    reply: loaderReplies.replace('Saved the game', 'Saving failed\n' + loaderPrefix + 'System chat: Saved the game'),
  });
  const manual = await request({ action: 'save' });
  assert.equal(manual.status, 409);
  assert.equal(manual.error.details.code, 'SAVE_CONFIRM_UNAVAILABLE');
  assert.equal((await scheduler.runSave(id, 1000)).reason, 'save-confirm-missing');
});

test('older vanilla keeps its single flush and shutdown evidence without sending marker commands', async t => {
  const { id, child, request, scheduler } = await fixture(t, { reply: '[01:02:03] [Server thread/INFO]: Saved the game' });
  const writes = t.mock.method(child.stdin, 'write');
  assert.equal((await request({ action: 'save' })).result.saved, true);
  assert.equal((await scheduler.runSave(id, 1000)).state, 'succeeded');
  assert.equal((await request({ action: 'stop', timeoutMs: 2000 })).result.save, 'confirmed');
  assert.deepEqual(writes.mock.calls.map(call => call.arguments[0]), ['save-all flush\n', 'save-all flush\n', 'stop\n']);
});

const foliaGame = { core: 'folia', mcVersion: '1.21.4' };
const foliaHash = 'dcf2333211c1468c8eddc482bc8549600818cc661a709124a79c752f8fa2ac3a';
const foliaReceipt = { provider: 'folia', gameVersion: '1.21.4', artifactSha256: foliaHash };
const foliaLines = [
  '[01:25:53 INFO]: [RegionShutdownThread] Scheduler halted',
  '[01:25:54 INFO]: [RegionShutdownThread] Saved all worlds',
  '[01:25:54 INFO]: [RegionShutdownThread] Saved all player data',
  '[01:25:54 INFO]: Waiting for I/O tasks to complete...',
  '[01:25:54 INFO]: All I/O tasks to complete',
];
const foliaEnd = foliaLines.join('\n');

function pinFolia({ manager, rec, id }) {
  manager.coreReceipts = { getActive: key => key === id ? foliaReceipt : null };
  rec.saveFormat = saveFormatFor(foliaGame, { receipt: foliaReceipt, jarSha256: 'sha256:' + foliaHash });
  assert.equal(rec.saveFormat, 'folia-shutdown-only');
}

test('Folia shutdown proof is pinned to the official build and verified bytes', () => {
  const verified = { receipt: foliaReceipt, jarSha256: 'sha256:' + foliaHash };
  for (const game of [ { ...foliaGame, core: 'paper' }, { ...foliaGame, mcVersion: '1.21.3' } ]) {
    assert.equal(saveFormatFor(game, verified), null);
  }
  for (const change of [{ artifactSha256: '1'.repeat(64) }, { provider: 'purpur' }, { gameVersion: '1.21.5' }]) {
    assert.equal(saveFormatFor(foliaGame, { ...verified, receipt: { ...foliaReceipt, ...change } }), null);
  }
  assert.equal(saveFormatFor(foliaGame, { ...verified, jarSha256: 'sha256:' + '2'.repeat(64) }), null);
});

test('Folia restart requires ordered shutdown evidence on the exiting child and writes only stop', async t => {
  const ctx = await fixture(t, { game: foliaGame, message: foliaEnd });
  pinFolia(ctx);
  const { child, manager, id } = ctx;
  const writes = t.mock.method(child.stdin, 'write');
  manager._resolveLaunchInputs = async () => ({ binding: {} });
  const launch = t.mock.method(manager, '_startLocked', async () => {
    assert.equal(child.exitCode, 0);
    return { pid: 12345 };
  });
  assert.equal((await manager.restart(id)).save, 'confirmed');
  assert.equal(launch.mock.callCount(), 1);
  assert.deepEqual(writes.mock.calls.map(call => call.arguments[0]), ['stop\n']);
});

for (const [reason, message, exit = 0] of [
  ['old output followed by generic acknowledgement', ack],
  ['stderr', 'stderr:' + foliaEnd],
  ['missing final drain', foliaLines.slice(0, 4).join('\n')],
  ['player message', foliaEnd.replace('[RegionShutdownThread] Saved all worlds', '<Steve> [RegionShutdownThread] Saved all worlds')],
  ['false region prefix on I/O wait', foliaEnd.replace('Waiting for I/O', '[RegionShutdownThread] Waiting for I/O')],
  ['foreign logger on I/O completion', foliaEnd.replace('All I/O', '[Plugin] All I/O')],
  ['missing player save logger', foliaEnd.replace('[RegionShutdownThread] Saved all player', 'Saved all player')],
  ['out of order', [0, 2, 1, 3, 4].map(i => foliaLines[i]).join('\n')],
  ['failed write', foliaEnd + '\n[01:16:01 ERROR]: Failed to save chunk'],
  ['nonzero exit', foliaEnd, 1],
]) {
  test('Folia cannot restart on ' + reason, async t => {
    const ctx = await fixture(t, { game: foliaGame, message, exit });
    pinFolia(ctx);
    const { manager, id, child } = ctx;
    child.stdout.emit('data', Buffer.from(foliaEnd + '\n'));
    manager._resolveLaunchInputs = async () => ({ binding: {} });
    t.mock.method(manager, '_startLocked', () => assert.fail('unexpected restart'));
    await assert.rejects(manager.restart(id), e => e.details?.code === 'RESTART_STOP_UNCONFIRMED' && e.details.save === 'unconfirmed');
  });
}

test('Folia skips existing saves without stdin, allows pause/delete and preserves stopped backup plans', async t => {
  const ctx = await fixture(t, { game: foliaGame, message: foliaEnd });
  const { scheduler, id, manager, child, db, request } = ctx;
  const rrule = 'FREQ=MINUTELY;INTERVAL=15';
  const plan = scheduler.create(id, { kind: 'save', rrule });
  pinFolia(ctx);
  const writes = t.mock.method(child.stdin, 'write');
  assert.equal((await request()).instance.saveRestriction, 'folia-shutdown-only');
  const manual = await request({ action: 'save' });
  assert.equal(manual.status, 409);
  assert.equal(manual.error.details.code, 'SAVE_UNSUPPORTED');
  assert.match(manual.error.message, /正常停服/);
  const unsupported = e => e.details?.code === 'SAVE_UNSUPPORTED';
  assert.throws(() => scheduler.create(id, { kind: 'save', rrule }), unsupported);
  await scheduler.runOne(db.prepare('SELECT * FROM instance_schedule WHERE id = ?').get(plan.id));
  const [item] = scheduler.list(id);
  assert.equal(item.lastResult.state, 'skipped');
  assert.equal(item.lastResult.reason, 'save-unsupported');
  assert.equal(item.history[0].reason, 'save-unsupported');
  assert.equal(scheduler.update(id, plan.id, { enabled: false }).enabled, false);
  assert.throws(() => scheduler.update(id, plan.id, { enabled: true }), unsupported);
  scheduler.remove(id, plan.id);
  assert.equal(writes.mock.callCount(), 0);
  assert.equal(manager.canHotBackup(id), false);
  assert.equal((await request({ action: 'stop' })).result.save, 'confirmed');
  assert.equal((await request()).instance.saveRestriction, 'folia-shutdown-only');
  assert.throws(() => scheduler.create(id, { rrule }), unsupported);
  const backup = scheduler.create(id, { kind: 'snapshot', rrule, snapshotOptions: { mode: 'stopped', retention: { keepLast: 3 } } });
  assert.equal(backup.snapshotOptions.retention.keepLast, 3);
  manager.coreReceipts.getActive = () => ({ ...foliaReceipt, artifactSha256: '0'.repeat(64) });
  assert.equal((await request()).instance.saveRestriction, undefined);
  assert.equal(scheduler.create(id, { rrule }).kind, 'save');
});
