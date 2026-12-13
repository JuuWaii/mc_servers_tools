import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { EventEmitter, once } from 'node:events';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { SessionStore } from '../auth/sessions.js';
import { WatchService } from '../auth/watch.js';
import { loadConfig } from '../core/config.js';
import { openDatabase } from '../db/database.js';
import { AuditRepository, InstanceRepository } from '../db/repositories.js';
import { InstanceLocks } from '../runtime/instance-locks.js';
import { InstanceService } from '../runtime/instance-service.js';
import { MAX_LOG_LINE_BYTES } from '../runtime/log-buffer.js';
import { ProcessManager } from '../runtime/process-manager.js';
import { StopAttempt } from '../runtime/stop-attempt.js';
import { createApp } from '../server/app.js';
import { EventBus } from '../server/events.js';

const migrations = fileURLToPath(new URL('../db/migrations/', import.meta.url));
const heap = 'java.lang.OutOfMemoryError: Java heap space';
const syntheticChild = () => Object.assign(new EventEmitter(), {
  stdin: new EventEmitter(), stdout: new EventEmitter(), stderr: new EventEmitter(),
});

function fixture(t, logCapacity) {
  const dataDir = mkdtempSync(join(tmpdir(), 'exit-triage-'));
  const config = loadConfig({ MC001_DATA_DIR: dataDir });
  const db = openDatabase(config.dbFile, migrations);
  const instances = new InstanceRepository(db);
  const audit = new AuditRepository(db);
  const bus = new EventBus({ bufferSize: 20 });
  const deps = { db, dataDir, instances, audit, bus, logCapacity };
  const manager = new ProcessManager(deps);
  const instanceService = new InstanceService(deps);
  const create = name => instanceService.create({ name, mcVersion: '1.21.4' }).id;
  const a = create('Alpha');
  const b = create('Beta');
  const view = id => instanceService.getOrThrow(id);
  const hint = (id = a) => manager.exitDiagnosis(view(id));
  const services = { instances, instanceService, audit, processManager: manager,
    instanceLocks: new InstanceLocks({ db }), watch: new WatchService({ instances, processManager: manager }) };
  const admin = randomBytes(32).toString('hex');
  const tokens = new SessionStore({ db, staticToken: admin });
  let server;
  t.after(async () => {
    if (server) await new Promise(resolve => server.close(resolve));
    db.close();
    rmSync(dataDir, { recursive: true, force: true });
  });

  function attach(id = a, child = syntheticChild()) {
    const rec = { child, stopping: false };
    instances.setState(id, 'running', null, Date.now());
    manager.children.set(id, rec);
    manager.observeChild(id, rec);
    return {
      rec, child,
      send: (text, pipe = 'stderr') => child[pipe].emit('data', Buffer.from(text)),
      close: (code = 1, signal = null) => child.emit('close', code, signal),
    };
  }

  async function listen() {
    ({ server } = createApp({ config, services, bus, tokenStore: tokens }));
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const base = 'http://127.0.0.1:' + server.address().port + '/api/v1';
    return async (path, { token = admin, status = 200, method, body, etag } = {}) => {
      const res = await fetch(base + path, {
        method, body: body && JSON.stringify(body),
        headers: { 'content-type': 'application/json', ...(token && { authorization: 'Bearer ' + token }),
          ...(etag && { 'if-match': etag }) },
      });
      assert.equal(res.status, status, path);
      assert.equal(res.headers.get('cache-control'), 'no-store');
      return res.json();
    };
  }
  return { a, b, view, hint, attach, manager, services, tokens, deps, listen };
}

test('repair acknowledges a committed crash once, without writing a clean-save receipt or touching the world', async t => {
  const { a, b, manager, services, attach, view, hint, listen, tokens, deps } = fixture(t);
  manager.locks = services.instanceLocks;
  const call = await listen();
  const path = '/instances/' + a;
  const pair = (instanceId, scopes) => tokens.redeem(tokens.createPairingCode({ instanceIds: [instanceId], scopes }));
  const read = pair(a, ['read']);
  const allowed = pair(a, ['read', 'operate']);
  const other = pair(b, ['read', 'operate']);
  const child = attach();
  child.send(heap + '\n');
  child.close(7);
  const { repairRevision: revision } = (await call(path, allowed)).instance;
  assert.match(revision, /^[a-f0-9]{32}$/);
  assert.equal((await call(path, read)).instance.repairRevision, undefined);
  assert.doesNotMatch(JSON.stringify(await call('/instances')), /repairRevision/);
  const body = { action: 'prepare-repair', confirm: true, revision };
  const request = (options = {}) => call(path + '/actions', { method: 'POST', body, ...options });
  await request({ ...read, status: 403 });
  await request({ ...other, status: 403 });
  for (const changes of [{ confirm: false }, { revision: 1 }, { skipped: '1' }]) {
    await request({ status: 400, body: { ...body, ...changes } });
  }
  await request({ status: 409, body: { ...body, revision: 'b'.repeat(32) } });
  const lease = await manager.locks.acquire(a, { purpose: 'start' });
  await request({ status: 409 });
  await lease.release();
  assert.equal(view(a).state, 'crashed');
  assert.ok(hint());
  const result = await request(allowed);
  assert.deepEqual(result.result, { state: 'stopped', save: 'unconfirmed' });
  await request({ status: 409 });
  assert.equal(view(a).state, 'stopped');
  assert.equal(view(a).stateReason, 'repair-after-crash');
  assert.equal(hint(), undefined);
  assert.equal(manager.locks.inspect(a), null);
  const rows = deps.audit.list().filter(x => x.action === 'instance.prepare-repair');
  assert.equal(rows.length, 1);
  assert.equal(rows[0].detail.save, 'unconfirmed');
  assert.deepEqual(Object.keys(rows[0].detail).sort(), ['exitedAtMs', 'save']);
  assert.ok(!JSON.stringify([rows, deps.bus.since(0)]).includes(revision));
});

test('repair is bound to the exact exit, rechecks access, and refuses unexplained process / lock state', async t => {
  const { manager, services, a, attach, view, deps: { db, instances } } = fixture(t);
  manager.locks = services.instanceLocks;
  const ctx = { actor: 'test', authorize() {} };
  const crash = () => { const child = attach(); child.send('failed\n'); child.close(3); return manager.repairRevision(view(a)); };
  const old = crash();
  const revision = crash();
  assert.notEqual(old, revision);
  await assert.rejects(manager.prepareRepair(a, old, ctx));
  let authorizations = 0;
  await assert.rejects(manager.prepareRepair(a, revision, { ...ctx, authorize() {
    if (++authorizations === 2) throw Error('revoked');
  } }), /revoked/);
  db.prepare('INSERT INTO instance_process(instance_id,pid,start_token,bound_java_path,started_at_ms) VALUES(?,?,?,?,?)')
    .run(a, process.pid, 'unknown', process.execPath, Date.now());
  await assert.rejects(manager.prepareRepair(a, revision, ctx));
  db.prepare('DELETE FROM instance_process WHERE instance_id=?').run(a);
  db.prepare('INSERT INTO instance_lock(instance_id,owner_pid,owner_boot_id,acquired_at_ms) VALUES(?,?,?,?)')
    .run(a, process.pid, 'test', Date.now());
  await assert.rejects(manager.prepareRepair(a, revision, ctx));
  db.prepare('DELETE FROM instance_lock WHERE instance_id=?').run(a);
  assert.equal(view(a).state, 'crashed');
  assert.equal(manager.locks.inspect(a), null);
  const at = view(a).updatedAtMs;
  instances.setState(a, 'crashed', 'exit code 3', at + 1);
  assert.equal(manager.repairRevision(view(a)), undefined);
  await assert.rejects(manager.prepareRepair(a, revision, ctx));
  instances.setState(a, 'crashed', 'exit code 3', at);
  manager.clearExitDiagnosis(a);
  await assert.rejects(manager.prepareRepair(a, revision, ctx));
  assert.equal(view(a).state, 'crashed');
});

test('real child drains before classification; only authorized instance GET includes the safe hint', async t => {
  const { a, b, attach, deps, view, listen, services, tokens } = fixture(t);
  const call = await listen();
  const path = '/instances/' + a;
  const child = spawn(process.execPath, ['-e', `
    console.error('/private/synthetic-case/session-marker');
    console.error('Exception in thread "Server thread" ' + ${JSON.stringify(heap)});
    process.exitCode = 7;
  `], { cwd: deps.dataDir, env: { HOME: deps.dataDir }, stdio: 'pipe' });
  const closed = once(child, 'close');
  await once(child, 'spawn');
  deps.db.prepare('INSERT INTO instance_process(instance_id,pid,start_token,bound_java_path,started_at_ms) VALUES(?,?,?,?,?)')
    .run(a, child.pid, 'synthetic', process.execPath, Date.now());
  attach(a, child);
  await closed;
  const snapshot = view(a);
  assert.equal(snapshot.state, 'crashed');
  assert.equal(snapshot.stateReason, 'exit code 7');
  assert.equal(snapshot.isolation.pid, null);
  assert.ok(!('exitDiagnosis' in snapshot));
  const read = tokens.redeem(tokens.createPairingCode({ instanceIds: [a], scopes: ['read'] }));
  const noRead = tokens.redeem(tokens.createPairingCode({ instanceIds: [a], scopes: ['operate'] }));
  const { instance } = await call(path, read);
  assert.deepEqual(instance, { ...snapshot, exitDiagnosis: {
    code: 'heap', exitedAtMs: snapshot.updatedAtMs, seq: 2, scanned: 2, partial: false,
  } });
  assert.equal((await call(path + '/logs?cursor=1&limit=1', read)).items[0].seq, instance.exitDiagnosis.seq);
  await call(path, { token: null, status: 401 });
  await call(path, { token: noRead.token, status: 403 });
  await call('/instances/' + b, { token: read.token, status: 403 });
  tokens.revoke(read.sessionId);
  await call(path, { token: read.token, status: 401 });
  const invitation = services.watch.issue({ instanceIds: [a], durationMinutes: 15 });
  const guest = services.watch.redeem({ code: invitation.code });
  await call(path, { ...guest, status: 401 });
  const board = await call('/watch/status', guest);
  const patch = await call(path, { method: 'PATCH', body: { name: 'Alpha 2' }, etag: snapshot.nameEtag });
  for (const result of [board, patch, await call('/instances'), deps.audit.list(), deps.bus.since(0)]) {
    assert.doesNotMatch(JSON.stringify(result), /exitDiagnosis|exitedAtMs/);
  }
  assert.deepEqual((await call(path)).instance.exitDiagnosis, instance.exitDiagnosis);
});

test('new process excludes previous runs and old pipes even if data arrives after exit or a replacement', t => {
  const { a, b, manager, attach, hint, view } = fixture(t);
  const old = attach();
  old.send(heap + '\nleft over');
  old.close();
  assert.equal(hint().code, 'heap');
  assert.equal(hint().partial, true);
  const previous = view(a);
  const replaced = attach();
  assert.equal(manager.exitDiagnosis(previous), undefined);
  replaced.send(heap + '\n');
  const current = attach();
  const other = attach(b);
  replaced.send(heap + '\n');
  replaced.close();
  assert.equal(view(a).state, 'running');
  other.send(heap + '\n');
  other.close();
  current.send('ordinary output\n', 'stdout');
  current.child.emit('exit', 2, null);
  assert.equal(hint(), undefined);
  current.send('still draining\n');
  current.close(2);
  assert.deepEqual(hint(), { code: 'unknown', seq: null, scanned: 2, partial: false, exitedAtMs: view(a).updatedAtMs });
  assert.equal(hint(b).code, 'heap');
  const next = attach();
  next.child.emit('exit', 1, null);
  next.send(heap.slice(0, 9));
  next.send(heap.slice(9) + '\r\n');
  next.close();
  assert.equal(hint().code, 'heap');
  assert.equal(hint().scanned, 1);
  assert.equal(hint().partial, false);
});

test('sequence boundaries survive reverse timestamps, rollover and the manager exit line', t => {
  const { attach, a, manager, hint } = fixture(t, 2);
  const ring = manager.logBuffer(a);
  ring.append('stderr', heap, 900);
  const first = attach();
  ring.append('stdout', 'discarded', 800);
  const hit = ring.append('stderr', heap, 700);
  ring.append('stdout', 'trailer', 600);
  first.close();
  assert.equal(hint().seq, hit.seq);
  assert.equal(hint().partial, true);
  assert.equal(hint().scanned, 2);
  assert.ok(ring.info().firstSeq > hit.seq);
  const second = attach();
  second.send('no new evidence\n');
  second.close();
  assert.equal(hint().code, 'unknown');
  assert.equal(hint().partial, false);
});

test('unframed tail, truncated lines, empty ring and stream loss cannot become complete evidence', t => {
  const { a, manager, attach, hint } = fixture(t);
  for (const output of [heap, heap + 'x'.repeat(MAX_LOG_LINE_BYTES) + '\n']) {
    const child = attach();
    child.send(output);
    child.close();
    assert.equal(hint().partial, true);
    assert.equal(hint().code, 'unknown');
    assert.equal(hint().seq, null);
  }
  const aborted = attach();
  aborted.child.stderr.readableAborted = true;
  aborted.close(null, 'SIGTERM');
  assert.equal(hint().partial, true);
  assert.equal(hint().code, 'unknown');
  manager.logs.delete(a);
  manager.logCapacity = 0;
  const empty = attach();
  empty.send(heap + '\n');
  empty.close();
  assert.equal(hint().partial, true);
  assert.equal(hint().scanned, 0);
  assert.equal(hint().code, 'unknown');
});

test('the per-crash line and byte budgets exclude older matching lines', t => {
  const { attach, hint } = fixture(t);
  for (const [output, expected] of [
    ['filler\n'.repeat(500), 500],
    [('x'.repeat(MAX_LOG_LINE_BYTES) + '\n').repeat(65), 64],
  ]) {
    const child = attach();
    child.send(heap + '\n' + output);
    child.close();
    assert.equal(hint().code, 'unknown');
    assert.equal(hint().partial, true);
    assert.equal(hint().scanned, expected);
  }
});

test('code zero, graceful shutdown and intentional force never diagnose, even with a matching line', t => {
  const { attach, hint, view, a, manager } = fixture(t);
  const scan = t.mock.method(manager.logBuffer(a), 'since');
  for (const mode of ['zero', 'normal', 'force']) {
    const child = attach();
    child.send(heap + '\n');
    if (mode !== 'zero') {
      child.rec.stopping = true;
      const stop = child.rec.stopAttempt = new StopAttempt(1, null);
      stop.delivered = true;
      stop.saved = true;
      stop.forced = mode === 'force';
    }
    if (mode === 'force') child.close(null, 'SIGKILL');
    else child.close(0);
    assert.equal(view(a).state, 'stopped');
    assert.equal(hint(), undefined);
    if (mode !== 'zero') assert.equal(child.rec.stopAttempt.outcome.save, mode === 'force' ? 'unconfirmed' : 'confirmed');
  }
  assert.equal(scan.mock.callCount(), 0);
});

test('missing manager, daemon restart, detached recovery and deletion cannot resurrect a previous hint', async t => {
  const { a, attach, listen, deps, manager, services, view } = fixture(t);
  const call = await listen();
  const path = '/instances/' + a;
  const child = attach();
  child.send(heap + '\n');
  child.close();
  const snapshot = view(a);
  assert.equal((await call(path)).instance.exitDiagnosis.code, 'heap');
  writeFileSync(join(snapshot.isolation.rootDir, 'logs', 'console.log'), heap + '\n');
  const reboot = new ProcessManager(deps);
  for (const processManager of [undefined, {}, reboot]) {
    services.processManager = processManager;
    assert.deepEqual((await call(path)).instance, snapshot);
  }
  assert.equal(reboot.logs.size, 0);

  services.processManager = manager;
  const exited = spawn(process.execPath, ['-e', ''], { cwd: deps.dataDir, env: { HOME: deps.dataDir } });
  await once(exited, 'close');
  deps.db.prepare('INSERT INTO instance_process(instance_id,pid,start_token,bound_java_path,started_at_ms) VALUES(?,?,?,?,?)')
    .run(a, exited.pid, 'detached', process.execPath, Date.now());
  deps.instances.setState(a, 'running', null, Date.now());
  manager.reconcileOrdinaryProcesses();
  const recovered = (await call(path)).instance;
  assert.equal(recovered.state, 'crashed');
  assert.equal(recovered.stateReason, 'daemon-recovered-exit');
  assert.ok(!('exitDiagnosis' in recovered));
  assert.equal(manager.exitDiagnosis(snapshot), undefined);
  const last = attach();
  last.send(heap + '\n');
  last.close();
  const beforeDelete = view(a);
  await call(path + '?confirm=wrong', { method: 'DELETE', status: 400 });
  assert.equal(manager.exitDiagnosis(beforeDelete).code, 'heap');
  await call(path + '?confirm=Alpha', { method: 'DELETE' });
  assert.equal(manager.exitDiagnosis(beforeDelete), undefined);
  await call(path, { status: 404 });
});

test('diagnostic failure never changes crash state, log delivery or a failed shutdown receipt', t => {
  const { a, attach, manager, hint, view, deps } = fixture(t);
  const child = attach();
  child.rec.stopping = true;
  const stop = child.rec.stopAttempt = new StopAttempt(1, null);
  stop.delivered = true;
  const scan = t.mock.method(manager.logBuffer(a), 'since', () => { throw new Error('fixture-only read failure'); });
  child.send(heap + '\n');
  assert.equal(scan.mock.callCount(), 0);
  child.close(4);
  assert.equal(scan.mock.callCount(), 1);
  assert.equal(hint(), undefined);
  assert.equal(view(a).state, 'crashed');
  assert.equal(stop.outcome.state, 'failed');
  assert.equal(stop.outcome.save, 'unconfirmed');
  assert.deepEqual(deps.bus.since(0).slice(-2).map(e => e.topic), ['log.line', 'instance.state']);
});

test('uncertain generation exit never publishes a hint before its bookkeeping is committed', t => {
  const { a, attach, hint, deps, view } = fixture(t);
  const child = attach();
  Object.assign(child.rec, { runId: 'missing-generation', startToken: 'missing-token' });
  child.child.pid = 1;
  child.send(heap + '\n');
  child.close();
  assert.equal(view(a).state, 'running');
  assert.equal(deps.bus.since(0).at(-1).topic, 'process.recovery_required');
  deps.instances.setState(a, 'crashed', 'exit code 1', Date.now());
  assert.equal(hint(), undefined);
});

test('crash summaries are bounded, and unknown output does not borrow a prior cause', t => {
  const { a, attach, hint, deps } = fixture(t, 4);
  const first = attach();
  first.send(heap + '\n');
  first.close();
  for (let i = 0; i < 128; i++) {
    const id = 'synthetic-' + i;
    deps.instances.insert({ id, name: id, core: 'vanilla', mcVersion: '1.21.4',
      rootDir: join(deps.dataDir, id), state: 'running', createdAtMs: 1, updatedAtMs: 1 });
    const child = attach(id);
    child.send('[12:00:01 ERROR]: [Example] Unrelated failure\n' + heap + '\n');
    child.close();
    assert.equal(hint(id).code, 'unknown');
    assert.equal(hint(id).seq, null);
  }
  assert.equal(hint(), undefined);
  assert.equal(hint('synthetic-0').code, 'unknown');
});
