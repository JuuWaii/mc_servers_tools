import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import net from 'node:net';
import http from 'node:http';
import { once } from 'node:events';
import crypto from 'node:crypto';
import { Worker } from 'node:worker_threads';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { openDatabase } from '../db/database.js';
import { InstanceRepository, AuditRepository, RuntimeRepository, JavaBindingRepository } from '../db/repositories.js';
import { EventBus } from '../server/events.js';
import { createApp } from '../server/app.js';
import { InstanceService } from '../runtime/instance-service.js';
import { JavaService } from '../runtime/java-service.js';
import { ProcessManager, validateCoreMetadata, instanceCoreForSource } from '../runtime/process-manager.js';
import { InstanceLocks } from '../runtime/instance-locks.js';
import { CoreReceiptStore } from '../runtime/core-receipts.js';
import { classifyMigrationIntegrity } from '../runtime/migration-integrity.js';
import { writeJournal } from '../components/crash-journal.mjs';
import { armConsent, recordConsent, CONSENT_PHRASE } from '../runtime/eula-consent.js';
import { persistGenerationIntent } from '../runtime/new-instance-generation-journal.js';

const MIGRATIONS = fileURLToPath(new URL('../db/migrations/', import.meta.url));
const JDK_ROOT = fileURLToPath(new URL('../../.local/managed-jdks', import.meta.url));
const J17 = path.join(JDK_ROOT, 'temurin-17', 'Contents', 'Home', 'bin', 'java');
const J21 = path.join(JDK_ROOT, 'temurin-21', 'Contents', 'Home', 'bin', 'java');
const TOKEN = '9a'.repeat(32);
const READ_TOKEN = '5b'.repeat(32);
const AUTH = { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' };

let ctx;

before(async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mc001-proc-test-'));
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
      eventBufferSize: 200,
      heartbeatMs: 60000,
      requestTimeoutMs: 10000,
      headersTimeoutMs: 5000,
      keepAliveTimeoutMs: 1000,
      sseMaxPerSession: 2,
      sseMaxGlobal: 8,
      sseMaxPending: 10,
      authFailuresPerMinute: 100,
    },
  };
  const db = openDatabase(config.dbFile, MIGRATIONS);
  const bus = new EventBus({ bufferSize: 200 });
  const instances = new InstanceRepository(db);
  const audit = new AuditRepository(db);
  const runtimes = new RuntimeRepository(db);
  const bindings = new JavaBindingRepository(db);
  const instanceService = new InstanceService({ instances, audit, bus, dataDir: dir, bindings });
  const javaService = new JavaService({ runtimes, bindings, instances, audit, bus, dataDir: dir, javaRoots: [JDK_ROOT] });
  const locks = new InstanceLocks({ db });
  const coreReceipts = new CoreReceiptStore({ db, locks, allowTestInsert: true });
  const processManager = new ProcessManager({ db, instances, bindings, audit, bus, dataDir: dir, locks, coreReceipts });
  const readInstanceIds = [];
  const app = createApp({
    config,
    bus,
    services: { instances, audit, runtimes, bindings, instanceService, javaService, processManager, instanceLocks: locks },
    tokenStore: {
      verify(h) {
        if (h === `Bearer ${READ_TOKEN}`) return { actor: 'reader', scopes: ['read'], instanceIds: readInstanceIds };
        return h === `Bearer ${TOKEN}` ? { actor: 'admin', scopes: ['read', 'operate', 'admin'], instanceIds: null } : null;
      },
      hasScope(s, scope) {
        return s.scopes.includes(scope);
      },
    },
    logger: { error() {} },
  });
  await new Promise((resolve) => app.server.listen(0, '127.0.0.1', resolve));
  ctx = { dir, db, app, processManager, locks, coreReceipts, readInstanceIds, base: `http://127.0.0.1:${app.server.address().port}` };
});

after(async () => {
  await Promise.allSettled([...ctx.processManager.children.keys()].map(id =>
    ctx.processManager.stop(id, { graceful: true, timeoutMs: 2000 })));
  await new Promise((resolve) => {
    ctx.app.server.close(resolve);
    ctx.app.server.closeAllConnections();
  });
  ctx.db.close();
  fs.rmSync(ctx.dir, { recursive: true, force: true });
});

async function json(res) {
  return { status: res.status, body: await res.json() };
}

async function createInstance(body) {
  return json(await fetch(`${ctx.base}/api/v1/instances`, { method: 'POST', headers: AUTH, body: JSON.stringify(body) }));
}

function buildFixtureJar(targetFile, saveOnStop = false) {
  const javaHome = path.dirname(path.dirname(J21));
  const javac = path.join(javaHome, 'bin', 'javac');
  const jar = path.join(javaHome, 'bin', 'jar');
  const srcDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mc001-fixture-'));
  fs.writeFileSync(
    path.join(srcDir, 'Main.java'),
    `public class Main {
       public static void main(String[] a) throws Exception {
         System.out.println("TMPDIR=" + System.getProperty("java.io.tmpdir"));
         System.out.println("READY");
         System.out.flush();
         java.io.BufferedReader br = new java.io.BufferedReader(new java.io.InputStreamReader(System.in));
         String line;
         while ((line = br.readLine()) != null) {
           if (line.equals("stop")) {
             ${saveOnStop ? 'System.out.println("[Server thread/INFO]: ThreadedAnvilChunkStorage: All dimensions are saved");' : ''}
             System.out.println("BYE"); System.out.flush(); return;
           }
           System.out.println("ECHO " + line);
           System.out.flush();
         }
       }
     }`,
  );
  // Compile for Java 17 so the same fixture runs on both JDK17 and JDK21 bindings.
  const compiled = spawnSync(javac, ['--release', '17', '-d', srcDir, path.join(srcDir, 'Main.java')], { encoding: 'utf8' });
  assert.equal(compiled.status, 0, `javac failed: ${compiled.stderr}`);
  const jarred = spawnSync(jar, ['cfe', targetFile, 'Main', '-C', srcDir, 'Main.class'], { encoding: 'utf8' });
  assert.equal(jarred.status, 0, `jar failed: ${jarred.stderr}`);
  fs.rmSync(srcDir, { recursive: true, force: true });
}

function sha256File(file) {
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

/** User-managed eula.txt + verified core meta + effective loopback properties. */
function stageVerifiedCore(root, port, saveOnStop = false) {
  fs.mkdirSync(path.join(root, 'server'), { recursive: true });
  const jar = path.join(root, 'server', 'server.jar');
  buildFixtureJar(jar, saveOnStop);
  const sha = sha256File(jar);
  fs.writeFileSync(path.join(root, '.mc-core.json'), JSON.stringify({
    artifactSha256: sha,
    source: 'mojang',
    artifactSource: 'mojang',
    artifactGameVersion: '1.25.0',
    artifact: { sha256: sha },
    installedAt: new Date().toISOString(),
    launchPlan: { jarRelative: 'server/server.jar', core: 'mojang', requiresEula: true },
  }, null, 2));
  fs.writeFileSync(path.join(root, 'server.properties'),
    `server-ip=127.0.0.1\nserver-port=${port}\nlevel-name=world\nworld-container=.\n`);
  fs.writeFileSync(path.join(root, 'eula.txt'), 'eula=true\n');
  const instanceId = path.basename(root);
  ctx.coreReceipts.recordFixture({
    instanceId,
    source: 'mojang',
    instanceCore: 'vanilla',
    gameVersion: '1.25.0',
    artifactSha256: sha,
    artifactSize: fs.statSync(jar).size,
    artifactSourceUrl: 'https://piston-data.mojang.com/v1/objects/8dd1a28015f51b1803213892b50b7b4fc76e594d/server.jar',
  });
  return { jar, sha, instanceId };
}

function grantUserConsent(instanceId, root) {
  const armed = armConsent(ctx.db, instanceId, { by: 'test-user' });
  return recordConsent(ctx.db, instanceId, {
    nonce: armed.nonce,
    confirmation: CONSENT_PHRASE,
    by: 'test-user',
    eulaPath: path.join(root, 'eula.txt'),
  });
}

function startPayload(id, extra = {}) {
  const receipt = ctx.coreReceipts.getActive(id);
  return { action: 'start', trustJar: true, coreReceiptId: receipt?.id, ...extra };
}

async function waitFor(fn, { timeoutMs = 8000, intervalMs = 100 } = {}) {
  const deadline = Date.now() + timeoutMs;
  let last;
  while (Date.now() < deadline) {
    last = await fn();
    if (last) return last;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  return last;
}

async function getInstance(id) {
  return (await json(await fetch(`${ctx.base}/api/v1/instances/${id}`, { headers: AUTH }))).body.instance;
}

async function logs(id) {
  return (await json(await fetch(`${ctx.base}/api/v1/instances/${id}/logs?cursor=0`, { headers: AUTH }))).body;
}

test('log limit returns the tail, or the next page when a cursor is supplied', async () => {
  const created = await createInstance({ name: '日志分页', mcVersion: '1.20.4', core: 'vanilla', port: 32509 });
  const id = created.body.instance.id;
  const buffer = ctx.processManager.logBuffer(id);
  for (const text of ['first', 'second', 'third', 'fourth']) buffer.append('stdout', text);
  const read = async query => json(await fetch(`${ctx.base}/api/v1/instances/${id}/logs?${query}`, { headers: AUTH }));
  assert.deepEqual((await read('limit=2')).body.items.map(item => item.seq), [3, 4]);
  assert.deepEqual((await read('cursor=1&limit=2')).body.items.map(item => item.seq), [2, 3]);
  assert.deepEqual((await read('cursor=1')).body.items.map(item => item.seq), [2, 3, 4]);
  assert.equal((await read('limit=201')).status, 400);
});

test('log byte window reports the exact HTTP and SSE gap after a stale cursor', { timeout: 8000 }, async (t) => {
  const created = await createInstance({ name: '日志字节窗口', mcVersion: '1.20.4', core: 'vanilla' });
  assert.equal(created.status, 201);
  const id = created.body.instance.id;
  const endpoint = ctx.base + '/api/v1/instances/' + id + '/logs';
  const batch = Buffer.from(('🧱'.repeat(2049) + '\n').repeat(128));
  for (let i = 0; i < 9; i++) ctx.processManager.onChunk(id, 'stdout', batch);
  const page = (await json(await fetch(endpoint + '?cursor=11&limit=2', { headers: AUTH }))).body;
  assert.equal(page.bytes, 8 * 1024 * 1024);
  assert.equal(page.maxBytes, page.bytes);
  assert.equal(page.dropped, 128);
  assert.equal(page.truncated, 1152);
  assert.equal(page.firstSeq, 129);
  assert.equal(page.lastSeq, 1152);
  assert.deepEqual(page.items.map(item => item.seq), [129, 130]);
  const tail = (await json(await fetch(endpoint + '?limit=2', { headers: AUTH }))).body;
  assert.deepEqual(tail.items.map(item => item.seq), [1151, 1152]);

  const request = http.get(endpoint + '/stream?fromSeq=0', { headers: { ...AUTH, 'last-event-id': '11' } });
  t.after(() => request.destroy());
  const [response] = await once(request, 'response');
  assert.equal(response.statusCode, 200);
  response.setEncoding('utf8');
  let start = '';
  for await (const chunk of response) {
    start += chunk;
    if (start.includes('event: log.line\n')) break;
  }
  assert.match(start, /event: stream\.dropped\ndata: {"dropped":117}\n\nid: 129\nevent: log\.line\n/);
});

test('instance log SSE bounds blocked writes and replays the retained tail using instance cursors', { timeout: 8000 }, async (t) => {
  const created = await createInstance({ name: '日志背压', mcVersion: '1.20.4', core: 'vanilla' });
  assert.equal(created.status, 201);
  const id = created.body.instance.id;
  const endpoint = `/api/v1/instances/${id}/logs/stream?fromSeq=0`;
  let outgoing;
  const capture = (req, res) => { if (req.url === endpoint) outgoing = res; };
  ctx.app.server.prependListener('request', capture);
  t.after(() => ctx.app.server.off('request', capture));

  async function connect(headers = AUTH) {
    const request = http.get(ctx.base + endpoint, { headers });
    t.after(() => request.destroy());
    const [response] = await once(request, 'response');
    assert.equal(response.statusCode, 200);
    response.setEncoding('utf8');
    return { request, response };
  }

  async function readThrough(response, marker) {
    let raw = '';
    const found = new Promise((resolve) => {
      const read = (chunk) => {
        raw += chunk;
        if (raw.includes(marker)) {
          response.off('data', read);
          resolve(raw);
        }
      };
      response.on('data', read);
    });
    response.resume();
    return found;
  }

  const slow = await connect();
  slow.response.pause();
  const count = 6000;
  const line = 'synthetic console '.repeat(30);
  for (let i = 1; i <= count; i += 1) ctx.processManager.appendLog(id, 'stdout', line + i);
  assert.equal(outgoing.writableNeedDrain, true);
  assert.ok(outgoing.writableLength < 128 * 1024, `queued ${outgoing.writableLength} bytes`);

  const marker = `id: ${count}\nevent: log.line\n`;
  const raw = await readThrough(slow.response, marker);
  const sent = [...raw.matchAll(/^id: (\d+)$/gm)].map(match => Number(match[1]));
  assert.equal(sent[0], 1);
  assert.ok(sent.every((seq, index) => index === 0 || seq > sent[index - 1]));
  assert.equal(Number(raw.match(/event: stream\.dropped\ndata: {"dropped":(\d+)}/)?.[1]), count - sent.length);
  assert.deepEqual(sent.slice(-2000), Array.from({ length: 2000 }, (_, index) => count - 1999 + index));
  slow.request.destroy();

  const resumed = await connect({ ...AUTH, 'last-event-id': String(count - 1) });
  const replay = await readThrough(resumed.response, marker);
  assert.deepEqual([...replay.matchAll(/^id: (\d+)$/gm)].map(match => Number(match[1])), [count]);
  resumed.request.destroy();
});

test('start is gated: binding, EULA consent, JAR trust', async () => {
  const created = await createInstance({ name: '进程门禁', mcVersion: '1.25.0', core: 'vanilla', port: 32001 });
  const id = created.body.instance.id;
  const noBinding = await json(
    await fetch(`${ctx.base}/api/v1/instances/${id}/actions`, {
      method: 'POST',
      headers: AUTH,
      body: JSON.stringify(startPayload(id)),
    }),
  );
  assert.equal(noBinding.status, 409);
  assert.equal(noBinding.body.error.code, 'JAVA_BINDING_REQUIRED');
});

test('real Java fixture: start/ready/console/logs/graceful stop with identity', async () => {
  const created = await createInstance({ name: '进程服', mcVersion: '1.25.0', core: 'vanilla', port: 32002 });
  const id = created.body.instance.id;
  const root = created.body.instance.isolation.rootDir;
  stageVerifiedCore(root, 32002);

  const imported = await json(
    await fetch(`${ctx.base}/api/v1/runtimes/import`, {
      method: 'POST',
      headers: AUTH,
      body: JSON.stringify({ absPath: J17, consentToProbeJava: true }),
    }),
  );
  assert.equal(imported.status, 201);
  assert.equal(imported.body.runtime.major, 17);
  const runtime = imported.body.runtime;
  const bound = await json(
    await fetch(`${ctx.base}/api/v1/instances/${id}/java-binding`, {
      method: 'PUT',
      headers: AUTH,
      body: JSON.stringify({ runtimeId: runtime.id, confirm: true }),
    }),
  );
  assert.equal(bound.status, 200);

  const noEula = await json(
    await fetch(`${ctx.base}/api/v1/instances/${id}/actions`, {
      method: 'POST',
      headers: AUTH,
      body: JSON.stringify(startPayload(id)),
    }),
  );
  assert.equal(noEula.status, 409);
  assert.equal(noEula.body.error.code, 'EULA_REQUIRED');

  grantUserConsent(id, root);
  const noTrust = await json(
    await fetch(`${ctx.base}/api/v1/instances/${id}/actions`, {
      method: 'POST',
      headers: AUTH,
      body: JSON.stringify(startPayload(id, { trustJar: false })),
    }),
  );
  assert.equal(noTrust.status, 409);
  assert.equal(noTrust.body.error.code, 'JAR_TRUST_REQUIRED');

  const started = await json(
    await fetch(`${ctx.base}/api/v1/instances/${id}/actions`, {
      method: 'POST',
      headers: AUTH,
      body: JSON.stringify(startPayload(id)),
    }),
  );
  assert.equal(started.status, 200);
  assert.equal(started.body.result.state, 'running');
  const pid = started.body.result.pid;
  assert.ok(pid > 0);
  assert.match(started.body.result.jarSha256, /^sha256:[0-9a-f]{64}$/);

  const running = await waitFor(async () => {
    const inst = await getInstance(id);
    return inst.state === 'running' && inst.isolation.pid === pid ? inst : null;
  });
  assert.ok(running, 'instance should be running with pid in view');
  assert.equal(running.javaBindingRunning.fixedForProcess, true);
  assert.equal(running.javaBindingRunning.absPath, runtime.realPath);

  const ready = await waitFor(async () => {
    const l = await logs(id);
    return l.items.some((x) => x.line === 'READY') ? l : null;
  });
  assert.ok(ready, 'READY line expected');
  assert.ok(ready.items.every((x) => typeof x.seq === 'number'));

  const metrics = await json(await fetch(`${ctx.base}/api/v1/instances/${id}/metrics`, { headers: AUTH }));
  assert.equal(metrics.status, 200);
  assert.equal(metrics.body.metrics.process.pid, pid);
  assert.ok(metrics.body.metrics.process.rssBytes > 0);
  assert.ok(metrics.body.metrics.disk.totalBytes > 0);
  assert.equal(metrics.body.metrics.players.online, null);
  assert.equal(metrics.body.metrics.players.reason, 'owned-status-listener-unavailable');
  assert.equal(metrics.body.metrics.tps, null);

  const consoleRes = await json(
    await fetch(`${ctx.base}/api/v1/instances/${id}/console`, { method: 'POST', headers: AUTH, body: JSON.stringify({ command: 'hello' }) }),
  );
  assert.equal(consoleRes.status, 200);
  const echoed = await waitFor(async () => {
    const l = await logs(id);
    return l.items.some((x) => x.line === 'ECHO hello') ? l : null;
  });
  assert.ok(echoed, 'console echo expected');

  const row = ctx.db.prepare('SELECT pid, proc_start_text, bound_java_path, bound_runtime_id, bound_vendor, bound_version, bound_arch, bound_at_ms FROM instance_process WHERE instance_id = ?').get(id);
  assert.equal(row.pid, pid);
  assert.ok(row.proc_start_text);
  assert.equal(row.bound_java_path, runtime.realPath);
  assert.equal(row.bound_runtime_id, runtime.id);
  assert.equal(row.bound_vendor, runtime.vendor);
  assert.equal(row.bound_version, runtime.version);
  assert.equal(row.bound_arch, runtime.arch);
  assert.ok(Number.isInteger(row.bound_at_ms));

  const stopped = await json(
    await fetch(`${ctx.base}/api/v1/instances/${id}/actions`, {
      method: 'POST',
      headers: AUTH,
      body: JSON.stringify({ action: 'stop', timeoutMs: 10000 }),
    }),
  );
  assert.equal(stopped.status, 200);
  const after = await waitFor(async () => {
    const inst = await getInstance(id);
    return inst.state === 'stopped' ? inst : null;
  });
  assert.ok(after, 'stopped after graceful stop');
  assert.equal(ctx.db.prepare('SELECT count(*) c FROM instance_process WHERE instance_id = ?').get(id).c, 0);
  assert.equal(ctx.db.prepare('SELECT count(*) c FROM instance_lock WHERE instance_id = ?').get(id).c, 0);

  const notRunning = await json(
    await fetch(`${ctx.base}/api/v1/instances/${id}/console`, { method: 'POST', headers: AUTH, body: JSON.stringify({ command: 'x' }) }),
  );
  assert.equal(notRunning.status, 409);
  assert.equal(notRunning.body.error.code, 'INSTANCE_NOT_RUNNING');
});

// The two JVMs here run the tiny stdin fixture. Keep heap planning stable
// when builds or other acceptance suites are running on the same host.
// The memory pressure test below has its own sample and checks admission.
function provisionFixturePair(t) {
  const pm = ctx.processManager;
  const previous = pm.memory.sampleHost;
  const existing = new Set(pm.children.keys());
  pm.memory.sampleHost = () => ({ totalMiB: 4096, availableMiB: 3968 });
  t.after(async () => {
    pm.memory.sampleHost = previous;
    // A failed assertion must not leave a reservation in the shared context.
    const ids = [...pm.children.keys()].filter(id => !existing.has(id));
    await Promise.all(ids.map(id => pm.stop(id, { graceful: true, timeoutMs: 2000 })));
  });
}

test('restart checks trust before stopping; a saved restart of A preserves B and its process', async (t) => {
  provisionFixturePair(t);
  const a = await createInstance({ name: '隔离A', mcVersion: '1.25.0', core: 'vanilla', port: 32011 });
  const b = await createInstance({ name: '隔离B', mcVersion: '1.25.0', core: 'vanilla', port: 32012 });
  assert.equal(a.status, 201);
  assert.equal(b.status, 201);
  const idA = a.body.instance.id;
  const idB = b.body.instance.id;
  const rootA = a.body.instance.isolation.rootDir;
  const rootB = b.body.instance.isolation.rootDir;
  stageVerifiedCore(rootA, 32011, true);
  stageVerifiedCore(rootB, 32012);

  const imports = await Promise.all(
    [J17, J21].map((absPath) =>
      fetch(`${ctx.base}/api/v1/runtimes/import`, {
        method: 'POST',
        headers: AUTH,
        body: JSON.stringify({ absPath, consentToProbeJava: true }),
      }).then((r) => r.json()),
    ),
  );
  const [runtime17, runtime21] = imports.map((r) => r.runtime);
  assert.equal(runtime17.major, 17);
  assert.equal(runtime21.major, 21);
  for (const [id, runtime] of [[idA, runtime17], [idB, runtime21]]) {
    const bound = await json(
      await fetch(`${ctx.base}/api/v1/instances/${id}/java-binding`, {
        method: 'PUT',
        headers: AUTH,
        body: JSON.stringify({ runtimeId: runtime.id, confirm: true }),
      }),
    );
    assert.equal(bound.status, 200);
  }
  const rows = ctx.db
    .prepare('SELECT instance_id, resolved_version, resolved_arch FROM instance_java_binding WHERE instance_id IN (?,?) AND retired_at_ms IS NULL ORDER BY instance_id')
    .all(idA, idB);
  assert.equal(rows.length, 2);
  assert.notEqual(rows[0].resolved_version, rows[1].resolved_version);
  assert.equal(rows.every((r) => r.resolved_arch === 'arm64'), true);

  grantUserConsent(idA, rootA);
  grantUserConsent(idB, rootB);

  const startA = await json(
    await fetch(`${ctx.base}/api/v1/instances/${idA}/actions`, {
      method: 'POST',
      headers: AUTH,
      body: JSON.stringify(startPayload(idA)),
    }),
  );
  const startB = await json(
    await fetch(`${ctx.base}/api/v1/instances/${idB}/actions`, {
      method: 'POST',
      headers: AUTH,
      body: JSON.stringify(startPayload(idB)),
    }),
  );
  assert.equal(startA.status, 200);
  assert.equal(startB.status, 200, startB.body.error?.code);
  assert.notEqual(startA.body.result.pid, startB.body.result.pid);

  // Isolated mutable roots: a file written for A never appears under B.
  fs.writeFileSync(path.join(rootA, 'isolation-marker.txt'), 'A-only');
  assert.equal(fs.existsSync(path.join(rootB, 'isolation-marker.txt')), false);

  const consoleA = await json(
    await fetch(`${ctx.base}/api/v1/instances/${idA}/console`, { method: 'POST', headers: AUTH, body: JSON.stringify({ command: 'onlyA' }) }),
  );
  assert.equal(consoleA.status, 200);
  const echoA = await waitFor(async () => {
    const l = await logs(idA);
    return l.items.some((x) => x.line === 'ECHO onlyA') ? l : null;
  });
  assert.ok(echoA);
  const logsB = await logs(idB);
  assert.equal(logsB.items.some((x) => x.line === 'ECHO onlyA'), false);

  const restart = body => fetch(`${ctx.base}/api/v1/instances/${idA}/actions`, {
    method: 'POST', headers: AUTH, body: JSON.stringify(startPayload(idA, { action: 'restart', ...body })),
  }).then(json);
  const stale = await restart({ coreReceiptId: 'stale' });
  assert.equal(stale.status, 409);
  assert.equal(stale.body.error.details.code, 'CORE_RECEIPT_PAIR_INCONSISTENT');
  assert.equal((await getInstance(idA)).isolation.pid, startA.body.result.pid);

  const backupState = await getInstance(idB);
  const restarted = await restart();
  assert.equal(restarted.status, 200, JSON.stringify(restarted.body));
  assert.equal(restarted.body.result.previousPid, startA.body.result.pid);
  assert.notEqual(restarted.body.result.pid, startA.body.result.pid);
  assert.equal(restarted.body.result.save, 'confirmed');
  assert.equal((await getInstance(idB)).isolation.pid, backupState.isolation.pid);
  assert.equal(fs.existsSync(path.join(rootB, 'isolation-marker.txt')), false);

  const stopA = await json(
    await fetch(`${ctx.base}/api/v1/instances/${idA}/actions`, {
      method: 'POST',
      headers: AUTH,
      body: JSON.stringify({ action: 'stop', timeoutMs: 10000 }),
    }),
  );
  assert.equal(stopA.status, 200);
  const aStopped = await waitFor(async () => {
    const inst = await getInstance(idA);
    return inst.state === 'stopped' ? inst : null;
  });
  assert.ok(aStopped);
  assert.equal((await restart()).body.error.code, 'INSTANCE_NOT_RUNNING');
  const lockedDelete = await ctx.locks.withLock(idA, { purpose: 'start' }, () =>
    fetch(`${ctx.base}/api/v1/instances/${idA}?confirm=${encodeURIComponent(a.body.instance.name)}`, {
      method: 'DELETE', headers: AUTH,
    }).then(json));
  assert.equal(lockedDelete.status, 409);
  assert.ok(fs.existsSync(rootA));
  const bStill = await getInstance(idB);
  assert.equal(bStill.state, 'running');
  assert.equal(ctx.db.prepare('SELECT count(*) c FROM instance_process WHERE instance_id = ?').get(idB).c, 1);

  await fetch(`${ctx.base}/api/v1/instances/${idB}/actions`, {
    method: 'POST',
    headers: AUTH,
    body: JSON.stringify({ action: 'stop', timeoutMs: 10000 }),
  });
  const bStopped = await waitFor(async () => {
    const inst = await getInstance(idB);
    return inst.state === 'stopped' ? inst : null;
  });
  assert.ok(bStopped);
});


test('start requires out-of-band consent + stable eula.txt, not an API boolean', async () => {
  const created = await createInstance({ name: 'EULA契约', mcVersion: '1.25.0', core: 'vanilla', port: 32021 });
  const id = created.body.instance.id;
  const root = created.body.instance.isolation.rootDir;
  const staged = stageVerifiedCore(root, 32021);
  const imported = await json(await fetch(`${ctx.base}/api/v1/runtimes/import`, { method: 'POST', headers: AUTH, body: JSON.stringify({ absPath: J17, consentToProbeJava: true }) }));
  await fetch(`${ctx.base}/api/v1/instances/${id}/java-binding`, { method: 'PUT', headers: AUTH, body: JSON.stringify({ runtimeId: imported.body.runtime.id, confirm: true }) });

  // API boolean alone never grants legal proof.
  let started = await json(await fetch(`${ctx.base}/api/v1/instances/${id}/actions`, {
    method: 'POST', headers: AUTH,
    body: JSON.stringify(startPayload(id, { eulaAccepted: true })),
  }));
  assert.equal(started.status, 409);
  assert.equal(started.body.error.code, 'EULA_REQUIRED');

  // No HTTP route can mint consent.
  const noRoute = await fetch(`${ctx.base}/api/v1/instances/${id}/eula-consent`, { method: 'POST', headers: AUTH, body: '{}' });
  assert.ok([404, 405].includes(noRoute.status));

  grantUserConsent(id, root);
  fs.writeFileSync(path.join(root, 'eula.txt'), 'eula=false\n');
  started = await json(await fetch(`${ctx.base}/api/v1/instances/${id}/actions`, {
    method: 'POST', headers: AUTH, body: JSON.stringify(startPayload(id, { eulaAccepted: true })),
  }));
  assert.equal(started.status, 409, 'changed eula.txt invalidates consent');

  fs.writeFileSync(path.join(root, 'eula.txt'), 'eula=true\n');
  assert.ok(staged.sha);
});

test('verified core/effective loopback/world negatives block spawn', async () => {
  const created = await createInstance({ name: '启动负例', mcVersion: '1.25.0', core: 'vanilla', port: 32022 });
  const id = created.body.instance.id;
  const root = created.body.instance.isolation.rootDir;
  stageVerifiedCore(root, 32022);
  const imported = await json(await fetch(`${ctx.base}/api/v1/runtimes/import`, { method: 'POST', headers: AUTH, body: JSON.stringify({ absPath: J17, consentToProbeJava: true }) }));
  await fetch(`${ctx.base}/api/v1/instances/${id}/java-binding`, { method: 'PUT', headers: AUTH, body: JSON.stringify({ runtimeId: imported.body.runtime.id, confirm: true }) });
  grantUserConsent(id, root);

  const tryStart = async () => json(await fetch(`${ctx.base}/api/v1/instances/${id}/actions`, {
    method: 'POST', headers: AUTH, body: JSON.stringify(startPayload(id)),
  }));

  fs.writeFileSync(path.join(root, 'server.properties'), 'server-ip=0.0.0.0\nserver-port=32022\nlevel-name=world\n');
  let res = await tryStart();
  assert.equal(res.status, 409);
  assert.match(JSON.stringify(res.body), /EFFECTIVE_SERVER_IP/);

  fs.writeFileSync(path.join(root, 'server.properties'), 'server-ip=127.0.0.1\nserver-port=32099\nlevel-name=world\n');
  res = await tryStart();
  assert.equal(res.status, 409);
  assert.match(JSON.stringify(res.body), /EFFECTIVE_SERVER_PORT/);

  fs.writeFileSync(path.join(root, 'server.properties'), 'server-ip=127.0.0.1\nserver-port=32022\nlevel-name=..\\/outside\n');
  res = await tryStart();
  assert.equal(res.status, 400);
  assert.equal(res.body.error.code, 'PATH_ESCAPE');

  fs.writeFileSync(path.join(root, 'server.properties'), 'server-ip=127.0.0.1\nserver-port=32022\nlevel-name=world\n');
  fs.appendFileSync(path.join(root, 'server', 'server.jar'), 'tampered');
  res = await tryStart();
  assert.equal(res.status, 409);
  assert.match(JSON.stringify(res.body), /CORE_RECEIPT_PAIR_INCONSISTENT/);
  assert.equal(ctx.db.prepare('SELECT count(*) c FROM instance_process WHERE instance_id = ?').get(id).c, 0, 'no spawn on failures');
});


test('out-of-band consent: nonce one-shot, wrong phrase/expired fail; per-instance scoped', async () => {
  const a = await createInstance({ name: 'ConsentA', mcVersion: '1.25.0', core: 'vanilla', port: 32031 });
  const b = await createInstance({ name: 'ConsentB', mcVersion: '1.25.0', core: 'vanilla', port: 32032 });
  const rootA = a.body.instance.isolation.rootDir;
  const rootB = b.body.instance.isolation.rootDir;
  stageVerifiedCore(rootA, 32031);
  stageVerifiedCore(rootB, 32032);
  const armed = armConsent(ctx.db, a.body.instance.id, { by: 'user' });

  assert.throws(() => recordConsent(ctx.db, a.body.instance.id, {
    nonce: armed.nonce, confirmation: 'I do not consent', by: 'user', eulaPath: path.join(rootA, 'eula.txt'),
  }), (e) => e.code === 'EULA_REQUIRED');

  const ok = recordConsent(ctx.db, a.body.instance.id, {
    nonce: armed.nonce, confirmation: CONSENT_PHRASE, by: 'user', eulaPath: path.join(rootA, 'eula.txt'),
  });
  assert.ok(ok.consentId);

  // Replay of the same nonce is rejected.
  assert.throws(() => recordConsent(ctx.db, a.body.instance.id, {
    nonce: armed.nonce, confirmation: CONSENT_PHRASE, by: 'user', eulaPath: path.join(rootA, 'eula.txt'),
  }), (e) => e.code === 'EULA_REQUIRED');

  // B has no consent even though A does.
  const armedB = armConsent(ctx.db, b.body.instance.id, { by: 'user' });
  assert.throws(() => recordConsent(ctx.db, b.body.instance.id, {
    nonce: armedB.nonce, confirmation: CONSENT_PHRASE, by: 'user', eulaPath: path.join(rootA, 'eula.txt'),
  }), (e) => e.code === 'EULA_REQUIRED');
});


test('EULA Java-properties semantics: lowercase key, no duplicate/escaped/continued overrides', async () => {
  const created = await createInstance({ name: 'EULA语义', mcVersion: '1.25.0', core: 'vanilla', port: 32041 });
  const id = created.body.instance.id;
  const root = created.body.instance.isolation.rootDir;
  stageVerifiedCore(root, 32041);
  const eulaPath = path.join(root, 'eula.txt');
  const armed = armConsent(ctx.db, id, { by: 'user' });
  const tryRecord = () => recordConsent(ctx.db, id, { nonce: armed.nonce, confirmation: CONSENT_PHRASE, by: 'user', eulaPath });

  fs.writeFileSync(eulaPath, 'EULA=true\n');
  assert.throws(tryRecord, (e) => e.code === 'EULA_REQUIRED', 'uppercase key is not eula');

  fs.writeFileSync(eulaPath, 'eula=true\neula=false\n');
  assert.throws(tryRecord, (e) => e.code === 'EULA_REQUIRED', 'duplicate/override rejected');

  fs.writeFileSync(eulaPath, '\\u0065ula=true\n');
  assert.throws(tryRecord, (e) => e.code === 'EULA_REQUIRED', 'escaped key rejected');

  fs.writeFileSync(eulaPath, 'eula=tr\\\nue\n');
  assert.throws(tryRecord, (e) => e.code === 'EULA_REQUIRED', 'continuation rejected');

  fs.writeFileSync(eulaPath, 'eula=TRUE\n');
  assert.ok(tryRecord().consentId, 'Java Boolean.parseBoolean accepts TRUE');
});

test('aux listeners and Paper bukkit.yml bind/world overrides are rejected', async () => {
  const created = await createInstance({ name: '辅助监听', mcVersion: '1.25.0', core: 'vanilla', port: 32042 });
  const id = created.body.instance.id;
  const root = created.body.instance.isolation.rootDir;
  stageVerifiedCore(root, 32042);
  const imported = await json(await fetch(`${ctx.base}/api/v1/runtimes/import`, { method: 'POST', headers: AUTH, body: JSON.stringify({ absPath: J17, consentToProbeJava: true }) }));
  await fetch(`${ctx.base}/api/v1/instances/${id}/java-binding`, { method: 'PUT', headers: AUTH, body: JSON.stringify({ runtimeId: imported.body.runtime.id, confirm: true }) });
  grantUserConsent(id, root);
  const tryStart = async () => json(await fetch(`${ctx.base}/api/v1/instances/${id}/actions`, {
    method: 'POST', headers: AUTH, body: JSON.stringify(startPayload(id)),
  }));

  fs.writeFileSync(path.join(root, 'server.properties'), 'server-ip=127.0.0.1\nserver-port=32042\nenable-rcon=true\nlevel-name=world\n');
  let res = await tryStart();
  assert.equal(res.status, 409);
  assert.match(JSON.stringify(res.body), /RCON_ENABLED/);

  fs.writeFileSync(path.join(root, 'server.properties'), 'server-ip=127.0.0.1\nserver-port=32042\nenable-query=true\nlevel-name=world\n');
  res = await tryStart();
  assert.equal(res.status, 409);
  assert.match(JSON.stringify(res.body), /QUERY_ENABLED/);

  fs.writeFileSync(path.join(root, 'server.properties'), 'server-ip=127.0.0.1\nserver-port=32042\nlevel-name=world\n');
  fs.writeFileSync(path.join(root, 'bukkit.yml'), 'settings:\n  world-container: ../outside\n');
  res = await tryStart();
  assert.equal(res.status, 409);
  assert.match(JSON.stringify(res.body), /AUX_(CONFIG|WORLD_CONTAINER)_UNVERIFIED/);
});

test('concurrent consent record: nonce CAS allows exactly one winner', async () => {
  const created = await createInstance({ name: '并发同意', mcVersion: '1.25.0', core: 'vanilla', port: 32043 });
  const id = created.body.instance.id;
  const root = created.body.instance.isolation.rootDir;
  stageVerifiedCore(root, 32043);
  const armed = armConsent(ctx.db, id, { by: 'user' });
  const barrier = new Int32Array(new SharedArrayBuffer(4));
  const workerCode = `
    const { parentPort, workerData } = require('node:worker_threads');
    (async () => {
      const { openDatabase } = await import(workerData.dbUrl);
      const { recordConsent } = await import(workerData.consentUrl);
      const db = openDatabase(workerData.dbFile, workerData.migrations);
      Atomics.wait(workerData.barrier, 0, 0);
      try {
        recordConsent(db, workerData.instanceId, { nonce: workerData.nonce, confirmation: workerData.phrase, by: 'race', eulaPath: workerData.eulaPath });
        parentPort.postMessage({ ok: true });
      } catch (e) { parentPort.postMessage({ ok: false, code: e.code }); }
      finally { db.close(); }
    })();`;
  const data = {
    dbUrl: new URL('../db/database.js', import.meta.url).href,
    consentUrl: new URL('../runtime/eula-consent.js', import.meta.url).href,
    dbFile: path.join(ctx.dir, 'data', 'mc001.sqlite'),
    migrations: new URL('../db/migrations/', import.meta.url).pathname,
    instanceId: id,
    nonce: armed.nonce,
    phrase: CONSENT_PHRASE,
    eulaPath: path.join(root, 'eula.txt'),
    barrier,
  };
  const workers = [new Worker(workerCode, { eval: true, workerData: data }), new Worker(workerCode, { eval: true, workerData: data })];
  const results = await Promise.all(workers.map((w) => new Promise((resolve, reject) => {
    w.on('message', resolve);
    w.on('error', reject);
    w.on('online', () => { if (workers.every((x) => x.threadId)) Atomics.store(barrier, 0, 1), Atomics.notify(barrier, 0); });
  })));
  await Promise.all(workers.map((w) => w.terminate()));
  assert.equal(results.filter((r) => r.ok).length, 1, JSON.stringify(results));
  assert.equal(results.filter((r) => !r.ok).length, 1);
  assert.equal(ctx.db.prepare('SELECT count(*) c FROM instance_eula_consent WHERE instance_id = ?').get(id).c, 1);
});


test('EULA gate order: consent denial wins before core/properties errors (frontend deny UX)', async () => {
  const created = await createInstance({ name: '门禁顺序', mcVersion: '1.25.0', core: 'vanilla', port: 32044 });
  const id = created.body.instance.id;
  const root = created.body.instance.isolation.rootDir;
  stageVerifiedCore(root, 32044);
  const imported = await json(await fetch(`${ctx.base}/api/v1/runtimes/import`, { method: 'POST', headers: AUTH, body: JSON.stringify({ absPath: J17, consentToProbeJava: true }) }));
  await fetch(`${ctx.base}/api/v1/instances/${id}/java-binding`, { method: 'PUT', headers: AUTH, body: JSON.stringify({ runtimeId: imported.body.runtime.id, confirm: true }) });
  fs.rmSync(path.join(root, 'server.properties'));
  fs.appendFileSync(path.join(root, 'server', 'server.jar'), 'tampered');
  const res = await json(await fetch(`${ctx.base}/api/v1/instances/${id}/actions`, {
    method: 'POST', headers: AUTH, body: JSON.stringify(startPayload(id, { eulaAccepted: true })),
  }));
  assert.equal(res.status, 409);
  assert.equal(res.body.error.code, 'EULA_REQUIRED');
  assert.ok(res.body.error.message.length > 0, 'stable deny UX message');
});


test('real installer .mc-core fixture: provider token mojang/folia maps to instance core', () => {
  const fixturePath = new URL('./fixtures/mc-core-folia-26.3.json', import.meta.url);
  const real = JSON.parse(fs.readFileSync(fixturePath, 'utf8'));
  assert.equal(instanceCoreForSource('mojang'), 'vanilla');
  assert.equal(instanceCoreForSource('folia'), 'folia');
  assert.deepEqual(validateCoreMetadata(real, { core: 'folia', mcVersion: '26.3' }), { source: 'folia', core: 'folia' });
  assert.throws(() => validateCoreMetadata(real, { core: 'vanilla', mcVersion: '26.3' }), (e) => {
    return e.code === 'JAR_NOT_FOUND' && String(JSON.stringify(e.details)).includes('LAUNCH_PLAN_CORE_MISMATCH');
  });
});


test('server-port canonical ASCII integer only (reject hex/scientific/decimal/absent/spaces)', async () => {
  const created = await createInstance({ name: '端口规范', mcVersion: '1.25.0', core: 'vanilla', port: 32051 });
  const id = created.body.instance.id;
  const root = created.body.instance.isolation.rootDir;
  stageVerifiedCore(root, 32051);
  const imported = await json(await fetch(`${ctx.base}/api/v1/runtimes/import`, { method: 'POST', headers: AUTH, body: JSON.stringify({ absPath: J17, consentToProbeJava: true }) }));
  await fetch(`${ctx.base}/api/v1/instances/${id}/java-binding`, { method: 'PUT', headers: AUTH, body: JSON.stringify({ runtimeId: imported.body.runtime.id, confirm: true }) });
  grantUserConsent(id, root);
  const tryStart = async () => json(await fetch(`${ctx.base}/api/v1/instances/${id}/actions`, {
    method: 'POST', headers: AUTH, body: JSON.stringify(startPayload(id)),
  }));
  const stripPort = (form) => {
    fs.writeFileSync(path.join(root, 'server.properties'), `server-ip=127.0.0.1\nserver-port=${form}\nlevel-name=world\n`);
  };
  for (const form of ['0x7D33', '5e4', '32051.0', ' 32051', '32051 ', '+32051', '']) {
    stripPort(form);
    const res = await tryStart();
    assert.equal(res.status, 409, `form ${JSON.stringify(form)} must be rejected`);
    assert.match(JSON.stringify(res.body), /EFFECTIVE_SERVER_PORT/);
  }
  fs.writeFileSync(path.join(root, 'server.properties'), 'server-ip=127.0.0.1\nlevel-name=world\n');
  const absent = await tryStart();
  assert.equal(absent.status, 409);
  assert.match(JSON.stringify(absent.body), /EFFECTIVE_SERVER_PORT/);
});

test('Paper default bukkit.yml is allowed; unsafe world-container fails closed clearly', async () => {
  const created = await createInstance({ name: 'Paper配置', mcVersion: '1.25.0', core: 'vanilla', port: 32052 });
  const id = created.body.instance.id;
  const root = created.body.instance.isolation.rootDir;
  stageVerifiedCore(root, 32052);
  const imported = await json(await fetch(`${ctx.base}/api/v1/runtimes/import`, { method: 'POST', headers: AUTH, body: JSON.stringify({ absPath: J17, consentToProbeJava: true }) }));
  await fetch(`${ctx.base}/api/v1/instances/${id}/java-binding`, { method: 'PUT', headers: AUTH, body: JSON.stringify({ runtimeId: imported.body.runtime.id, confirm: true }) });
  grantUserConsent(id, root);
  const defaultBukkit = fs.readFileSync(new URL('./fixtures/paper-bukkit-default.yml', import.meta.url), 'utf8');
  fs.writeFileSync(path.join(root, 'bukkit.yml'), defaultBukkit);
  const tryStart = async () => json(await fetch(`${ctx.base}/api/v1/instances/${id}/actions`, {
    method: 'POST', headers: AUTH, body: JSON.stringify(startPayload(id)),
  }));
  let res = await tryStart();
  assert.equal(res.status, 200, JSON.stringify(res.body));
  let stopped = await json(await fetch(`${ctx.base}/api/v1/instances/${id}/actions`, {
    method: 'POST', headers: AUTH, body: JSON.stringify({ action: 'stop', timeoutMs: 10000 }),
  }));
  assert.equal(stopped.status, 200);
  await waitFor(async () => (await getInstance(id)).state === 'stopped');

  // Clean repeat: same generated default config must start/stop again.
  res = await tryStart();
  assert.equal(res.status, 200, 'clean repeat start');
  stopped = await json(await fetch(`${ctx.base}/api/v1/instances/${id}/actions`, {
    method: 'POST', headers: AUTH, body: JSON.stringify({ action: 'stop', timeoutMs: 10000 }),
  }));
  assert.equal(stopped.status, 200);
  await waitFor(async () => (await getInstance(id)).state === 'stopped');

  fs.writeFileSync(path.join(root, 'bukkit.yml'), 'settings:\n  world-container: ../outside\n');
  res = await tryStart();
  assert.equal(res.status, 409);
  assert.match(JSON.stringify(res.body), /AUX_WORLD_CONTAINER_UNVERIFIED/);
});


test('start is blocked by a live storage-write operation lock; releases then starts', async () => {
  const created = await createInstance({ name: '锁互斥', mcVersion: '1.25.0', core: 'vanilla', port: 32061 });
  const id = created.body.instance.id;
  const root = created.body.instance.isolation.rootDir;
  stageVerifiedCore(root, 32061);
  const imported = await json(await fetch(`${ctx.base}/api/v1/runtimes/import`, { method: 'POST', headers: AUTH, body: JSON.stringify({ absPath: J17, consentToProbeJava: true }) }));
  await fetch(`${ctx.base}/api/v1/instances/${id}/java-binding`, { method: 'PUT', headers: AUTH, body: JSON.stringify({ runtimeId: imported.body.runtime.id, confirm: true }) });
  grantUserConsent(id, root);
  const held = await ctx.locks.acquire(id, { purpose: 'storage-write', operationId: 'backup-long-copy' });
  let res = await json(await fetch(`${ctx.base}/api/v1/instances/${id}/actions`, {
    method: 'POST', headers: AUTH, body: JSON.stringify(startPayload(id)),
  }));
  assert.equal(res.status, 409);
  assert.equal(res.body.error.code, 'INSTANCE_BUSY');
  assert.equal(res.body.error.details.holderPurpose, 'storage-write');
  assert.equal(ctx.db.prepare('SELECT count(*) c FROM instance_process WHERE instance_id = ?').get(id).c, 0);
  await held.release();
  res = await json(await fetch(`${ctx.base}/api/v1/instances/${id}/actions`, {
    method: 'POST', headers: AUTH, body: JSON.stringify(startPayload(id)),
  }));
  assert.equal(res.status, 200);
  await json(await fetch(`${ctx.base}/api/v1/instances/${id}/actions`, {
    method: 'POST', headers: AUTH, body: JSON.stringify({ action: 'stop', timeoutMs: 10000 }),
  }));
});


test('start requires DB receipt: file-only .mc-core.json is insufficient; pair mismatch fail-closed', async () => {
  const created = await createInstance({ name: '凭证门禁', mcVersion: '1.25.0', core: 'vanilla', port: 32071 });
  const id = created.body.instance.id;
  const root = created.body.instance.isolation.rootDir;
  const staged = stageVerifiedCore(root, 32071);
  const imported = await json(await fetch(`${ctx.base}/api/v1/runtimes/import`, { method: 'POST', headers: AUTH, body: JSON.stringify({ absPath: J17, consentToProbeJava: true }) }));
  await fetch(`${ctx.base}/api/v1/instances/${id}/java-binding`, { method: 'PUT', headers: AUTH, body: JSON.stringify({ runtimeId: imported.body.runtime.id, confirm: true }) });
  grantUserConsent(id, root);
  const tryStart = async () => json(await fetch(`${ctx.base}/api/v1/instances/${id}/actions`, {
    method: 'POST', headers: AUTH, body: JSON.stringify(startPayload(id)),
  }));

  ctx.db.prepare("UPDATE instance_core_receipt SET status = 'superseded' WHERE instance_id = ?").run(id);
  let res = await tryStart();
  assert.equal(res.status, 409);
  assert.match(JSON.stringify(res.body), /CORE_RECEIPT_REQUIRED/);
  assert.equal(ctx.db.prepare('SELECT count(*) c FROM instance_process WHERE instance_id = ?').get(id).c, 0);

  // Re-insert a valid receipt, then make the on-disk jar differ -> pair mismatch.
  ctx.coreReceipts.recordFixture({
    instanceId: id, source: 'mojang', instanceCore: 'vanilla', gameVersion: '1.25.0',
    artifactSha256: staged.sha, artifactSize: fs.statSync(staged.jar).size + 1,
    artifactSourceUrl: 'https://piston-data.mojang.com/v1/objects/8dd1a28015f51b1803213892b50b7b4fc76e594d/server.jar',
  });
  res = await tryStart();
  assert.equal(res.status, 409);
  assert.match(JSON.stringify(res.body), /CORE_RECEIPT_PAIR_INCONSISTENT/);
});


test('protected property escaped aliases/duplicates fail closed (no spawn)', async () => {
  const created = await createInstance({ name: '属性别名', mcVersion: '1.25.0', core: 'vanilla', port: 32081 });
  const id = created.body.instance.id;
  const root = created.body.instance.isolation.rootDir;
  stageVerifiedCore(root, 32081);
  const imported = await json(await fetch(`${ctx.base}/api/v1/runtimes/import`, { method: 'POST', headers: AUTH, body: JSON.stringify({ absPath: J17, consentToProbeJava: true }) }));
  await fetch(`${ctx.base}/api/v1/instances/${id}/java-binding`, { method: 'PUT', headers: AUTH, body: JSON.stringify({ runtimeId: imported.body.runtime.id, confirm: true }) });
  grantUserConsent(id, root);
  const tryStart = async () => json(await fetch(`${ctx.base}/api/v1/instances/${id}/actions`, {
    method: 'POST', headers: AUTH, body: JSON.stringify(startPayload(id)),
  }));
  fs.writeFileSync(path.join(root, 'server.properties'),
    'server-ip=127.0.0.1\nserver-port=32081\nserver\\-port=32099\nlevel-name=world\n');
  let res = await tryStart();
  assert.equal(res.status, 409);
  assert.match(JSON.stringify(res.body), /EFFECTIVE_SERVER_PORT_(ALIAS|DUPLICATE)/);
  assert.equal(ctx.db.prepare('SELECT count(*) c FROM instance_process WHERE instance_id = ?').get(id).c, 0);

  fs.writeFileSync(path.join(root, 'server.properties'),
    'server-ip=127.0.0.1\nserver-port=32081\nlevel\\-name=..\\/outside\nlevel-name=world\n');
  res = await tryStart();
  assert.equal(res.status, 409);
  assert.match(JSON.stringify(res.body), /(LEVEL_NAME_(ALIAS|DUPLICATE)|EFFECTIVE_SERVER_PORT)/);
});


test('prepared/switched migration blocks start fail-closed (stale trial)', async () => {
  const created = await createInstance({ name: '迁移阻塞', mcVersion: '1.25.0', core: 'vanilla', port: 32091 });
  const id = created.body.instance.id;
  const root = created.body.instance.isolation.rootDir;
  stageVerifiedCore(root, 32091);
  const imported = await json(await fetch(`${ctx.base}/api/v1/runtimes/import`, { method: 'POST', headers: AUTH, body: JSON.stringify({ absPath: J17, consentToProbeJava: true }) }));
  await fetch(`${ctx.base}/api/v1/instances/${id}/java-binding`, { method: 'PUT', headers: AUTH, body: JSON.stringify({ runtimeId: imported.body.runtime.id, confirm: true }) });
  grantUserConsent(id, root);
  const now = Date.now();
  ctx.db.prepare(`INSERT INTO instance_migration
    (id, instance_id, from_mc_version, from_core, from_core_version, to_mc_version, to_core, to_core_version,
     state, candidate_dir, backup_dir, compatibility_json, created_at_ms, updated_at_ms)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
    '01a00000-0000-7000-8000-00000000a001', id, '1.25.0', 'vanilla', '1.25.0', '1.25.1', 'vanilla', '1.25.1',
    'prepared', root, null, null, now, now,
  );
  ctx.db.prepare(`INSERT INTO instance_migration_txn
    (migration_id, phase, target_core, target_version, created_at_ms, updated_at_ms)
    VALUES (?,?,?,?,?,?)`).run('01a00000-0000-7000-8000-00000000a001', 'candidate_ready', 'vanilla', '1.25.1', now, now);
  const res = await json(await fetch(`${ctx.base}/api/v1/instances/${id}/actions`, {
    method: 'POST', headers: AUTH, body: JSON.stringify(startPayload(id)),
  }));
  assert.equal(res.status, 409);
  assert.match(JSON.stringify(res.body), /MIGRATION_IN_PROGRESS/);
  assert.equal(ctx.db.prepare('SELECT count(*) c FROM instance_process WHERE instance_id = ?').get(id).c, 0);
});


test('start requires explicit coreReceiptId bound to current active receipt', async () => {
  const created = await createInstance({ name: '回执绑定', mcVersion: '1.25.0', core: 'vanilla', port: 32092 });
  const id = created.body.instance.id;
  const root = created.body.instance.isolation.rootDir;
  stageVerifiedCore(root, 32092);
  const imported = await json(await fetch(`${ctx.base}/api/v1/runtimes/import`, { method: 'POST', headers: AUTH, body: JSON.stringify({ absPath: J17, consentToProbeJava: true }) }));
  await fetch(`${ctx.base}/api/v1/instances/${id}/java-binding`, { method: 'PUT', headers: AUTH, body: JSON.stringify({ runtimeId: imported.body.runtime.id, confirm: true }) });
  grantUserConsent(id, root);
  let res = await json(await fetch(`${ctx.base}/api/v1/instances/${id}/actions`, {
    method: 'POST', headers: AUTH, body: JSON.stringify({ action: 'start', trustJar: true }),
  }));
  assert.equal(res.status, 409);
  assert.match(JSON.stringify(res.body), /CORE_RECEIPT_REQUIRED/);
  res = await json(await fetch(`${ctx.base}/api/v1/instances/${id}/actions`, {
    method: 'POST', headers: AUTH, body: JSON.stringify({ action: 'start', trustJar: true, coreReceiptId: '01a00000-0000-7000-8000-000000000000' }),
  }));
  assert.equal(res.status, 409);
  assert.match(JSON.stringify(res.body), /CORE_RECEIPT_PAIR_INCONSISTENT/);
});


test('migration integrity journal: unproven switch phases are recovery_required; legacy switched blocked; instances isolated', async () => {
  const now = Date.now();
  const ids = [];
  for (let i = 0; i < 2; i++) {
    const created = await createInstance({ name: `完整性${i}`, mcVersion: '1.25.0', core: 'vanilla', port: 32100 + i });
    const id = created.body.instance.id;
    const root = created.body.instance.isolation.rootDir;
    stageVerifiedCore(root, 32100 + i);
    const imported = await json(await fetch(`${ctx.base}/api/v1/runtimes/import`, { method: 'POST', headers: AUTH, body: JSON.stringify({ absPath: J17, consentToProbeJava: true }) }));
    await fetch(`${ctx.base}/api/v1/instances/${id}/java-binding`, { method: 'PUT', headers: AUTH, body: JSON.stringify({ runtimeId: imported.body.runtime.id, confirm: true }) });
    grantUserConsent(id, root);
    ids.push(id);
  }
  const start = async (id) => json(await fetch(`${ctx.base}/api/v1/instances/${id}/actions`, {
    method: 'POST', headers: AUTH, body: JSON.stringify(startPayload(id)),
  }));
  const mkMigration = (id, mid, state) => {
    ctx.db.prepare(`INSERT INTO instance_migration
      (id, instance_id, from_mc_version, from_core, from_core_version, to_mc_version, to_core, to_core_version,
       state, candidate_dir, backup_dir, compatibility_json, created_at_ms, updated_at_ms)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(mid, id, '1.25.0', 'vanilla', '1.25.0', '1.25.1', 'vanilla', '1.25.1', state, `/tmp/${mid}`, null, null, now + ids.indexOf(id), now + ids.indexOf(id));
  };
  const mkTxn = (mid, phase) => ctx.db.prepare(`INSERT INTO instance_migration_txn
    (migration_id, phase, target_core, target_version, created_at_ms, updated_at_ms)
    VALUES (?,?,?,?,?,?)`).run(mid, phase, 'vanilla', '1.25.1', now, now);

  // A: backup_ready without proven DB/FS pairing -> recovery_required, no spawn.
  const a = ids[0];
  mkMigration(a, '01a00000-0000-7000-8000-00000000b001', 'prepared');
  mkTxn('01a00000-0000-7000-8000-00000000b001', 'backup_ready');
  let res = await start(a);
  assert.equal(res.status, 409);
  assert.equal(res.body.error.details.code, 'MIGRATION_RECOVERY_REQUIRED');
  assert.equal(ctx.db.prepare('SELECT count(*) c FROM instance_process WHERE instance_id = ?').get(a).c, 0);

  // B: same DB migration state, no journal -> legacy switched/prepared blocked, but A's txn doesn't affect B.
  const b = ids[1];
  mkMigration(b, '01a00000-0000-7000-8000-00000000b002', 'switched');
  res = await start(b);
  assert.equal(res.status, 409);
  assert.equal(res.body.error.details.code, 'MIGRATION_RECOVERY_REQUIRED');

  // B has no journal; A's backup_ready must not leak to B.
  const integrity = ctx.db.prepare('SELECT count(*) c FROM instance_migration_txn WHERE migration_id=?').get('01a00000-0000-7000-8000-00000000b001').c;
  assert.equal(integrity, 1);
});


test('migration classifier: every switched blocked, committed pair diagnostic-only, rolled_back anomalies and ambiguity fail closed', async () => {
  const now = Date.now();
  const created = await createInstance({ name: '分类器', mcVersion: '1.25.0', core: 'vanilla', port: 32110 });
  const id = created.body.instance.id;
  const receipt = ctx.coreReceipts.recordFixture({
    instanceId: id, source: 'mojang', instanceCore: 'vanilla', gameVersion: '1.25.0',
    artifactSha256: 'a'.repeat(64), artifactSize: 100,
    artifactSourceUrl: 'https://piston-data.mojang.com/v1/objects/8dd1a28015f51b1803213892b50b7b4fc76e594d/server.jar',
  });
  const mid = '01a00000-0000-7000-8000-00000000c001';
  ctx.db.prepare(`INSERT INTO instance_migration
    (id, instance_id, from_mc_version, from_core, from_core_version, to_mc_version, to_core, to_core_version,
     state, candidate_dir, backup_dir, compatibility_json, created_at_ms, updated_at_ms)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(mid, id, '1.25.0', 'vanilla', '1.25.0', '1.25.1', 'vanilla', '1.25.1', 'switched', '/tmp/x', null, null, now, now);
  ctx.db.prepare(`INSERT INTO instance_migration_txn
    (migration_id, phase, provider, target_core, target_version, artifact_sha256, artifact_size,
     new_receipt_id, created_at_ms, updated_at_ms) VALUES (?,?,?,?,?,?,?,?,?,?)`).run(
    mid, 'receipt_committed', 'mojang', 'vanilla', '1.25.1', 'a'.repeat(64), 100, receipt.receiptId, now, now,
  );
  // Even a plausible committed pair must remain blocked until a producer exists.
  let integrity = classifyMigrationIntegrity(ctx.db, id);
  assert.equal(integrity.startAllowed, false);
  assert.equal(integrity.reasonCode, 'MIGRATION_RECOVERY_REQUIRED');
  assert.match(integrity.reason, /untrusted_no_producer|journal|mismatch/);

  // rolled_back with an active journal is not safe.
  const id2 = (await createInstance({ name: '异常回滚', mcVersion: '1.25.0', core: 'vanilla', port: 32111 })).body.instance.id;
  const mid2 = '01a00000-0000-7000-8000-00000000c002';
  ctx.db.prepare(`INSERT INTO instance_migration
    (id, instance_id, from_mc_version, from_core, from_core_version, to_mc_version, to_core, to_core_version,
     state, candidate_dir, backup_dir, compatibility_json, created_at_ms, updated_at_ms)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(mid2, id2, '1.25.0', 'vanilla', '1.25.0', '1.25.1', 'vanilla', '1.25.1', 'rolled_back', '/tmp/x', null, null, now, now);
  ctx.db.prepare(`INSERT INTO instance_migration_txn (migration_id, phase, created_at_ms, updated_at_ms) VALUES (?,?,?,?)`)
    .run(mid2, 'backup_ready', now, now);
  integrity = classifyMigrationIntegrity(ctx.db, id2);
  assert.equal(integrity.startAllowed, false);
  assert.equal(integrity.reason, 'rolled_back_with_active_journal');

  // older pending entry next to latest rolled_back is ambiguous/unsafe.
  const id3 = (await createInstance({ name: '多条目', mcVersion: '1.25.0', core: 'vanilla', port: 32112 })).body.instance.id;
  const mk = (mid, state, at) => ctx.db.prepare(`INSERT INTO instance_migration
    (id, instance_id, from_mc_version, from_core, from_core_version, to_mc_version, to_core, to_core_version,
     state, candidate_dir, backup_dir, compatibility_json, created_at_ms, updated_at_ms)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(mid, id3, '1.25.0', 'vanilla', '1.25.0', '1.25.1', 'vanilla', '1.25.1', state, '/tmp/x', null, null, at, at);
  mk('01a00000-0000-7000-8000-00000000c003', 'prepared', now);
  mk('01a00000-0000-7000-8000-00000000c004', 'rolled_back', now + 1);
  integrity = classifyMigrationIntegrity(ctx.db, id3);
  assert.equal(integrity.startAllowed, false);
  assert.equal(integrity.reason, 'older_pending_migration_entries');
});


test('start blocks incomplete component journal after EULA with safe code and no spawn', async () => {
  const created = await createInstance({ name: '组件journal', mcVersion: '1.25.0', core: 'vanilla', port: 32120 });
  const id = created.body.instance.id;
  const root = created.body.instance.isolation.rootDir;
  stageVerifiedCore(root, 32120);
  const imported = await json(await fetch(`${ctx.base}/api/v1/runtimes/import`, { method: 'POST', headers: AUTH, body: JSON.stringify({ absPath: J17, consentToProbeJava: true }) }));
  await fetch(`${ctx.base}/api/v1/instances/${id}/java-binding`, { method: 'PUT', headers: AUTH, body: JSON.stringify({ runtimeId: imported.body.runtime.id, confirm: true }) });
  grantUserConsent(id, root);
  const txnId = '22222222-2222-4222-8222-222222222222';
  await writeJournal({ dataDir: ctx.dir, journal: { schemaVersion: 1, txnId, instanceId: id, componentId: 'test:plugin', kind: 'plugin', operationId: 'op-start-gate', phase: 'intent' } });
  try {
    const res = await json(await fetch(`${ctx.base}/api/v1/instances/${id}/actions`, { method: 'POST', headers: AUTH, body: JSON.stringify(startPayload(id)) }));
    assert.equal(res.status, 409);
    assert.equal(res.body.error.details.code, 'COMPONENT_JOURNAL_INCOMPLETE');
    assert.equal(ctx.db.prepare('SELECT count(*) c FROM instance_process WHERE instance_id=?').get(id).c, 0);
  } finally {
    fs.rmSync(path.join(ctx.dir, 'components-journal', id), { recursive: true, force: true });
  }
});

// Allocate a unique high loopback port via ephemeral bind and release it before
// instance create/start. The app's own port-availability gate protects the race.
async function allocateHighLoopbackPort() {
  for (;;) {
    const server = net.createServer();
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', resolve);
    });
    const port = server.address().port;
    await new Promise((resolve) => server.close(resolve));
    if (port >= 30000 && port <= 65535) return port;
  }
}

async function allocateTwoHighLoopbackPorts() {
  for (;;) {
    const [a, b] = await Promise.all([allocateHighLoopbackPort(), allocateHighLoopbackPort()]);
    if (a !== b) return { a, b };
  }
}

// R10 real-runtime measurement (tests-only): two isolated fixture JVMs, A bound
// 17 then changed to 21 through the real API while running; running A must stay
// pinned, B PID/files unchanged, and a separate stop/start must pick 21.
test('R10 A/B isolated JDK17/21 fixture: live binding pin then stop/start picks new 21', async (t) => {
  provisionFixturePair(t);
  const rootFiles = (root) => ['server/server.jar', '.mc-core.json', 'server.properties', 'eula.txt'].map((rel) => {
    const file = path.join(root, rel);
    return { rel, sha256: sha256File(file), size: fs.statSync(file).size };
  });
  const { a: aPort, b: bPort } = await allocateTwoHighLoopbackPorts();
  let aId = null;
  let bId = null;
  let pidA17 = null;
  let pidA21 = null;
  let pidB = null;
  const createdIds = [];
  const stopBestEffort = async (id) => {
    if (!id) return;
    try {
      await fetch(`${ctx.base}/api/v1/instances/${id}/actions`, {
        method: 'POST', headers: AUTH, body: JSON.stringify({ action: 'stop', timeoutMs: 10000 }),
      });
    } catch { /* best effort in finally */ }
  };
  const waitStopped = (id) => waitFor(async () => {
    const inst = await getInstance(id);
    return inst.state === 'stopped' && inst.isolation.pid === null ? inst : null;
  }, { timeoutMs: 15000 });
  const waitProcessRowGone = (id) => waitFor(() => (ctx.db.prepare('SELECT count(*) c FROM instance_process WHERE instance_id=?').get(id).c === 0 ? true : null), { timeoutMs: 15000 });
  const waitPidGone = (pid) => waitFor(() => {
    try { process.kill(pid, 0); return null; } catch (e) { return e.code === 'ESRCH' ? true : null; }
  }, { timeoutMs: 15000 });

  try {
    const a = await createInstance({ name: 'r10-a-jdk17', mcVersion: '1.25.0', core: 'vanilla', port: aPort });
    const b = await createInstance({ name: 'r10-b-jdk21', mcVersion: '1.25.0', core: 'vanilla', port: bPort });
    aId = a.body.instance.id;
    bId = b.body.instance.id;
    createdIds.push(aId, bId);
    const aRoot = a.body.instance.isolation.rootDir;
    const bRoot = b.body.instance.isolation.rootDir;
    const aStage = stageVerifiedCore(aRoot, aPort);
    const bStage = stageVerifiedCore(bRoot, bPort);
    for (const [id, root] of [[aId, aRoot], [bId, bRoot]]) grantUserConsent(id, root);

    const importJava = async (absPath) => (await json(await fetch(`${ctx.base}/api/v1/runtimes/import`, {
      method: 'POST', headers: AUTH, body: JSON.stringify({ absPath, consentToProbeJava: true }),
    }))).body.runtime;
    const r17 = await importJava(J17);
    const r21 = await importJava(J21);
    const bind = async (id, runtimeId) => json(await fetch(`${ctx.base}/api/v1/instances/${id}/java-binding`, {
      method: 'PUT', headers: AUTH, body: JSON.stringify({ runtimeId, confirm: true }),
    }));
    assert.equal((await bind(aId, r17.id)).status, 200);
    assert.equal((await bind(bId, r21.id)).status, 200);

    const start = async (id) => json(await fetch(`${ctx.base}/api/v1/instances/${id}/actions`, {
      method: 'POST', headers: AUTH, body: JSON.stringify(startPayload(id)),
    }));
    const stop = async (id) => json(await fetch(`${ctx.base}/api/v1/instances/${id}/actions`, {
      method: 'POST', headers: AUTH, body: JSON.stringify({ action: 'stop', timeoutMs: 10000 }),
    }));
    const waitRunning = (id, pid = null) => waitFor(async () => {
      const inst = await getInstance(id);
      return inst.state === 'running' && (pid === null || inst.isolation.pid === pid) ? inst : null;
    }, { timeoutMs: 15000 });
    const waitReady = (id) => waitFor(async () => {
      const l = await logs(id);
      return l.items.some((x) => x.line === 'READY') ? l : null;
    }, { timeoutMs: 15000 });

    const startedA = await start(aId);
    assert.equal(startedA.status, 200);
    pidA17 = startedA.body.result.pid;
    const startedB = await start(bId);
    assert.equal(startedB.status, 200);
    pidB = startedB.body.result.pid;
    assert.ok(pidA17 > 0 && pidB > 0 && pidA17 !== pidB);
    await waitRunning(aId, pidA17);
    await waitRunning(bId, pidB);
    await waitReady(aId);
    await waitReady(bId);
    const bFilesBefore = rootFiles(bRoot);

    const changed = await json(await fetch(`${ctx.base}/api/v1/instances/${aId}/java-binding`, {
      method: 'PUT', headers: AUTH, body: JSON.stringify({ runtimeId: r21.id, confirm: true }),
    }));
    assert.equal(changed.status, 200);
    assert.equal(changed.body.preview.affects, 'next-launch-only');

    const aRunning = await getInstance(aId);
    assert.equal(aRunning.javaBinding.absPath, r21.realPath, 'next binding is 21');
    assert.equal(aRunning.javaBindingRunning.absPath, r17.realPath, 'running A remains pinned to 17');
    assert.equal(aRunning.javaBindingRunning.fixedForProcess, true);
    assert.match(execFileSync('ps', ['-p', String(pidA17), '-o', 'command='], { encoding: 'utf8' }), /temurin-17/);

    const bAfter = await getInstance(bId);
    assert.equal(bAfter.isolation.pid, pidB, 'B PID unchanged');
    assert.equal(bAfter.javaBindingRunning.absPath, r21.realPath, 'B remains on 21');
    assert.deepEqual(rootFiles(bRoot), bFilesBefore, 'B immutable fixture files unchanged');

    assert.equal((await stop(aId)).status, 200);
    await waitStopped(aId);
    const restarted = await start(aId);
    assert.equal(restarted.status, 200);
    pidA21 = restarted.body.result.pid;
    assert.ok(pidA21 > 0);
    await waitRunning(aId, pidA21);
    await waitReady(aId);
    const aAfter = await getInstance(aId);
    assert.equal(aAfter.javaBindingRunning.absPath, r21.realPath, 'separate start picks new 21');
    assert.match(execFileSync('ps', ['-p', String(pidA21), '-o', 'command='], { encoding: 'utf8' }), /temurin-21/);
    assert.equal((await getInstance(bId)).isolation.pid, pidB, 'B still untouched after A restart');
    assert.deepEqual(rootFiles(bRoot), bFilesBefore, 'B files still unchanged after A restart');

    assert.equal((await stop(aId)).status, 200);
    assert.equal((await stop(bId)).status, 200);
    // Final safety: both stopped, DB process rows gone, owned PIDs gone.
    for (const id of [aId, bId]) {
      await waitStopped(id);
      await waitProcessRowGone(id);
    }
    for (const pid of [pidA17, pidA21, pidB]) await waitPidGone(pid);

    // Sanitized evidence: labels/versions/bin hashes, no absolute Java paths.
    const bin = (label, vendor, runtime, file) => ({
      label, vendor, fullVersion: runtime.version, binSha256: sha256File(file),
    });
    console.log('ROUND20-EVIDENCE ' + JSON.stringify({
      a: {
        id: aId, port: aPort,
        firstJava: bin('JDK17', 'Eclipse Adoptium', r17, J17),
        firstPid: pidA17, restartedPid: pidA21,
        nextJava: bin('JDK21', 'Eclipse Adoptium', r21, J21),
      },
      b: { id: bId, port: bPort, java: bin('JDK21', 'Eclipse Adoptium', r21, J21), pid: pidB, files: bFilesBefore },
      fixtureJarSha256: aStage.sha,
      fixtureJarSize: fs.statSync(aStage.jar).size,
      fixtureB: bStage.sha,
      fixture: 'compiled Java READY process; no Minecraft',
      final: { bothStopped: true, processRowsAbsent: true, ownedPidsGone: true },
    }));
  } finally {
    for (const id of createdIds) await stopBestEffort(id);
    for (const id of createdIds) {
      try { await waitStopped(id); } catch { /* shared ctx after() will clean DB */ }
      try { await waitProcessRowGone(id); } catch { /* best effort */ }
    }
    for (const pid of [pidA17, pidA21, pidB]) if (pid) { try { await waitPidGone(pid); } catch { /* best effort */ } }
  }
});


test('fixed internal java.io.tmpdir uses canonical instance tmp; symlink tmp fails closed and releases lock', async () => {
  const created = await createInstance({ name: '进程TMPDIR', mcVersion: '1.25.0', core: 'vanilla', port: 32005 });
  const id = created.body.instance.id;
  const root = created.body.instance.isolation.rootDir;
  stageVerifiedCore(root, 32005);
  const imported = await json(await fetch(`${ctx.base}/api/v1/runtimes/import`, {
    method: 'POST', headers: AUTH, body: JSON.stringify({ absPath: J17, consentToProbeJava: true }),
  }));
  assert.ok([200, 201].includes(imported.status));
  const bound = await json(await fetch(`${ctx.base}/api/v1/instances/${id}/java-binding`, {
    method: 'PUT', headers: AUTH, body: JSON.stringify({ runtimeId: imported.body.runtime.id, confirm: true }),
  }));
  assert.equal(bound.status, 200);
  grantUserConsent(id, root);
  const expectedTmp = fs.realpathSync(path.join(root, 'tmp'));
  assert.equal(fs.lstatSync(path.join(root, 'tmp')).isDirectory(), true);
  const started = await json(await fetch(`${ctx.base}/api/v1/instances/${id}/actions`, {
    method: 'POST', headers: AUTH, body: JSON.stringify(startPayload(id)),
  }));
  assert.equal(started.status, 200, JSON.stringify(started.body));
  const ready = await waitFor(async () => {
    const l = await logs(id);
    return l.items.some((x) => x.line === `TMPDIR=${expectedTmp}`) ? l : null;
  });
  assert.ok(ready, 'actual Java System.getProperty(java.io.tmpdir) must equal canonical instance tmp');
  const argsRow = ctx.db.prepare('SELECT pid, bound_java_path FROM instance_process WHERE instance_id = ?').get(id);
  assert.ok(argsRow.pid > 0);
  await json(await fetch(`${ctx.base}/api/v1/instances/${id}/actions`, {
    method: 'POST', headers: AUTH, body: JSON.stringify({ action: 'stop', timeoutMs: 10000 }),
  }));
  await waitFor(async () => (await getInstance(id)).state === 'stopped' ? true : null);

  // Blocked symlink tmp: fail before spawn, release process lock, no process row.
  const created2 = await createInstance({ name: '进程TMPDIR危险', mcVersion: '1.25.0', core: 'vanilla', port: 32006 });
  const id2 = created2.body.instance.id;
  const root2 = created2.body.instance.isolation.rootDir;
  stageVerifiedCore(root2, 32006);
  const imported2 = await json(await fetch(`${ctx.base}/api/v1/runtimes/import`, {
    method: 'POST', headers: AUTH, body: JSON.stringify({ absPath: J17, consentToProbeJava: true }),
  }));
  assert.ok([200, 201].includes(imported2.status));
  await json(await fetch(`${ctx.base}/api/v1/instances/${id2}/java-binding`, {
    method: 'PUT', headers: AUTH, body: JSON.stringify({ runtimeId: imported2.body.runtime.id, confirm: true }),
  }));
  grantUserConsent(id2, root2);
  const externalTmp = path.join(ctx.dir, 'external-tmp');
  fs.mkdirSync(externalTmp);
  fs.rmdirSync(path.join(root2, 'tmp'));
  fs.symlinkSync(externalTmp, path.join(root2, 'tmp'));
  const blocked = await json(await fetch(`${ctx.base}/api/v1/instances/${id2}/actions`, {
    method: 'POST', headers: AUTH, body: JSON.stringify(startPayload(id2)),
  }));
  assert.equal(blocked.status, 409);
  assert.equal(blocked.body.error.details.code, 'INSTANCE_TMPDIR_UNSAFE');
  assert.equal(ctx.db.prepare('SELECT count(*) c FROM instance_process WHERE instance_id = ?').get(id2).c, 0);
  assert.equal(ctx.db.prepare('SELECT count(*) c FROM instance_lock WHERE instance_id = ?').get(id2).c, 0, 'process lock released on failure');
  // Repair canonical tmp and prove the same lock can start.
  fs.rmSync(path.join(root2, 'tmp'));
  fs.mkdirSync(path.join(root2, 'tmp'));
  const started2 = await json(await fetch(`${ctx.base}/api/v1/instances/${id2}/actions`, {
    method: 'POST', headers: AUTH, body: JSON.stringify(startPayload(id2)),
  }));
  assert.equal(started2.status, 200, JSON.stringify(started2.body));
  const ready2 = await waitFor(async () => {
    const l = await logs(id2);
    return l.items.some((x) => x.line === `TMPDIR=${fs.realpathSync(path.join(root2, 'tmp'))}`) ? l : null;
  });
  assert.ok(ready2, 'repaired tmp prop');
  await json(await fetch(`${ctx.base}/api/v1/instances/${id2}/actions`, {
    method: 'POST', headers: AUTH, body: JSON.stringify({ action: 'stop', timeoutMs: 10000 }),
  }));
  console.log('ROUND50-TMPDIR ' + JSON.stringify({ actualSystemProperty: true, canonicalTmp: true, symlinkBlocked: true, lockReleased: true }));
});

test('fixed JVM ErrorFile/HeapDumpPath are instance-scoped; unsafe logs fails closed and releases lock', async () => {
  const created = await createInstance({ name: '进程崩溃路径', mcVersion: '1.25.0', core: 'vanilla', port: 32007 });
  const id = created.body.instance.id; const root = created.body.instance.isolation.rootDir;
  stageVerifiedCore(root, 32007);
  const imported = await json(await fetch(`${ctx.base}/api/v1/runtimes/import`, {
    method: 'POST', headers: AUTH, body: JSON.stringify({ absPath: J17, consentToProbeJava: true }),
  }));
  assert.ok([200, 201].includes(imported.status));
  await json(await fetch(`${ctx.base}/api/v1/instances/${id}/java-binding`, {
    method: 'PUT', headers: AUTH, body: JSON.stringify({ runtimeId: imported.body.runtime.id, confirm: true }),
  }));
  grantUserConsent(id, root);
  const started = await json(await fetch(`${ctx.base}/api/v1/instances/${id}/actions`, {
    method: 'POST', headers: AUTH, body: JSON.stringify(startPayload(id)),
  }));
  assert.equal(started.status, 200, JSON.stringify(started.body));
  const pid = started.body.result.pid;
  const args = execFileSync('ps', ['-p', String(pid), '-o', 'args='], { encoding: 'utf8' }).trim();
  assert.match(args, new RegExp(`-XX:ErrorFile=${fs.realpathSync(path.join(root, 'logs'))}/hs_err_pid%p\\.log`));
  assert.match(args, new RegExp(`-XX:HeapDumpPath=${fs.realpathSync(path.join(root, 'tmp'))}/java_pid%p\\.hprof`));
  assert.equal(fs.existsSync(path.join(root, 'logs', 'hs_err_pid%p.log')), false, 'no crash file created');
  assert.equal(fs.existsSync(path.join(root, 'tmp', 'java_pid%p.hprof')), false, 'no heap dump created');
  await json(await fetch(`${ctx.base}/api/v1/instances/${id}/actions`, {
    method: 'POST', headers: AUTH, body: JSON.stringify({ action: 'stop', timeoutMs: 10000 }),
  }));
  await waitFor(async () => (await getInstance(id)).state === 'stopped' ? true : null);

  const created2 = await createInstance({ name: '进程崩溃路径危险', mcVersion: '1.25.0', core: 'vanilla', port: 32008 });
  const id2 = created2.body.instance.id; const root2 = created2.body.instance.isolation.rootDir;
  stageVerifiedCore(root2, 32008);
  const imported2 = await json(await fetch(`${ctx.base}/api/v1/runtimes/import`, {
    method: 'POST', headers: AUTH, body: JSON.stringify({ absPath: J17, consentToProbeJava: true }),
  }));
  assert.ok([200, 201].includes(imported2.status));
  await json(await fetch(`${ctx.base}/api/v1/instances/${id2}/java-binding`, {
    method: 'PUT', headers: AUTH, body: JSON.stringify({ runtimeId: imported2.body.runtime.id, confirm: true }),
  }));
  grantUserConsent(id2, root2);
  const externalLogs = path.join(ctx.dir, 'external-logs');
  fs.mkdirSync(externalLogs); fs.rmdirSync(path.join(root2, 'logs')); fs.symlinkSync(externalLogs, path.join(root2, 'logs'));
  const blocked = await json(await fetch(`${ctx.base}/api/v1/instances/${id2}/actions`, {
    method: 'POST', headers: AUTH, body: JSON.stringify(startPayload(id2)),
  }));
  assert.equal(blocked.status, 409);
  assert.equal(blocked.body.error.details.code, 'INSTANCE_LOGDIR_UNSAFE');
  assert.equal(ctx.db.prepare('SELECT count(*) c FROM instance_process WHERE instance_id = ?').get(id2).c, 0);
  assert.equal(ctx.db.prepare('SELECT count(*) c FROM instance_lock WHERE instance_id = ?').get(id2).c, 0, 'process lock released');
  fs.rmSync(path.join(root2, 'logs')); fs.mkdirSync(path.join(root2, 'logs'));
  console.log('ROUND58-CRASH-PATHS ' + JSON.stringify({ errorFile: true, heapDumpPath: true, instanceScoped: true, unsafeLogsBlocked: true, lockReleased: true, gameStarted: false }));
});


test('R73 actual ProcessManager start gate: pending managed generation journal blocks A; B without journal starts', async () => {
  const A = await createInstance({ name: 'r73-gate-A', mcVersion: '1.25.0', core: 'vanilla', port: 32009 });
  const B = await createInstance({ name: 'r73-gate-B', mcVersion: '1.25.0', core: 'vanilla', port: 32010 });
  const rootA = A.body.instance.isolation.rootDir; const rootB = B.body.instance.isolation.rootDir;
  const idA = A.body.instance.id; const idB = B.body.instance.id;
  const rA = stageVerifiedCore(rootA, 32009); const rB = stageVerifiedCore(rootB, 32010);
  const imported = await json(await fetch(`${ctx.base}/api/v1/runtimes/import`, { method: 'POST', headers: AUTH, body: JSON.stringify({ absPath: J17, consentToProbeJava: true }) }));
  assert.ok([200, 201].includes(imported.status));
  for (const id of [idA, idB]) {
    const bound = await json(await fetch(`${ctx.base}/api/v1/instances/${id}/java-binding`, { method: 'PUT', headers: AUTH, body: JSON.stringify({ runtimeId: imported.body.runtime.id, confirm: true }) }));
    assert.equal(bound.status, 200);
    grantUserConsent(id, id === idA ? rootA : rootB);
  }
  // Managed generation journal lives at fixed dataDir/generation-journal.
  const journalRoot = path.join(fs.realpathSync(ctx.dir), 'generation-journal'); fs.mkdirSync(journalRoot, { recursive: true });
  const nonce = '01a00000-0000-7000-8000-000000007300';
  const newReceiptId = '01a00000-0000-7000-8000-000000007301';
  const oldReceipt = ctx.coreReceipts.getActive(idA);
  await persistGenerationIntent({ journalParent: journalRoot, intent: {
    schemaVersion: 1, instanceId: idA, nonce,
    oldGenerationId: '01a00000-0000-7000-8000-000000007310', newGenerationId: '01a00000-0000-7000-8000-000000007311',
    oldReceiptId: oldReceipt.id, newReceiptId, phase: 'prepared',
  } });
  let bStarted = false;
  try {
    await assert.rejects(() => ctx.processManager.start(idA, startPayload(idA), { actor: 'r73-test' }), (e) => e.details?.code === 'GENERATION_START_BLOCKED' && e.details?.reason === 'PENDING_NO_DB_MIGRATION');
    assert.equal(ctx.db.prepare('SELECT count(*) c FROM instance_process WHERE instance_id=?').get(idA).c, 0);
    assert.equal(ctx.db.prepare('SELECT count(*) c FROM instance_lock WHERE instance_id=?').get(idA).c, 0, 'process lock released after gate block');
    assert.equal(ctx.processManager.status(idA).running, false);
    await ctx.processManager.start(idB, startPayload(idB), { actor: 'r73-test' });
    bStarted = true;
    const running = await waitFor(async () => ctx.processManager.status(idB).running ? true : null);
    assert.equal(running, true, 'B without generation journal remains startable');
    assert.equal(ctx.db.prepare('SELECT count(*) c FROM instance_process WHERE instance_id=?').get(idB).c, 1);
    console.log('ROUND73-PROCESS-GATE ' + JSON.stringify({ aCode: 'GENERATION_START_BLOCKED', aProcessRows: 0, aLockRows: 0, bNoJournalStarted: true, productWiring: true }));
  } finally {
    if (bStarted) { try { await ctx.processManager.stop(idB, { graceful: true, timeoutMs: 10000 }); } catch { /* ignore */ } }
  }
});

test('macOS legacy system Java binding requires re-registration and rebind before startup', { skip: process.platform !== 'darwin' }, async () => {
  const created = await createInstance({ name: 'Legacy shim', mcVersion: '1.25.0', core: 'vanilla', port: 32127 });
  assert.equal(created.status, 201);
  const instanceId = created.body.instance.id;
  const runtimeId = crypto.randomUUID();
  const bindingId = crypto.randomUUID();
  const now = Date.now();
  const shim = '/usr/bin/java';
  ctx.db.prepare(`INSERT INTO runtime_java
    (id,kind,vendor,version_text,major,arch,abs_path,real_path,state,created_at_ms,updated_at_ms)
    VALUES (?,'system_detected','legacy','21.0.0',21,'arm64',?,?,'active',?,?)`).run(runtimeId, shim, shim, now, now);
  ctx.db.prepare(`INSERT INTO instance_java_binding
    (id,instance_id,runtime_id,resolved_abs_path,resolved_vendor,resolved_version,resolved_arch,resolved_at_ms,activated_at_ms)
    VALUES (?,?,?,?,'legacy','21.0.0','arm64',?,?)`).run(bindingId, instanceId, runtimeId, shim, now, now);
  ctx.db.prepare('UPDATE instance SET java_binding_id=? WHERE id=?').run(bindingId, instanceId);
  const readState = () => ctx.db.prepare('SELECT state,java_binding_id FROM instance WHERE id=?').get(instanceId);
  const before = readState();
  const response = await json(await fetch(`${ctx.base}/api/v1/instances/${instanceId}/actions`, {
    method: 'POST', headers: AUTH,
    body: JSON.stringify({ action: 'start', trustJar: true, coreReceiptId: crypto.randomUUID() }),
  }));
  assert.equal(response.status, 409);
  assert.equal(response.body.error.details.code, 'JAVA_SYSTEM_BINDING_REQUIRES_REBIND');
  assert.deepEqual(readState(), before);
  assert.equal(ctx.db.prepare('SELECT 1 FROM instance_process WHERE instance_id=?').get(instanceId), undefined);
});

test('instance memory: concurrent budget, scoped settings and JVM flags across restart', { timeout: 30000 }, async (t) => {
  let availableMiB = 2700;
  const sampleHost = ctx.processManager.memory.sampleHost;
  ctx.processManager.memory.sampleHost = () => ({ totalMiB: 4096, availableMiB });
  t.after(() => { ctx.processManager.memory.sampleHost = sampleHost; });

  const imported = await json(await fetch(`${ctx.base}/api/v1/runtimes/import`, {
    method: 'POST', headers: AUTH, body: JSON.stringify({ absPath: J17, consentToProbeJava: true }),
  }));
  assert.ok(imported.body.runtime?.id, JSON.stringify(imported.body));
  const request = (id, suffix, method = 'GET', body, headers = AUTH) => fetch(
    `${ctx.base}/api/v1/instances/${id}/${suffix}`, { method, headers, body: JSON.stringify(body) },
  ).then(json);
  const action = (id, name) => request(id, 'actions', 'POST', startPayload(id, { action: name }));
  const makeInstance = async (name, port) => {
    const { body } = await createInstance({ name, core: 'vanilla', mcVersion: '1.25.0', port });
    const { id, isolation: { rootDir } } = body.instance;
    stageVerifiedCore(rootDir, port, true);
    grantUserConsent(id, rootDir);
    const userArgs = path.join(rootDir, 'user_jvm_args.txt');
    fs.writeFileSync(userArgs, '# 保留的用户设置\n-Dcustom.user.argument=safe\n');
    assert.equal((await request(id, 'java-binding', 'PUT', { runtimeId: imported.body.runtime.id, confirm: true })).status, 200);
    const existing = (await request(id, 'memory')).body;
    assert.deepEqual(existing.setting, { mode: 'auto' });
    assert.ok(existing.recommendation.maxMiB >= 512);
    assert.equal(existing.running, null);
    const manual = { mode: 'manual', initialMiB: 192, maxMiB: 1024 };
    assert.deepEqual((await request(id, 'memory', 'PUT', manual)).body.setting, manual);
    return { id, userArgs, userArgsSha: sha256File(userArgs) };
  };

  const ports = await allocateTwoHighLoopbackPorts();
  const a = await makeInstance('内存并发 A', ports.a);
  const b = await makeInstance('内存并发 B', ports.b);
  ctx.readInstanceIds.push(a.id);
  t.after(() => { ctx.readInstanceIds.length = 0; });
  const readHeaders = { ...AUTH, authorization: `Bearer ${READ_TOKEN}` };
  assert.equal((await request(a.id, 'memory', 'GET', undefined, readHeaders)).body.editable, false);
  assert.equal((await request(b.id, 'memory', 'GET', undefined, readHeaders)).status, 403);
  assert.equal((await request(a.id, 'memory', 'PUT', { mode: 'auto' }, readHeaders)).status, 403);
  assert.equal((await request(a.id, 'memory', 'PUT', { mode: 'manual', initialMiB: 513, maxMiB: 512 })).status, 400);

  const responses = await Promise.all([action(a.id, 'start'), action(b.id, 'start')]);
  assert.deepEqual(responses.map(({ status }) => status).sort(), [200, 409]);
  const i = responses.findIndex(({ status }) => status === 200);
  const [winner, waiting] = i === 0 ? [a, b] : [b, a];
  const denied = responses[1 - i];
  assert.equal(denied.body.error.code, 'INSTANCE_MEMORY_INSUFFICIENT');
  const pid = responses[i].body.result.pid;
  const verifyFlags = async (id, pid, initialMiB, maxMiB) => {
    const snapshot = await waitFor(async () => {
      if (!(await logs(id)).items.some(({ line }) => line === 'READY')) return null;
      const { body } = await request(id, 'memory');
      return body.running?.rssBytes > 0 ? body : null;
    });
    assert.ok(snapshot, 'running process has an RSS sample');
    assert.equal(snapshot.running.initialMiB, initialMiB);
    assert.equal(snapshot.running.maxMiB, maxMiB);
    const actual = execFileSync(path.join(path.dirname(J17), 'jcmd'), [String(pid), 'VM.flags'], { encoding: 'utf8', timeout: 8000 });
    assert.match(actual, new RegExp(`-XX:InitialHeapSize=${initialMiB * 1024 * 1024}\\b`));
    assert.match(actual, new RegExp(`-XX:MaxHeapSize=${maxMiB * 1024 * 1024}\\b`));
  };
  await verifyFlags(winner.id, pid, 192, 1024);
  assert.equal((await getInstance(waiting.id)).isolation.pid, null);
  assert.ok((await request(waiting.id, 'memory')).body.budget.otherCommittedMiB >= 1408);

  const next = { mode: 'manual', initialMiB: 256, maxMiB: 768 };
  const changed = (await request(winner.id, 'memory', 'PUT', next)).body;
  assert.equal(changed.next.maxMiB, 768);
  assert.equal(changed.running.maxMiB, 1024);
  availableMiB = 1024;
  // Force an oversized request while running, and verify preflight leaves
  // the existing JVM untouched.
  await request(winner.id, 'memory', 'PUT', { mode: 'manual', initialMiB: 256, maxMiB: 4096 });
  const blocked = await action(winner.id, 'restart');
  assert.equal(blocked.body.error.code, 'INSTANCE_MEMORY_INSUFFICIENT');
  assert.equal((await getInstance(winner.id)).isolation.pid, pid);
  availableMiB = 2700;
  await request(winner.id, 'memory', 'PUT', next);
  const restarted = await action(winner.id, 'restart');
  assert.equal(restarted.status, 200, JSON.stringify(restarted.body));
  assert.equal(restarted.body.result.previousPid, pid);
  await verifyFlags(winner.id, restarted.body.result.pid, 256, 768);

  assert.equal((await action(winner.id, 'stop')).status, 200);
  assert.equal((await request(winner.id, 'memory')).body.running, null);
  const auto = (await request(waiting.id, 'memory', 'PUT', { mode: 'auto' })).body;
  assert.equal(auto.setting.mode, 'auto');
  const started = await action(waiting.id, 'start');
  assert.equal(started.status, 200, JSON.stringify(started.body));
  await verifyFlags(waiting.id, started.body.result.pid, auto.next.initialMiB, auto.next.maxMiB);
  assert.equal((await action(waiting.id, 'stop')).status, 200);
  for (const { userArgs, userArgsSha } of [a, b]) assert.equal(sha256File(userArgs), userArgsSha);
});
