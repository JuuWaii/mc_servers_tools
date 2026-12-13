import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { openDatabase } from '../db/database.js';
import { InstanceRepository, AuditRepository, RuntimeRepository, JavaBindingRepository } from '../db/repositories.js';
import { EventBus } from '../server/events.js';
import { createApp } from '../server/app.js';
import { InstanceService } from '../runtime/instance-service.js';
import { JavaService, requiredJavaMajor } from '../runtime/java-service.js';
import { buildJavaEnv } from '../runtime/java.js';
import { createTokenStore } from '../auth/token.js';

const TOKEN = 'cd'.repeat(32);
const MIGRATIONS = fileURLToPath(new URL('../db/migrations/', import.meta.url));
const AUTH = { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' };
const JDK_ROOT = fileURLToPath(new URL('../../.local/managed-jdks', import.meta.url));
const JAVA = path.join(JDK_ROOT, 'temurin-21', 'Contents', 'Home', 'bin', 'java');

let ctx;

before(async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mc001-java-test-'));
  const config = {
    host: '127.0.0.1',
    port: 0,
    dataDir: dir,
    dbFile: path.join(dir, 'data', 'mc001.sqlite'),
    tokenFile: path.join(dir, 'runtime', 'session-token'),
    token: TOKEN,
    version: 'test',
    limits: {
      maxBodyBytes: 8192,
      eventBufferSize: 100,
      heartbeatMs: 60000,
      requestTimeoutMs: 10000,
      headersTimeoutMs: 5000,
      keepAliveTimeoutMs: 1000,
    },
  };
  const db = openDatabase(config.dbFile, MIGRATIONS);
  const bus = new EventBus({ bufferSize: 100 });
  const instances = new InstanceRepository(db);
  const audit = new AuditRepository(db);
  const runtimes = new RuntimeRepository(db);
  const bindings = new JavaBindingRepository(db);
  const instanceService = new InstanceService({ instances, audit, bus, dataDir: dir, bindings });
  const javaService = new JavaService({ runtimes, bindings, instances, audit, bus, dataDir: dir, javaRoots: [JDK_ROOT] });
  const app = createApp({
    config,
    bus,
    services: { instances, audit, runtimes, bindings, instanceService, javaService },
    tokenStore: createTokenStore(TOKEN),
    logger: { error() {} },
  });
  await new Promise((resolve) => app.server.listen(0, '127.0.0.1', resolve));
  ctx = { dir, db, app, base: `http://127.0.0.1:${app.server.address().port}` };
});

after(async () => {
  await new Promise((resolve) => ctx.app.server.close(resolve));
  ctx.db.close();
  fs.rmSync(ctx.dir, { recursive: true, force: true });
});

async function json(res) {
  return { status: res.status, body: await res.json() };
}

async function createInstance(body) {
  return json(await fetch(`${ctx.base}/api/v1/instances`, { method: 'POST', headers: AUTH, body: JSON.stringify(body) }));
}

test('java import requires explicit probe consent', async () => {
  const r = await json(
    await fetch(`${ctx.base}/api/v1/runtimes/import`, {
      method: 'POST',
      headers: AUTH,
      body: JSON.stringify({ absPath: JAVA }),
    }),
  );
  assert.equal(r.status, 409);
  assert.equal(r.body.error.code, 'JAVA_PROBE_CONSENT_REQUIRED');
});

test('relative path / non-java path is rejected, never executed', async () => {
  const rel = await json(
    await fetch(`${ctx.base}/api/v1/runtimes/import`, {
      method: 'POST',
      headers: AUTH,
      body: JSON.stringify({ absPath: 'bin/java', consentToProbeJava: true }),
    }),
  );
  assert.equal(rel.status, 400);
  assert.equal(rel.body.error.code, 'JAVA_IMPORT_INVALID');

  const notJava = await json(
    await fetch(`${ctx.base}/api/v1/runtimes/import`, {
      method: 'POST',
      headers: AUTH,
      body: JSON.stringify({ absPath: '/bin/sh', consentToProbeJava: true }),
    }),
  );
  assert.equal(notJava.status, 400);
});

test('import a native JDK records real path, vendor, version and arch', async () => {
  const r = await json(
    await fetch(`${ctx.base}/api/v1/runtimes/import`, {
      method: 'POST',
      headers: AUTH,
      body: JSON.stringify({ absPath: JAVA, consentToProbeJava: true }),
    }),
  );
  assert.equal(r.status, 201);
  const runtime = r.body.runtime;
  assert.ok(runtime.realPath.startsWith('/'));
  assert.ok(runtime.realPath.endsWith('/java'));
  assert.equal(runtime.absPath, runtime.realPath);
  if (process.platform === 'darwin') {
    assert.notEqual(runtime.absPath, '/usr/bin/java');
    assert.equal(runtime.rosetta, false);
    assert.equal(runtime.arch, process.arch === 'arm64' ? 'arm64' : 'x86_64');
  }
  assert.ok(Number.isInteger(runtime.major) && runtime.major >= 8);
  assert.ok(['arm64', 'x86_64', 'unknown'].includes(runtime.arch));
  assert.equal(runtime.kind, 'user');
  assert.equal(runtime.verifiedAtMs > 0, true);

  const list = await json(await fetch(`${ctx.base}/api/v1/runtimes`, { headers: AUTH }));
  assert.equal(list.status, 200);
  assert.equal(list.body.items.length, 1);
  assert.equal(list.body.items[0].refCount, 0);
});

test('binding preview is non-destructive; confirm creates immutable binding', async () => {
  const runtime = (await json(await fetch(`${ctx.base}/api/v1/runtimes`, { headers: AUTH }))).body.items[0];

  const created = await createInstance({ name: 'Java绑定服', mcVersion: '1.25.0', core: 'vanilla', port: 31601 });
  assert.equal(created.status, 201);
  const id = created.body.instance.id;

  const before = await json(await fetch(`${ctx.base}/api/v1/instances/${id}`, { headers: AUTH }));
  assert.equal(before.body.instance.javaBinding, null);

  const preview = await json(
    await fetch(`${ctx.base}/api/v1/instances/${id}/java-binding`, {
      method: 'PUT',
      headers: AUTH,
      body: JSON.stringify({ runtimeId: runtime.id }),
    }),
  );
  assert.equal(preview.status, 200);
  assert.equal(preview.body.applied, false);
  assert.equal(preview.body.preview.to.runtimeId, runtime.id);
  assert.equal(preview.body.preview.affects, 'next-launch-only');

  const stillUnbound = await json(await fetch(`${ctx.base}/api/v1/instances/${id}`, { headers: AUTH }));
  assert.equal(stillUnbound.body.instance.javaBinding, null);

  const applied = await json(
    await fetch(`${ctx.base}/api/v1/instances/${id}/java-binding`, {
      method: 'PUT',
      headers: AUTH,
      body: JSON.stringify({ runtimeId: runtime.id, confirm: true }),
    }),
  );
  assert.equal(applied.status, 200);
  assert.equal(applied.body.applied, true);
  assert.ok(applied.body.binding.absPath.startsWith('/'));
  assert.equal(applied.body.binding.version, runtime.version);

  const detail = await json(await fetch(`${ctx.base}/api/v1/instances/${id}`, { headers: AUTH }));
  assert.equal(detail.body.instance.javaBinding.runtimeId, runtime.id);
  assert.equal(detail.body.instance.javaBindingRunning, null);

  const binding = await json(await fetch(`${ctx.base}/api/v1/instances/${id}/java-binding`, { headers: AUTH }));
  assert.equal(binding.status, 200);
  assert.equal(binding.body.effectiveLaunchPlan.runtimeId, runtime.id);
  assert.equal(binding.body.effectiveLaunchPlan.cwd, path.join(ctx.dir, 'instances', id));
  assert.deepEqual(binding.body.effectiveLaunchPlan.envPolicy.stripped.includes('JAVA_TOOL_OPTIONS'), true);
});

test('major mismatch is rejected for a known game version', async () => {
  const runtime = (await json(await fetch(`${ctx.base}/api/v1/runtimes`, { headers: AUTH }))).body.items[0];
  const created = await createInstance({ name: '版本不匹配', mcVersion: '1.21.4', core: 'paper', port: 31602 });
  assert.equal(created.status, 201);
  const id = created.body.instance.id;
  const res = await json(
    await fetch(`${ctx.base}/api/v1/instances/${id}/java-binding`, {
      method: 'PUT',
      headers: AUTH,
      body: JSON.stringify({ runtimeId: runtime.id, confirm: true }),
    }),
  );
  if (runtime.major === 21) {
    assert.equal(res.status, 200);
  } else {
    assert.equal(res.status, 409);
    assert.equal(res.body.error.code, 'JAVA_VERSION_MAJOR_MISMATCH');
    assert.equal(res.body.error.details.required, 21);
  }
});

test('runtime delete is blocked while referenced; unknown runtime is 404', async () => {
  const runtime = (await json(await fetch(`${ctx.base}/api/v1/runtimes`, { headers: AUTH }))).body.items[0];
  const res = await json(await fetch(`${ctx.base}/api/v1/runtimes/${runtime.id}`, { method: 'DELETE', headers: AUTH }));
  assert.equal(res.status, 409);
  assert.equal(res.body.error.code, 'JAVA_RUNTIME_IN_USE');
  assert.equal(res.body.error.details.reason, 'instance_binding');

  const missing = await json(
    await fetch(`${ctx.base}/api/v1/runtimes/0199aaaa-bbbb-7ccc-8ddd-eeeeeeeeeeee`, { method: 'DELETE', headers: AUTH }),
  );
  assert.equal(missing.status, 404);
  assert.equal(missing.body.error.code, 'JAVA_RUNTIME_NOT_FOUND');
});

test('binding endpoint is instance-scoped (404 for unknown instance)', async () => {
  const res = await json(
    await fetch(`${ctx.base}/api/v1/instances/0199aaaa-bbbb-7ccc-8ddd-eeeeeeeeeeee/java-binding`, { headers: AUTH }),
  );
  assert.equal(res.status, 404);
  assert.equal(res.body.error.code, 'INSTANCE_NOT_FOUND');
});

test('env stripping and java major mapping are deterministic', () => {
  const env = buildJavaEnv({ JAVA_TOOL_OPTIONS: '-Xmx1g', JDK_JAVA_OPTIONS: '-Dx=1', CLASSPATH: '/evil.jar', PATH: '/usr/bin', HOME: '/tmp' });
  assert.equal(env.JAVA_TOOL_OPTIONS, undefined);
  assert.equal(env.JDK_JAVA_OPTIONS, undefined);
  assert.equal(env.CLASSPATH, undefined);
  assert.equal(env.PATH, '/usr/bin');

  assert.equal(requiredJavaMajor('1.21.4'), 21);
  assert.equal(requiredJavaMajor('1.20.4'), 17);
  assert.equal(requiredJavaMajor('1.16.5'), 8);
  assert.equal(requiredJavaMajor('1.25.0'), null);
});
