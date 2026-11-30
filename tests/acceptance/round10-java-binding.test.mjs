import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { openDatabase } from '../../backend/db/database.js';
import { InstanceRepository, AuditRepository, RuntimeRepository, JavaBindingRepository } from '../../backend/db/repositories.js';
import { EventBus } from '../../backend/server/events.js';
import { InstanceService } from '../../backend/runtime/instance-service.js';
import { JavaService } from '../../backend/runtime/java-service.js';

const MIGRATIONS = fileURLToPath(new URL('../../backend/db/migrations/', import.meta.url));
const JDK_ROOT = fileURLToPath(new URL('../../.local/managed-jdks', import.meta.url));
const J17 = path.join(JDK_ROOT, 'temurin-17', 'Contents', 'Home', 'bin', 'java');
const J21 = path.join(JDK_ROOT, 'temurin-21', 'Contents', 'Home', 'bin', 'java');
const SYSTEM_JAVA = '/usr/bin/java';
let ctx;

before(() => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mc001-r10-binding-'));
  const db = openDatabase(path.join(dir, 'data', 'mc001.sqlite'), MIGRATIONS);
  const bus = new EventBus({ bufferSize: 50 });
  const instances = new InstanceRepository(db);
  const audit = new AuditRepository(db);
  const runtimes = new RuntimeRepository(db);
  const bindings = new JavaBindingRepository(db);
  const instanceService = new InstanceService({ instances, audit, bus, dataDir: dir, bindings });
  const javaService = new JavaService({ runtimes, bindings, instances, audit, bus, dataDir: dir, javaRoots: [JDK_ROOT] });
  const instance = instanceService.create({ name: 'r10-binding', mcVersion: '1.25.0', core: 'vanilla', port: null });
  const r17 = javaService.importRuntime({ absPath: J17, consentToProbeJava: true }).runtime;
  const r21 = javaService.importRuntime({ absPath: J21, consentToProbeJava: true }).runtime;
  javaService.setBinding(instance.id, { runtimeId: r17.id, confirm: true });
  // Simulate the exact process lock state of a running instance without launching
  // any Minecraft/Java game: process row keeps the actual bound Java path.
  db.prepare(`INSERT INTO instance_process
    (instance_id, pid, pgid, start_token, bound_java_path, started_at_ms)
    VALUES (?,?,?,?,?,?)`).run(instance.id, 999999, null, 'r10-test-token', r17.realPath, Date.now());
  instances.setState(instance.id, 'running', null, Date.now());
  ctx = { dir, db, instance, instanceService, javaService, r17, r21, J17, J21 };
});
after(() => { ctx.db.close(); fs.rmSync(ctx.dir, { recursive: true, force: true }); });

test('binding change targets next launch, process row and system Java remain the old path', () => {
  const before = ctx.instanceService.getOrThrow(ctx.instance.id);
  assert.equal(before.javaBinding.runtimeId, ctx.r17.id);
  const changed = ctx.javaService.setBinding(ctx.instance.id, { runtimeId: ctx.r21.id, confirm: true });
  assert.equal(changed.applied, true);
  assert.equal(changed.preview.affects, 'next-launch-only');
  const row = ctx.db.prepare('SELECT bound_java_path FROM instance_process WHERE instance_id = ?').get(ctx.instance.id);
  assert.equal(row.bound_java_path, ctx.r17.realPath, 'running process binding row unchanged');
  assert.ok(fs.existsSync(SYSTEM_JAVA), 'system java path untouched');
  const after = ctx.instanceService.getOrThrow(ctx.instance.id);
  assert.equal(after.javaBinding.runtimeId, ctx.r21.id, 'next start uses new binding');
});

// R10 known finding: InstanceService.view builds javaBindingRunning from the
// *active* binding, so it reports the next-start Java as if it were running.
// Marked todo so the isolated harness records the gap without failing CI; it is
// not a backend edit and does not launch a real game.
test('legacy running row exposes only bound path; metadata unknown/null, never inferred', () => {
  const view = ctx.instanceService.getOrThrow(ctx.instance.id);
  assert.equal(view.javaBindingRunning?.absPath, ctx.r17.realPath);
  assert.notEqual(view.javaBindingRunning?.absPath, ctx.r21.realPath);
  assert.equal(view.javaBindingRunning?.fixedForProcess, true);
  assert.equal(view.javaBindingRunning?.runtimeId, null);
  assert.equal(view.javaBindingRunning?.vendor, null);
  assert.equal(view.javaBindingRunning?.version, null);
  assert.equal(view.javaBindingRunning?.arch, null);
  assert.equal(view.javaBindingRunning?.resolvedAtMs, null);
  const api = ctx.javaService.bindingFor(ctx.instance.id);
  assert.equal(api.javaBindingRunning?.absPath, ctx.r17.realPath);
  assert.deepEqual(Object.keys(api.javaBindingRunning).sort(), ['absPath', 'arch', 'fixedForProcess', 'resolvedAtMs', 'runtimeId', 'vendor', 'version']);
  assert.equal(api.javaBinding.runtimeId, ctx.r21.id);
});

test('spawn-time snapshot is preferred over runtime lookup for running projection', () => {
  ctx.db.prepare(`UPDATE instance_process SET bound_runtime_id=?, bound_vendor=?, bound_version=?, bound_arch=?, bound_at_ms=?
    WHERE instance_id=?`).run('snapshot-runtime', 'SnapshotVendor', '17.0.99', 'x86_64', 123, ctx.instance.id);
  const view = ctx.instanceService.getOrThrow(ctx.instance.id);
  assert.deepEqual(view.javaBindingRunning, {
    runtimeId: 'snapshot-runtime', absPath: ctx.r17.realPath, vendor: 'SnapshotVendor',
    version: '17.0.99', arch: 'x86_64', resolvedAtMs: 123, fixedForProcess: true,
  });
});
