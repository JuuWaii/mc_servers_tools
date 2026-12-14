import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { once, EventEmitter } from 'node:events';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setImmediate as turn } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { SessionStore } from '../auth/sessions.js';
import { generateToken } from '../auth/token.js';
import { loadConfig } from '../core/config.js';
import { openDatabase } from '../db/database.js';
import { AuditRepository, InstanceRepository } from '../db/repositories.js';
import { InstanceLocks } from '../runtime/instance-locks.js';
import { acquireInstanceLock } from '../runtime/isolation.js';
import { InstanceMaintenance } from '../runtime/maintenance.js';
import { MaintenanceCountdown } from '../runtime/maintenance-countdown.js';
import { ProcessManager } from '../runtime/process-manager.js';
import { createApp } from '../server/app.js';
import { EventBus } from '../server/events.js';

const migrations = fileURLToPath(new URL('../db/migrations/', import.meta.url));
const stop = { action: 'stop', delaySeconds: 60, confirm: true, expectedStartedAtMs: 125_000 };
const cancel = id => ({ id, confirm: true });
const tick = async (t, ms) => { t.mock.timers.tick(ms); await turn(); };

function fixture(t) {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() });
  const dataDir = mkdtempSync(join(tmpdir(), 'countdown-'));
  const config = loadConfig({ MC001_DATA_DIR: dataDir });
  const db = openDatabase(config.dbFile, migrations);
  const instances = new InstanceRepository(db);
  const locks = new InstanceLocks({ db });
  const bus = new EventBus();
  const maintenance = new InstanceMaintenance();
  const admin = generateToken();
  const tokenStore = new SessionStore({ db, staticToken: admin });
  const session = tokenStore.verify('Bearer ' + admin);
  const audit = new AuditRepository(db);
  const binding = { id: randomUUID() };
  const receipt = { id: randomUUID() };
  const jarPath = join(dataDir, 'synthetic');
  writeFileSync(jarPath, 'test');
  const jarStat = statSync(jarPath);
  const pm = new ProcessManager({ dataDir, db, instances, audit, bus, locks,
    bindings: { activeForInstance: () => binding }, coreReceipts: { getActive: () => receipt },
    memory: { reserve: () => ({}), release() {} } });
  const service = new MaintenanceCountdown({ processManager: pm, tokenStore, maintenance, bus, isClosing: () => false,
    elapsed: () => Date.now() });
  t.after(() => { service.shutdown(); db.close(); rmSync(dataDir, { recursive: true, force: true }); });

  // Only inspect this test process. All commands go to a synthetic pipe.
  const procStartText = execFileSync('ps', ['-p', String(process.pid), '-o', 'lstart='], { encoding: 'utf8' }).trim();
  function game() {
    const id = randomUUID();
    instances.insert({ id, name: id, core: 'vanilla', mcVersion: '1.21.4', state: 'running',
      rootDir: join(dataDir, id), createdAtMs: 1, updatedAtMs: 1 });
    const commands = [];
    const child = Object.assign(new EventEmitter(), { pid: process.pid, exitCode: null, signalCode: null,
      stdout: new EventEmitter(), stderr: new EventEmitter(), stdin: Object.assign(new EventEmitter(), {
        writable: true, write(text, done) { commands.push(text.trim()); done?.(); return true; },
      }) });
    const rec = { child, startedAtMs: stop.expectedStartedAtMs, procStartText, startToken: randomUUID(), stopping: false };
    acquireInstanceLock(db, id, { pid: process.pid, bootId: String(pm.bootEpoch) });
    db.prepare(`INSERT INTO instance_process(instance_id,pid,start_token,bound_java_path,started_at_ms,proc_start_text,boot_epoch)
      VALUES (?,?,?,?,?,?,?)`).run(id, process.pid, rec.startToken, jarPath, rec.startedAtMs, procStartText, String(pm.bootEpoch));
    pm.children.set(id, rec);
    pm.observeChild(id, rec);
    const finish = (saved = true) => {
      if (saved) child.stdout.emit('data', Buffer.from('[12:13:14] [Server thread/INFO]: ThreadedAnvilChunkStorage: All dimensions are saved\n'));
      child.exitCode = 0;
      child.emit('close', 0, null);
    };
    return { id, commands, rec, finish };
  }
  const a = game(), b = game();
  const restart = { ...stop, action: 'restart', trustJar: true, coreReceiptId: receipt.id };
  const launch = () => ({ binding, verified: { receipt: { ...receipt }, jarPath, jarStat } });
  const pair = (scopes = ['read', 'operate']) => tokenStore.redeem(tokenStore.createPairingCode({ scopes, instanceIds: [a.id] }));
  return { db, config, bus, instances, locks, pm, receipt, binding, service, a, b, restart, launch, pair, session, admin, tokenStore };
}

async function api(t, f) {
  const { server } = createApp({ config: f.config, tokenStore: f.tokenStore, bus: f.bus,
    services: { instances: f.instances, processManager: f.pm, maintenanceCountdown: f.service } });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => server.close(resolve)));
  return (body, { token = f.admin, id = f.a.id, suffix = '', path, afterHeaders } = {}) => new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port: server.address().port, method: body ? 'POST' : 'GET',
      path: path ?? '/api/v1/instances/' + id + '/maintenance-countdown' + suffix,
      headers: { 'content-type': 'application/json', ...(token ? { authorization: 'Bearer ' + token } : {}) } }, res => {
      let text = '';
      res.setEncoding('utf8').on('data', data => { text += data; });
      res.once('end', () => resolve({ status: res.statusCode, body: JSON.parse(text) }));
    });
    req.on('error', reject);
    if (afterHeaders) {
      server.once('request', () => { afterHeaders(); req.end(JSON.stringify(body)); });
      req.flushHeaders();
    } else req.end(body && JSON.stringify(body));
  });
}

test('HTTP read/operate ACL, exact bodies, reauthentication, conflict and stale cancellation', async t => {
  const f = fixture(t);
  const request = await api(t, f);
  const reader = f.pair(['read']), writer = f.pair(), denied = f.pair(['operate']);
  assert.equal((await request(null, { path: '/api/v1/meta' })).body.capabilities.maintenanceCountdown, true);
  assert.deepEqual((await request()).body, { nowMs: Date.now(), countdown: null });
  assert.equal((await request(null, { token: null })).status, 401);
  assert.equal((await request(null, { token: reader.token, id: f.b.id })).status, 403);
  assert.equal((await request(stop, { token: writer.token, id: f.b.id })).status, 403);
  for (const { token } of [reader, denied]) assert.equal((await request(stop, { token })).status, 403);
  for (const bad of [{ ...stop, confirm: false }, { ...stop, expectedStartedAtMs: undefined },
    { ...stop, expectedStartedAtMs: '125000' }, { ...stop, expectedStartedAtMs: 0 }, { ...stop, delaySeconds: '60' }, { ...stop, delaySeconds: 0 },
    { ...stop, delaySeconds: 120 }, { ...stop, command: 'kill' }, { ...stop, action: 'kill' },
    { ...stop, action: 'restart' }, { ...f.restart, trustJar: false }, { ...f.restart, coreReceiptId: 1 }]) {
    assert.equal((await request(bad)).status, 400);
  }
  for (const intent of [stop, f.restart]) {
    assert.equal((await request({ ...intent, expectedStartedAtMs: 124_999 })).status, 409);
    assert.equal((await request()).body.countdown, null);
  }
  assert.equal((await request(stop, { suffix: '?delaySeconds=60' })).status, 400);
  assert.equal((await request({ ...f.restart, coreReceiptId: randomUUID() })).status, 409);
  const revoked = f.pair();
  assert.equal((await request(stop, { token: revoked.token, afterHeaders: () => f.tokenStore.revoke(revoked.sessionId) })).status, 401);
  assert.equal((await request(stop, { afterHeaders: () => f.pm.children.set(f.a.id, { ...f.a.rec }) })).status, 409);
  f.pm.children.set(f.a.id, f.a.rec);
  assert.deepEqual(f.a.commands, []);
  const results = await Promise.all([request(f.restart, writer), request(f.restart, writer)]);
  assert.deepEqual(results.map(r => r.status).sort(), [201, 409]);
  const { body } = results.find(r => r.status === 201);
  const plan = body.countdown;
  assert.deepEqual(body, { nowMs: Date.now(), countdown: { id: plan.id, action: 'restart', state: 'waiting',
    scheduledAtMs: Date.now(), dueAtMs: Date.now() + 60000, notice: 'sent' } });
  assert.equal(f.a.commands.length, 1);
  const suffix = '/cancel';
  assert.equal((await request(cancel(plan.id), { token: reader.token, suffix })).status, 403);
  assert.equal((await request({ id: plan.id }, { suffix })).status, 400);
  assert.equal((await request(cancel(plan.id), { suffix, token: writer.token,
    afterHeaders: () => f.tokenStore.revoke(writer.sessionId) })).status, 401);
  assert.equal((await request(cancel(plan.id), { suffix })).body.countdown.state, 'cancelled');
  const fresh = (await request(stop)).body.countdown;
  assert.notEqual(fresh.id, plan.id);
  assert.equal((await request(cancel(plan.id), { suffix })).status, 409);
  assert.deepEqual((await request(null, reader)).body.countdown, fresh);
  assert.equal((await request(null, { id: f.b.id })).body.countdown, null);
  assert.deepEqual(f.b.commands, []);
  assert.ok(!JSON.stringify(f.db.prepare('SELECT * FROM audit_log').all()).includes(writer.token));
});

test('fixed notices are unique and cancellation clears timers, including old result cleanup', async t => {
  const { service, a, b, session } = fixture(t);
  const { countdown } = service.schedule(a.id, { ...stop, delaySeconds: 1800 }, session);
  for (const ms of [1500000, 240000, 50000]) await tick(t, ms);
  assert.deepEqual(a.commands.map(text => text.match(/(\d+ (?:分钟|秒))/)?.[0]), ['30 分钟', '5 分钟', '1 分钟', '10 秒']);
  assert.equal(service.cancel(a.id, cancel(countdown.id), session).countdown.state, 'cancelled');
  assert.match(a.commands[4], /^say .*取消/);
  await tick(t, 299999);
  assert.equal(service.get(a.id).countdown.state, 'cancelled');
  await tick(t, 1);
  assert.equal(service.get(a.id).countdown, null);
  assert.deepEqual(b.commands, []);
  service.schedule(a.id, { ...stop, delaySeconds: 300 }, session);
  await tick(t, 240000);
  assert.equal(a.commands.length, 7);
  service.shutdown();
  await tick(t, 60000);
  assert.equal(service.get(a.id).countdown.reason, 'shutdown');
  assert.equal(a.commands.length, 7);
});

test('glance rounds a single server sample up without probing, writing or finalizing a waiting plan', async t => {
  const { a, b, service, pm, db, session, tokenStore, restart } = fixture(t);
  const read = () => service.glance(a.id, 'running', Date.now());
  assert.equal(read(), null);
  const { countdown } = service.schedule(a.id, { ...restart, delaySeconds: 1800 }, session);
  const probe = t.mock.method(pm, 'verifyIdentity');
  db.exec('PRAGMA query_only=ON');
  const expected = { action: 'restart', state: 'waiting', remainingSeconds: 1800 };
  assert.deepEqual(read(), expected);
  await tick(t, 999);
  assert.deepEqual(read(), expected);
  await tick(t, 1);
  assert.deepEqual(read(), { ...expected, remainingSeconds: 1799 });
  assert.equal(service.glance(b.id, 'running', Date.now()), null);
  assert.equal(service.glance(a.id, 'stopping', Date.now()), null);
  const grant = t.mock.method(tokenStore, 'canMaintain', () => false);
  assert.equal(read(), null);
  grant.mock.restore();
  pm.children.set(a.id, { ...a.rec });
  assert.equal(read(), null);
  pm.children.set(a.id, a.rec);
  assert.deepEqual(service.get(a.id).countdown, countdown);
  assert.deepEqual(read(), { ...expected, remainingSeconds: 1799 });
  assert.equal(probe.mock.callCount(), 0);
  assert.equal(a.commands.length, 1);
  db.exec('PRAGMA query_only=OFF');
  service.cancel(a.id, cancel(countdown.id), session);
  assert.equal(read(), null);
  service.schedule(a.id, stop, session);
  assert.deepEqual(read(), { action: 'stop', state: 'waiting', remainingSeconds: 60 });
});

test('glance hides stale process evidence and lost grants without consuming the original timer', async t => {
  const { a, b, db, service, session, tokenStore, pair } = fixture(t);
  const paired = tokenStore.verify('Bearer ' + pair().token);
  service.schedule(a.id, stop, paired);
  service.schedule(b.id, stop, session);
  tokenStore.revoke(paired.sessionId);
  db.prepare('UPDATE instance_process SET start_token=? WHERE instance_id=?').run(randomUUID(), b.id);
  for (const row of [a, b]) assert.equal(service.glance(row.id, 'running', Date.now()), null);
  await tick(t, 50000);
  assert.equal(service.get(a.id).countdown.reason, 'access-lost');
  assert.equal(service.get(b.id).countdown.reason, 'process-changed');
  for (const row of [a, b]) {
    assert.equal(service.glance(row.id, 'running', Date.now()), null);
    assert.equal(row.commands.length, 1);
  }
});

test('glance follows an executing restart through confirmed stop but never attaches it to another child', async t => {
  const { a, service, pm, launch, restart, tokenStore, pair } = fixture(t);
  const session = tokenStore.verify('Bearer ' + pair().token);
  const started = Promise.withResolvers();
  const expected = { action: 'restart', state: 'executing', remainingSeconds: 0 };
  pm._resolveLaunchInputs = async () => launch();
  pm._startLocked = () => started.promise;
  service.schedule(a.id, restart, session);
  await tick(t, 60000);
  await waitFor(() => a.rec.stopping);
  await tick(t, 7000);
  assert.deepEqual(service.glance(a.id, 'stopping', Date.now()), expected);
  a.finish();
  await turn();
  assert.deepEqual(service.glance(a.id, 'stopped', Date.now()), expected);
  pm.children.set(a.id, { ...a.rec });
  assert.equal(service.glance(a.id, 'stopped', Date.now()), null);
  pm.children.delete(a.id);
  tokenStore.revoke(session.sessionId);
  assert.equal(service.glance(a.id, 'stopped', Date.now()), null);
  started.resolve({ state: 'running' });
  await waitFor(() => !service.active);
  assert.equal(service.glance(a.id, 'running', Date.now()), null);
});

test('a graceful stop executes once, cannot be cancelled after dispatch and expires in five minutes', async t => {
  const { service, a, b, session } = fixture(t);
  const { countdown } = service.schedule(a.id, stop, session);
  await tick(t, 50000);
  await tick(t, 10000);
  assert.equal(service.get(a.id).countdown.state, 'executing');
  assert.deepEqual(service.glance(a.id, 'stopping', Date.now()), { action: 'stop', state: 'executing', remainingSeconds: 0 });
  assert.equal(service.active, 1);
  assert.throws(() => service.cancel(a.id, cancel(countdown.id), session), { status: 409 });
  assert.throws(() => service.schedule(a.id, stop, session), { status: 409 });
  assert.equal(a.commands.length, 3);
  assert.equal(a.commands.at(-1), 'stop');
  a.finish();
  await turn();
  assert.equal(service.get(a.id).countdown.state, 'succeeded');
  assert.equal(service.glance(a.id, 'stopped', Date.now()), null);
  assert.equal(service.active, 0);
  assert.deepEqual(b.commands, []);
  await tick(t, 300000);
  assert.equal(service.get(a.id).countdown, null);
});

test('missing save proof or timeout cannot force, replay, or upgrade a late result', async t => {
  const { service, a, b, session } = fixture(t);
  service.schedule(a.id, stop, session);
  service.schedule(b.id, stop, session);
  await tick(t, 60000);
  a.finish(false);
  await tick(t, 60000);
  assert.equal(service.get(a.id).countdown.reason, 'save-unconfirmed');
  assert.equal(service.get(b.id).countdown.reason, 'timeout');
  assert.equal(b.rec.stopAttempt.forced, false);
  b.finish();
  await turn();
  assert.equal(service.get(b.id).countdown.reason, 'timeout');
  assert.deepEqual(b.commands.filter(c => !c.startsWith('say ')), ['stop']);
});

for (const [name, change, reason] of [
  ['revocation', (f, s) => f.tokenStore.revoke(s.sessionId), 'access-lost'],
  ['session expiry', (f, s) => f.db.prepare('UPDATE auth_session SET expires_at_ms=? WHERE id=?')
    .run(Date.now() + 30000, s.sessionId), 'access-lost'],
  ['ACL change', f => f.db.exec("UPDATE auth_session SET instance_ids_json='[]'"), 'access-lost'],
  ['child replacement', f => f.pm.children.set(f.a.id, { ...f.a.rec }), 'process-changed'],
  ['start token drift', f => f.db.prepare("UPDATE instance_process SET start_token='changed' WHERE instance_id=?").run(f.a.id), 'process-changed'],
  ['lost process lock', f => f.db.prepare('DELETE FROM instance_lock WHERE instance_id=?').run(f.a.id), 'process-changed'],
  ['hot backup', f => f.pm.hotCritical.set(f.a.id, {}), 'busy'],
  ['other operation', f => f.locks.acquire(f.a.id, { purpose: 'storage-write' }), 'busy'],
  ['new receipt', f => { f.receipt.id = randomUUID(); }, 'launch-changed'],
  ['new binding', f => { f.binding.id = randomUUID(); }, 'launch-changed'],
  ['migration', f => f.db.prepare(`INSERT INTO instance_migration
    (id,instance_id,from_mc_version,from_core,to_mc_version,to_core,state,candidate_dir,compatibility_json,created_at_ms,updated_at_ms)
    VALUES (?,?,'1.21.4','vanilla','1.21.5','paper','prepared','candidate','{}',1,1)`).run(randomUUID(), f.a.id), 'busy'],
]) {
  test(name + ' invalidates a waiting action without sending a command to any JVM', async t => {
    const f = fixture(t);
    const s = f.tokenStore.verify('Bearer ' + f.pair().token);
    f.service.schedule(f.a.id, f.restart, s);
    await change(f, s);
    await tick(t, 60000);
    const { countdown } = f.service.get(f.a.id);
    assert.equal(countdown.state, 'failed');
    assert.equal(countdown.reason, reason);
    assert.equal(f.a.commands.length, 1);
    assert.deepEqual(f.b.commands, []);
  });
}

test('a sleeping daemon never catches up an overdue action or announces past milestones', async t => {
  const { service, a, session } = fixture(t);
  service.schedule(a.id, { ...stop, delaySeconds: 600 }, session);
  await tick(t, 606000);
  assert.equal(service.get(a.id).countdown.reason, 'missed');
  assert.equal(a.commands.length, 1);
  await tick(t, 300000);
  assert.equal(service.get(a.id).countdown, null);
});

test('failed notices are visible without exposing errors and an unmanageable child cannot be scheduled', t => {
  const { a, service, session } = fixture(t);
  const { stdin } = a.rec.child;
  stdin.writable = false;
  assert.throws(() => service.schedule(a.id, stop, session), { status: 409 });
  assert.equal(service.get(a.id).countdown, null);
  stdin.writable = true;
  stdin.write = (_, done) => done(new Error('/private/synthetic'));
  const first = service.schedule(a.id, stop, session);
  assert.equal(first.countdown.notice, 'unavailable');
  stdin.write = () => { throw Error('/private/synthetic'); };
  const cancelled = service.cancel(a.id, cancel(first.countdown.id), session);
  assert.equal(cancelled.countdown.notice, 'unavailable');
  assert.doesNotMatch(JSON.stringify(cancelled), /private|synthetic|session|pid|token|say/);
});

test('manual stop wins while waiting and cannot turn into a scheduled restart', async t => {
  const { service, pm, a, restart, session } = fixture(t);
  service.schedule(a.id, restart, session);
  const manual = pm.stop(a.id, { gracefulOnly: true });
  await turn();
  assert.equal(service.get(a.id).countdown.reason, 'process-changed');
  a.finish();
  assert.equal((await manual).save, 'confirmed');
  await tick(t, 60000);
  assert.deepEqual(a.commands.filter(c => !c.startsWith('say ')), ['stop']);
});

async function waitFor(check) {
  for (let n = 0; n < 1000; n++) {
    if (check()) return;
    await turn();
  }
  assert.fail('condition not reached');
}

for (const scenario of ['confirmed', 'unconfirmed', 'revoke-before-stop', 'revoke-after-stop',
  'closing', 'late-preflight', 'memory', 'lost-operation-lock']) {
  test('restart in the real process manager: ' + scenario, async t => {
    const f = fixture(t);
    const { a, b, service, pm, launch, restart, tokenStore, db } = f;
    const s = tokenStore.verify('Bearer ' + f.pair().token);
    const entered = Promise.withResolvers();
    const preflight = Promise.withResolvers();
    pm._resolveLaunchInputs = async () => { entered.resolve(); return preflight.promise; };
    const start = t.mock.method(pm, '_startLocked', async () => ({ state: 'running' }));
    service.schedule(a.id, restart, s);
    await tick(t, 60000);
    await entered.promise;
    assert.equal(service.get(a.id).countdown.state, 'executing');
    if (scenario === 'revoke-before-stop') tokenStore.revoke(s.sessionId);
    if (scenario === 'closing') service.shutdown();
    if (scenario === 'late-preflight') await tick(t, 6000);
    if (scenario === 'lost-operation-lock') db.prepare('DELETE FROM instance_operation_lock WHERE instance_id=?').run(a.id);
    if (scenario === 'memory') pm.memory.reserve = () => { throw Object.assign(Error('private'), { code: 'INSTANCE_MEMORY_INSUFFICIENT' }); };
    preflight.resolve(launch());
    await waitFor(() => a.rec.stopping || !service.active);
    if (['confirmed', 'unconfirmed', 'revoke-after-stop'].includes(scenario)) {
      assert.equal(a.rec.stopping, true);
      assert.equal(start.mock.callCount(), 0);
      if (scenario === 'revoke-after-stop') tokenStore.revoke(s.sessionId);
      a.finish(scenario !== 'unconfirmed');
    } else {
      assert.equal(a.commands.length, 1);
    }
    await waitFor(() => !service.active);
    const { countdown } = service.get(a.id);
    if (scenario === 'confirmed') {
      assert.equal(countdown.state, 'succeeded');
      assert.equal(start.mock.callCount(), 1);
      assert.deepEqual(start.mock.calls[0].arguments[1], { trustJar: true, coreReceiptId: restart.coreReceiptId });
    } else {
      assert.equal(countdown.state, 'failed');
      assert.equal(countdown.reason, ({ unconfirmed: 'save-unconfirmed', closing: 'shutdown', 'late-preflight': 'missed',
        memory: 'memory', 'lost-operation-lock': 'busy' })[scenario] ?? 'access-lost');
      assert.equal(start.mock.callCount(), 0);
    }
    assert.deepEqual(b.commands, []);
  });
}

test('loopback API and a managed Node child: fixed announcements, normal stop and real stdout save proof', async t => {
  const f = fixture(t);
  const { id } = f.a;
  const child = spawn(process.execPath, ['-e', `
    require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
      console.log('received ' + line);
      if (line === 'stop') {
        console.log('[12:13:14] [Server thread/INFO]: ThreadedAnvilChunkStorage: All dimensions are saved');
        process.stdin.destroy();
      }
    });
  `], { cwd: f.config.dataDir, env: { HOME: f.config.dataDir }, stdio: 'pipe' });
  const closed = once(child, 'close');
  try {
    await once(child, 'spawn');
    const procStartText = execFileSync('ps', ['-p', String(child.pid), '-o', 'lstart='], { encoding: 'utf8' }).trim();
    const startToken = randomUUID();
    f.db.prepare('UPDATE instance_process SET pid=?, proc_start_text=?, start_token=? WHERE instance_id=?')
      .run(child.pid, procStartText, startToken, id);
    const rec = { child, startToken, procStartText, startedAtMs: stop.expectedStartedAtMs, stopping: false };
    f.pm.children.set(id, rec);
    f.pm.observeChild(id, rec);
    let output = '';
    child.stdout.on('data', chunk => { output += chunk; });
    const request = await api(t, f);
    const posted = await request(stop);
    assert.equal(posted.status, 201);
    await tick(t, 50000);
    await tick(t, 10000);
    assert.deepEqual(await closed, [0, null]);
    await waitFor(() => !f.service.active);
    const result = (await request()).body.countdown;
    assert.deepEqual(result, { ...posted.body.countdown, state: 'succeeded' });
    assert.deepEqual(output.split('\n').filter(line => line.startsWith('received ')), [
      'received say [方屿] 服务器将在 1 分钟后停服，请提前做好准备。',
      'received say [方屿] 服务器将在 10 秒后停服，请提前做好准备。',
      'received stop',
    ]);
    assert.equal(f.instances.get(id).stateReason, 'stop-save-confirmed');
    assert.deepEqual(f.b.commands, []);
  } finally {
    child.stdin.end();
    await closed;
  }
});

test('a timed-out preflight cannot run after a delayed continuation or replace a newer plan', async t => {
  const { pm, service, a, session, restart, launch } = fixture(t);
  const stalled = Promise.withResolvers();
  pm._resolveLaunchInputs = () => stalled.promise;
  service.schedule(a.id, restart, session);
  await tick(t, 60000);
  await tick(t, 90000);
  assert.equal(service.get(a.id).countdown.reason, 'timeout');
  stalled.resolve(launch());
  await waitFor(() => !service.active);
  assert.equal(service.get(a.id).countdown.reason, 'timeout');
  assert.equal(a.commands.length, 1);
  const next = service.schedule(a.id, { ...stop, delaySeconds: 600 }, session);
  await tick(t, 300000);
  assert.equal(service.get(a.id).countdown.id, next.countdown.id);
  assert.equal(service.get(a.id).countdown.state, 'waiting');
});

test('a manual restart owns its action and the old timer cannot operate the replacement', async t => {
  const { service, a, pm, launch, session } = fixture(t);
  service.schedule(a.id, stop, session);
  pm._resolveLaunchInputs = async () => launch();
  const replacement = { ...a.rec, startToken: randomUUID() };
  pm._startLocked = async id => {
    pm.children.set(id, replacement);
    pm.instances.setState(id, 'running', null, Date.now());
    return { state: 'running' };
  };
  const immediate = pm.restart(a.id);
  await waitFor(() => a.rec.stopping);
  a.finish();
  assert.equal((await immediate).save, 'confirmed');
  await tick(t, 60000);
  assert.equal(service.get(a.id).countdown.reason, 'process-changed');
  assert.deepEqual(a.commands.filter(c => !c.startsWith('say ')), ['stop']);
  assert.equal(pm.children.get(a.id), replacement);
});

test('clock rollback and a changed static credential both fail closed', async t => {
  const { service, a, b, session, tokenStore } = fixture(t);
  service.schedule(a.id, stop, session);
  service.elapsed = () => Date.now() + 7000;
  await tick(t, 50000);
  assert.equal(service.get(a.id).countdown.reason, 'missed');
  service.schedule(b.id, stop, session);
  tokenStore.staticStore = null;
  await tick(t, 60000);
  assert.equal(service.get(b.id).countdown.reason, 'access-lost');
  assert.equal(a.commands.length, 1);
  assert.equal(b.commands.length, 1);
});
