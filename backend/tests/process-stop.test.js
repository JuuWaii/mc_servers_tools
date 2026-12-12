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
import { ProcessManager } from '../runtime/process-manager.js';
import { createApp } from '../server/app.js';
import { EventBus } from '../server/events.js';

const migrations = fileURLToPath(new URL('../db/migrations/', import.meta.url));
const ack = '[12:13:14] [Server thread/INFO]: ThreadedAnvilChunkStorage: All dimensions are saved';
const worker = `
  const readline = require('node:readline');
  const [message, exit] = process.argv.slice(1);
  readline.createInterface({ input: process.stdin }).on('line', line => {
    if (line !== 'stop') return;
    console.log('stop received');
    setTimeout(() => {
      console.log(message);
      process.exitCode = Number(exit);
      process.stdin.destroy();
    }, 250);
  });
  console.log('waiting');
`;

async function fixture(t, { message = ack, exit = 0 } = {}) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mc001-stop-fixture-'));
  const db = openDatabase(path.join(dataDir, 'data', 'fixture.sqlite'), migrations);
  const bus = new EventBus({ bufferSize: 100 });
  const instances = new InstanceRepository(db);
  const audit = new AuditRepository(db);
  const bindings = new JavaBindingRepository(db);
  const locks = new InstanceLocks({ db });
  const instanceService = new InstanceService({ dataDir, instances, bindings, audit, bus });
  const manager = new ProcessManager({ db, instances, audit, bindings, bus, dataDir, locks,
    memory: { reserve() { return {}; }, release() {} } });
  const { id } = instanceService.create({ name: 'Test child', core: 'vanilla', mcVersion: '1.20.4' });
  const child = spawn(process.execPath, ['-e', worker, message, String(exit)], {
    cwd: dataDir, env: { HOME: dataDir }, stdio: 'pipe',
  });
  const closed = once(child, 'close');
  await once(child.stdout, 'data');
  const procStartText = execFileSync('ps', ['-p', String(child.pid), '-o', 'lstart='], { encoding: 'utf8' }).trim();
  db.prepare(`INSERT INTO instance_process (instance_id,pid,start_token,bound_java_path,started_at_ms,proc_start_text)
    VALUES (?,?,?,?,?,?)`).run(id, child.pid, 'test', process.execPath, Date.now(), procStartText);
  instances.setState(id, 'running', null, Date.now());
  const rec = { child, procStartText, stopping: false };
  manager.children.set(id, rec);
  manager.observeChild(id, rec);
  const secret = randomBytes(32).toString('hex');
  const viewer = randomBytes(32).toString('hex');
  const app = createApp({
    config: { dataDir, host: '127.0.0.1', port: 0, token: secret, limits: { maxBodyBytes: 8192 } },
    services: { instances, instanceService, processManager: manager, instanceLocks: locks, audit, bindings }, bus,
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
  return { db, manager, id, child, rec, request, closed, viewer, instances };
}

test('independent stop deadlines send one command, never signal and preserve a late save and close', async t => {
  const { request, child, rec, manager, id } = await fixture(t);
  const kill = t.mock.method(child, 'kill');
  const write = t.mock.method(child.stdin, 'write');
  const longer = request({ action: 'stop', graceful: true, timeoutMs: 3000 });
  const short = await request({ action: 'stop', timeoutMs: 10 });
  assert.equal(short.status, 202);
  assert.deepEqual(short.result, { state: 'stopping', pid: child.pid, stopped: false, graceful: false, save: 'unconfirmed' });
  assert.equal((await request()).instance.state, 'stopping');
  assert.throws(() => manager.writeConsole(id, 'list'), /正在停服/);
  const final = await longer;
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
