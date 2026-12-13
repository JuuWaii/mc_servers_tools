import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';
import tar from 'tar-stream';

import { openDatabase } from '../db/database.js';
import { AuditRepository, InstanceRepository, JavaBindingRepository, RuntimeRepository } from '../db/repositories.js';
import { nativeJavaArch } from '../runtime/java.js';
import { JavaInstaller } from '../runtime/java-installer.js';
import { JavaService } from '../runtime/java-service.js';
import { OperationService } from '../runtime/operations.js';
import { createApp } from '../server/app.js';
import { EventBus } from '../server/events.js';

const MIGRATIONS = fileURLToPath(new URL('../db/migrations/', import.meta.url));
const ADMIN = 'a1'.repeat(32);
const READER = 'b2'.repeat(32);

async function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mc001-jdk-lifecycle-'));
  const root = path.join(dir, 'runtimes');
  const downloads = path.join(root, 'downloads');
  fs.mkdirSync(downloads, { recursive: true });
  const db = openDatabase(path.join(dir, 'data', 'fixture.sqlite'), MIGRATIONS);
  const bus = new EventBus({ bufferSize: 100 });
  const runtimes = new RuntimeRepository(db);
  const bindings = new JavaBindingRepository(db);
  const instances = new InstanceRepository(db);
  const audit = new AuditRepository(db);
  const operations = new OperationService({ db, bus, audit });
  const javaInstaller = new JavaInstaller({ dataDir: dir, runtimes, audit, bus, operations });
  const javaService = new JavaService({ dataDir: dir, runtimes, bindings, instances, audit, bus });
  const config = {
    dataDir: dir, host: '127.0.0.1', port: 0, version: 'test',
    limits: { maxBodyBytes: 8192, requestTimeoutMs: 10000, headersTimeoutMs: 5000, keepAliveTimeoutMs: 1000 },
  };
  const tokenStore = {
    verify(header) {
      if (header === `Bearer ${ADMIN}`) return { actor: 'fixture-admin', scopes: ['admin', 'read'] };
      if (header === `Bearer ${READER}`) return { actor: 'fixture-reader', scopes: ['read'] };
      return null;
    },
    hasScope(session, scope) { return session.scopes.includes(scope); },
  };
  const app = createApp({
    config, bus, services: { javaInstaller, javaService, operations }, tokenStore, logger: { error() {} },
  });
  t.after(async () => {
    if (app.server.listening) await new Promise((resolve) => app.server.close(resolve));
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  await new Promise((resolve) => app.server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${app.server.address().port}/api/v1`;
  async function request(endpoint, method = 'GET', body, token = ADMIN) {
    const response = await fetch(`${base}${endpoint}`, {
      method, body: body === undefined ? undefined : JSON.stringify(body),
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    });
    return { status: response.status, body: await response.json() };
  }
  async function install(input) {
    const started = await request('/runtimes/install', 'POST', input);
    assert.equal(started.status, 202);
    const operationId = started.body.operation.id;
    await operations.whenSettled(operationId);
    return (await request(`/operations/${operationId}`)).body.operation;
  }
  return { root, downloads, db, bus, runtimes, bindings, instances, operations, javaService, request, install };
}

function launcher(major, arch, build) {
  const version = major === 8 ? '1.8.0_482' : `${major}.0.1`;
  return `#!/bin/sh
test "$1" = -XshowSettings:properties && test "$2" = -version || exit 64
test -z "$JAVA_TOOL_OPTIONS$JDK_JAVA_OPTIONS$CLASSPATH" || exit 65
cat <<'PROBE'
    java.version = ${version}
    java.runtime.version = ${build}
    java.vendor = MC001 Fixture
    os.arch = ${arch}
PROBE
`;
}

async function archive(fixture, { major, arch, build = `${major}.0.1+7` }) {
  const output = path.join(fixture.downloads, `${major}-${arch}.tgz`);
  const pack = tar.pack();
  pack.entry({ name: 'jdk/bin/java', mode: 0o755 }, launcher(major, arch, build));
  pack.finalize();
  const chunks = [];
  for await (const chunk of pack) chunks.push(chunk);
  const bytes = zlib.gzipSync(Buffer.concat(chunks));
  fs.writeFileSync(output, bytes);
  return { archivePath: output, sha256: crypto.createHash('sha256').update(bytes).digest('hex'), expectedMajor: major, expectedArch: arch };
}

function insertRuntime(f, { id, kind = 'managed', state = 'active', pinnedByUser = false }) {
  const absPath = path.join(f.root, id, 'bin', 'java');
  fs.mkdirSync(path.dirname(absPath), { recursive: true });
  fs.writeFileSync(absPath, launcher(17, 'arm64', '17.0.1+7'), { mode: 0o755 });
  const now = Date.now();
  return f.runtimes.insert({
    id, kind, state, pinnedByUser, absPath, realPath: fs.realpathSync(absPath),
    vendor: 'MC001 Fixture', version: '17.0.1+7', major: 17, arch: 'arm64',
    createdAtMs: now, updatedAtMs: now,
  });
}

function auditFault(f, action) {
  f.db.exec(`CREATE TRIGGER fail_java_audit BEFORE INSERT ON audit_log WHEN NEW.action = '${action}'
    BEGIN SELECT RAISE(ABORT, 'fixture audit failure'); END;`);
  return () => f.db.exec('DROP TRIGGER fail_java_audit');
}

test('archive installation validates Java 8 build, architecture and cancellation before publishing', async (t) => {
  const f = await fixture(t);
  const arch = nativeJavaArch();
  const java8 = await archive(f, { major: 8, arch, build: '1.8.0_482-b08' });
  const java21 = await archive(f, { major: 21, arch });
  const j8 = await f.install(java8);
  assert.equal(j8.state, 'succeeded', JSON.stringify(j8.error));
  const [old] = f.runtimes.list();
  assert.equal(old.major, 8);
  assert.equal(old.version, '1.8.0_482-b08');
  const original = fs.readFileSync(old.absPath);

  const wrongArch = await f.install({ ...java21, expectedArch: arch === 'arm64' ? 'x86_64' : 'arm64' });
  assert.equal(wrongArch.state, 'failed');
  assert.equal(wrongArch.error.code, 'RUNTIME_ARCHIVE_INVALID');
  assert.match(wrongArch.error.message, new RegExp(arch));
  const wrongMajor = await f.install({ ...java21, expectedMajor: 17 });
  assert.equal(wrongMajor.error.code, 'JAVA_VERSION_MAJOR_MISMATCH');

  const cancelAtActivation = f.bus.subscribe(({ topic, data }) => {
    if (topic === 'operation.progress' && data.kind === 'runtime.install' && data.progress?.phase === 'activate') {
      f.operations.cancel(data.operationId);
    }
  });
  const cancelled = await f.install(java21);
  cancelAtActivation();
  assert.equal(cancelled.state, 'cancelled');
  assert.deepEqual(f.runtimes.list().map(({ id }) => id), [old.id]);
  assert.deepEqual(fs.readFileSync(old.absPath), original);
  assert.deepEqual(fs.readdirSync(path.join(f.root, '.staging')), []);

  const dropFailure = auditFault(f, 'runtime.install');
  const failed = await f.install(java21);
  dropFailure();
  assert.equal(failed.state, 'failed');
  assert.match(failed.error.message, /fixture audit failure/);
  assert.deepEqual(f.runtimes.list().map(({ id }) => id), [old.id]);
  assert.deepEqual(fs.readdirSync(f.root).sort(), ['.staging', 'downloads', old.id].sort());
  assert.deepEqual(fs.readFileSync(old.absPath), original);

  let committingCancellation;
  const cancelDuringPublication = f.bus.subscribe(({ topic, data }) => {
    if (topic !== 'operation.progress' || data.kind !== 'runtime.install' || data.state !== 'committing') return;
    try { f.operations.cancel(data.operationId); } catch (error) { committingCancellation = error.code; }
  });
  const installed = await f.install(java21);
  cancelDuringPublication();
  assert.equal(committingCancellation, 'OPERATION_COMMITTING');
  assert.equal(installed.state, 'succeeded', JSON.stringify(installed.error));
  assert.deepEqual(f.runtimes.list().map(({ major }) => major).sort((a, b) => a - b), [8, 21]);
  assert.deepEqual(fs.readFileSync(old.absPath), original);
  assert.deepEqual(fs.readdirSync(path.join(f.root, '.staging')), []);

  assert.equal((await f.request(`/runtimes/${old.id}`, 'DELETE')).status, 200);
  const duplicate = await f.install(java8);
  assert.equal(duplicate.error.code, 'RUNTIME_ALREADY_INSTALLED');
  assert.equal((await f.request(`/runtimes/${old.id}/restore`, 'POST')).status, 200);
  assert.deepEqual(fs.readFileSync(old.absPath), original);
});

test('admin preflight, GC and restore preserve a managed runtime ID and reject private imports', async (t) => {
  const f = await fixture(t);
  const runtime = insertRuntime(f, { id: 'managed-gc-fixture', state: 'deprecated' });
  const endpoint = `/runtimes/${runtime.id}`;
  const original = fs.readFileSync(runtime.absPath);
  assert.equal((await f.request(`${endpoint}/delete-preflight`, 'GET', undefined, READER)).status, 403);
  assert.equal((await f.request(`${endpoint}/restore`, 'POST', undefined, READER)).status, 403);
  assert.equal((await f.request(endpoint, 'DELETE', undefined, READER)).status, 403);
  const preview = await f.request(`${endpoint}/delete-preflight`);
  assert.deepEqual(preview.body, {
    runtimeId: runtime.id, allowed: true, reason: null, refCount: 0, activeRefCount: 0,
    running: false, state: 'deprecated', recoverable: false, quarantinedAtMs: null,
  });
  assert.equal(fs.existsSync(path.join(f.root, '.trash')), false);

  assert.deepEqual((await f.request(endpoint, 'DELETE')).body, { deleted: true, runtimeId: runtime.id, recoverable: true });
  assert.equal(fs.existsSync(runtime.absPath), false);
  const quarantineJava = path.join(f.root, '.trash', runtime.id, 'bin', 'java');
  assert.deepEqual(fs.readFileSync(quarantineJava), original);
  const retired = (await f.request('/runtimes')).body.items[0];
  assert.equal(retired.state, 'missing');
  assert.equal(retired.recoverable, true);
  assert.ok(retired.quarantinedAtMs > 0);
  assert.equal((await f.request('/runtimes/import', 'POST', { absPath: quarantineJava, consentToProbeJava: true })).status, 400);

  assert.equal((await f.request(endpoint, 'DELETE')).status, 200);
  assert.equal(f.db.prepare("SELECT count(*) AS n FROM audit_log WHERE action = 'runtime.delete'").get().n, 1);
  assert.deepEqual((await f.request(`${endpoint}/restore`, 'POST')).body, {
    restored: true, runtimeId: runtime.id, state: 'deprecated',
  });
  assert.equal(f.runtimes.get(runtime.id).state, 'deprecated');
  assert.deepEqual(fs.readFileSync(runtime.absPath), original);
  assert.equal(fs.existsSync(quarantineJava), false);
});

test('GC refuses protected and misdirected runtime paths without moving their files', async (t) => {
  const f = await fixture(t);
  const history = insertRuntime(f, { id: 'managed-gc-history' });
  const running = insertRuntime(f, { id: 'managed-gc-running' });
  const pinned = insertRuntime(f, { id: 'managed-gc-pinned', pinnedByUser: true });
  const user = insertRuntime(f, { id: 'user-gc', kind: 'user' });
  const system = insertRuntime(f, { id: 'system-gc', kind: 'system_detected' });
  const escaped = insertRuntime(f, { id: 'managed-gc-path' });
  const now = Date.now();
  f.instances.insert({ id: 'fixture-instance', name: 'Fixture', mcVersion: '1.20.4', core: 'vanilla',
    rootDir: f.root, state: 'stopped', createdAtMs: now, updatedAtMs: now });
  f.bindings.insert({ id: 'retired-binding', instanceId: 'fixture-instance', runtimeId: history.id,
    resolvedAbsPath: history.realPath, resolvedVendor: history.vendor, resolvedVersion: history.version,
    resolvedArch: history.arch, resolvedAtMs: now, activatedAtMs: now, retiredAtMs: now });
  f.db.prepare(`INSERT INTO instance_process
    (instance_id,pid,start_token,bound_java_path,started_at_ms,bound_runtime_id) VALUES (?,?,?,?,?,?)`)
    .run('fixture-instance', 999999, 'fixture-token', '/recorded/different/path/bin/java', now, running.id);
  fs.renameSync(path.dirname(path.dirname(escaped.absPath)), path.join(f.root, 'moved-synthetically'));
  fs.symlinkSync(path.join(f.root, 'moved-synthetically'), path.dirname(path.dirname(escaped.absPath)));
  for (const [runtime, reason] of [
    [history, 'historical_binding'], [running, 'running_instance'], [pinned, 'pinned_by_user'],
    [user, 'user_owned'], [system, 'system_java'], [escaped, 'runtime_files_unavailable'],
  ]) {
    const endpoint = `/runtimes/${runtime.id}`;
    const { body: preview } = await f.request(`${endpoint}/delete-preflight`);
    assert.equal(preview.allowed, false);
    assert.equal(preview.reason, reason);
    const result = await f.request(endpoint, 'DELETE');
    assert.equal(result.status, 409);
    assert.equal(result.body.error.details.reason, reason);
    assert.equal(f.runtimes.get(runtime.id).state, 'active');
    assert.equal(fs.existsSync(runtime.absPath), true);
  }
  assert.equal(fs.existsSync(path.join(f.root, '.trash')), false);
});

test('GC and restore retries handle interrupted audit commits and refuse occupied destinations', async (t) => {
  const f = await fixture(t);
  const runtime = insertRuntime(f, { id: 'managed-gc-retry' });
  const endpoint = `/runtimes/${runtime.id}`;
  const active = path.dirname(path.dirname(runtime.absPath));
  const original = fs.readFileSync(runtime.absPath);
  const dropDeleteFault = auditFault(f, 'runtime.delete');
  assert.equal((await f.request(endpoint, 'DELETE')).status, 500);
  assert.equal(f.runtimes.get(runtime.id).state, 'missing');
  assert.equal(fs.existsSync(active), false);
  dropDeleteFault();
  assert.equal((await f.request(endpoint, 'DELETE')).status, 200);

  fs.mkdirSync(active);
  const occupied = path.join(active, 'keep');
  fs.writeFileSync(occupied, 'unrelated');
  assert.equal((await f.request(`${endpoint}/restore`, 'POST')).status, 409);
  assert.equal(fs.readFileSync(occupied, 'utf8'), 'unrelated');
  fs.rmSync(active, { recursive: true });

  const dropRestoreFault = auditFault(f, 'runtime.restore');
  assert.equal((await f.request(`${endpoint}/restore`, 'POST')).status, 500);
  assert.equal(f.runtimes.get(runtime.id).state, 'missing');
  assert.deepEqual(fs.readFileSync(runtime.absPath), original);
  dropRestoreFault();

  assert.equal((await f.request(`${endpoint}/restore`, 'POST')).status, 200);
  assert.equal(f.runtimes.get(runtime.id).state, 'active');
  assert.deepEqual(fs.readFileSync(runtime.absPath), original);
});
