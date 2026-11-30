import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { openDatabase } from '../db/database.js';
import { InstanceRepository, AuditRepository, RuntimeRepository, JavaBindingRepository } from '../db/repositories.js';
import { EventBus } from '../server/events.js';
import { InstanceService } from '../runtime/instance-service.js';
import { JavaService } from '../runtime/java-service.js';
import { MigrationService } from '../runtime/migration-service.js';

const MIGRATIONS = fileURLToPath(new URL('../db/migrations/', import.meta.url));
const JDK_ROOT = fileURLToPath(new URL('../../.local/managed-jdks', import.meta.url));
const J21 = path.join(JDK_ROOT, 'temurin-21', 'Contents', 'Home', 'bin', 'java');
let ctx;
let portSeq = 0;
process.env.MC001_ALLOW_FIXTURE_MIGRATION = '1';

before(() => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mc001-migrate-test-'));
  const db = openDatabase(path.join(dir, 'data', 'mc001.sqlite'), MIGRATIONS);
  const bus = new EventBus({ bufferSize: 100 });
  const instances = new InstanceRepository(db);
  const audit = new AuditRepository(db);
  const runtimes = new RuntimeRepository(db);
  const bindings = new JavaBindingRepository(db);
  const instanceService = new InstanceService({ instances, audit, bus, dataDir: dir, bindings });
  const javaService = new JavaService({ runtimes, bindings, instances, audit, bus, dataDir: dir, javaRoots: [JDK_ROOT] });
  const migrationService = new MigrationService({ db, instances, bindings, audit, bus, dataDir: dir });
  ctx = { dir, db, instances, audit, instanceService, javaService, migrationService };
});

after(() => {
  ctx.db.close();
  fs.rmSync(ctx.dir, { recursive: true, force: true });
});

function buildFixtureJar() {
  const javaHome = execFileSync('/usr/libexec/java_home', { encoding: 'utf8' }).trim();
  const javac = path.join(javaHome, 'bin', 'javac');
  const jar = path.join(javaHome, 'bin', 'jar');
  const srcDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mc001-mig-fixture-'));
  fs.writeFileSync(path.join(srcDir, 'Main.java'), `public class Main {
    public static void main(String[] a) throws Exception {
      System.out.println("READY");
      System.out.flush();
      java.io.BufferedReader br = new java.io.BufferedReader(new java.io.InputStreamReader(System.in));
      String line;
      while ((line = br.readLine()) != null) { if (line.equals("stop")) return; }
    }
  }`);
  const compiled = spawnSync(javac, ['--release', '17', '-d', srcDir, path.join(srcDir, 'Main.java')], { encoding: 'utf8' });
  assert.equal(compiled.status, 0, compiled.stderr);
  const out = path.join(srcDir, 'candidate.jar');
  const jarred = spawnSync(jar, ['cfe', out, 'Main', '-C', srcDir, 'Main.class'], { encoding: 'utf8' });
  assert.equal(jarred.status, 0, jarred.stderr);
  fs.rmSync(path.join(srcDir, 'Main.java'));
  return { jar: out, sha: crypto.createHash('sha256').update(fs.readFileSync(out)).digest('hex'), srcDir };
}

function prepare(artifactSha) {
  const instance = ctx.instanceService.create({ name: `迁移服${portSeq}`, mcVersion: '1.21.4', core: 'paper', port: 34001 + portSeq++ });
  const root = instance.isolation.rootDir;
  fs.writeFileSync(path.join(root, 'world', 'level.txt'), 'original-world');
  const { runtime } = ctx.javaService.importRuntime({ absPath: J21, consentToProbeJava: true });
  ctx.javaService.setBinding(instance.id, { runtimeId: runtime.id, confirm: true });
  const migration = ctx.migrationService.begin(instance.id, { targetMcVersion: '1.21.5', targetCore: 'paper', targetArtifactSha256: artifactSha });
  return { instance, root, migration };
}

test('prepare requires a target artifact hash (no metadata-only "migration")', () => {
  const instance = ctx.instanceService.create({ name: '无artifact', mcVersion: '1.21.4', core: 'paper', port: 34050 });
  assert.throws(
    () => ctx.migrationService.begin(instance.id, { targetMcVersion: '1.21.5', targetCore: 'paper' }),
    (e) => e.code === 'CONFLICT',
  );
});

test('confirm is blocked until a real trial passes; trial without EULA stays blocked', async () => {
  const { jar, sha, srcDir } = buildFixtureJar();
  const { instance, migration } = prepare(sha);
  assert.throws(() => ctx.migrationService.confirm(instance.id, migration.id), (e) => e.code === 'CONFLICT');

  await assert.rejects(
    () => ctx.migrationService.trial(instance.id, migration.id, {}),
    (e) => e.code === 'EULA_REQUIRED',
  );
  assert.equal(ctx.migrationService.get(migration.id).trialState, 'blocked');
  assert.throws(() => ctx.migrationService.confirm(instance.id, migration.id), (e) => e.code === 'CONFLICT');

  fs.mkdirSync(path.join(migration.candidateDir, 'server'), { recursive: true });
  fs.copyFileSync(jar, path.join(migration.candidateDir, 'server', 'server.jar'));
  const trial = await ctx.migrationService.trial(instance.id, migration.id, { eulaAccepted: true, trustJar: true, timeoutMs: 30000 });
  assert.equal(trial.trialState, 'passed');

  // Simulate candidate content and switch.
  fs.writeFileSync(path.join(migration.candidateDir, 'world', 'level.txt'), 'candidate-world');
  const switched = ctx.migrationService.confirm(instance.id, migration.id);
  assert.equal(switched.state, 'switched');
  assert.equal(fs.readFileSync(path.join(instance.isolation.rootDir, 'world', 'level.txt'), 'utf8'), 'candidate-world');
  assert.equal(ctx.instances.get(instance.id).mcVersion, '1.21.5');

  const rolled = ctx.migrationService.rollback(instance.id, migration.id);
  assert.equal(rolled.state, 'rolled_back');
  assert.equal(fs.readFileSync(path.join(instance.isolation.rootDir, 'world', 'level.txt'), 'utf8'), 'original-world');
  assert.equal(ctx.instances.get(instance.id).mcVersion, '1.21.4');
  fs.rmSync(srcDir, { recursive: true, force: true });
});

test('trial rejects a candidate jar whose sha does not match the declared artifact', async () => {
  const { jar, sha, srcDir } = buildFixtureJar();
  const { instance, migration } = prepare(sha);
  fs.mkdirSync(path.join(migration.candidateDir, 'server'), { recursive: true });
  fs.writeFileSync(path.join(migration.candidateDir, 'server', 'server.jar'), 'not-the-jar');
  await assert.rejects(
    () => ctx.migrationService.trial(instance.id, migration.id, { eulaAccepted: true, trustJar: true }),
    (e) => e.code === 'RUNTIME_SHA_MISMATCH',
  );
  fs.rmSync(srcDir, { recursive: true, force: true });
  fs.rmSync(jar, { force: true });
});

test('cross-core candidate does not copy plugins/mods/libraries', () => {
  const { sha, srcDir } = buildFixtureJar();
  const instance = ctx.instanceService.create({ name: '跨核心', mcVersion: '1.21.4', core: 'paper', port: 34080 });
  fs.writeFileSync(path.join(instance.isolation.rootDir, 'plugins', 'x.jar'), 'plugin');
  fs.writeFileSync(path.join(instance.isolation.rootDir, 'mods', 'y.jar'), 'mod');
  const { runtime } = ctx.javaService.importRuntime({ absPath: J21, consentToProbeJava: true });
  ctx.javaService.setBinding(instance.id, { runtimeId: runtime.id, confirm: true });
  const migration = ctx.migrationService.begin(instance.id, { targetMcVersion: '1.21.5', targetCore: 'fabric', targetArtifactSha256: sha });
  assert.deepEqual(migration.compatibility.skippedDirs.sort(), ['libraries', 'mods', 'plugins']);
  assert.equal(fs.existsSync(path.join(migration.candidateDir, 'plugins', 'x.jar')), false);
  assert.equal(fs.existsSync(path.join(migration.candidateDir, 'world')), true);
  fs.rmSync(srcDir, { recursive: true, force: true });
});

test('migration refuses running instance and incompatible Java major', () => {
  const { sha, srcDir } = buildFixtureJar();
  const { instance } = prepare(sha);
  assert.throws(
    () => ctx.migrationService.begin(instance.id, { targetMcVersion: '1.16.5', targetCore: 'paper', targetArtifactSha256: sha }),
    (e) => e.code === 'JAVA_VERSION_MAJOR_MISMATCH',
  );
  ctx.instances.setState(instance.id, 'running', null, Date.now());
  assert.throws(
    () => ctx.migrationService.begin(instance.id, { targetMcVersion: '1.21.5', targetCore: 'paper', targetArtifactSha256: sha }),
    (e) => e.code === 'CONFLICT',
  );
  fs.rmSync(srcDir, { recursive: true, force: true });
});


test('prepare can materialize a verified artifact from the read-only cache and trial it', async () => {
  const { jar, sha, srcDir } = buildFixtureJar();
  const cacheDir = path.join(ctx.dir, 'cache', 'artifacts', sha);
  fs.mkdirSync(cacheDir, { recursive: true });
  const blob = path.join(cacheDir, 'blob');
  fs.copyFileSync(jar, blob);
  fs.chmodSync(blob, 0o444);

  const instance = ctx.instanceService.create({ name: '缓存迁移', mcVersion: '1.21.4', core: 'paper', port: 34090 });
  const { runtime } = ctx.javaService.importRuntime({ absPath: J21, consentToProbeJava: true });
  ctx.javaService.setBinding(instance.id, { runtimeId: runtime.id, confirm: true });
  const migration = ctx.migrationService.begin(instance.id, {
    targetMcVersion: '1.21.5',
    targetCore: 'paper',
    targetArtifactSha256: sha,
    targetArtifactSource: 'fixture',
    artifactCachePath: blob,
  });
  assert.equal(migration.artifact.cachePath, fs.realpathSync(blob));
  const candidateJar = path.join(migration.candidateDir, 'server', 'server.jar');
  assert.equal(fs.existsSync(candidateJar), true);
  assert.equal(crypto.createHash('sha256').update(fs.readFileSync(candidateJar)).digest('hex'), sha);
  const trial = await ctx.migrationService.trial(instance.id, migration.id, { eulaAccepted: true, trustJar: true, timeoutMs: 30000 });
  assert.equal(trial.trialState, 'passed');
  fs.rmSync(srcDir, { recursive: true, force: true });
  fs.rmSync(jar, { force: true });
});


test('fixture trial (process-ready) cannot confirm without explicit fixture allowance', async () => {
  const { jar, sha, srcDir } = buildFixtureJar();
  const instance = ctx.instanceService.create({ name: '非MC证据', mcVersion: '1.21.4', core: 'paper', port: 34100 });
  fs.mkdirSync(path.join(instance.isolation.rootDir, 'server'), { recursive: true });
  fs.writeFileSync(path.join(instance.isolation.rootDir, 'server', 'server.jar'), 'old-jar');
  const { runtime } = ctx.javaService.importRuntime({ absPath: J21, consentToProbeJava: true });
  ctx.javaService.setBinding(instance.id, { runtimeId: runtime.id, confirm: true });
  const migration = ctx.migrationService.begin(instance.id, {
    targetMcVersion: '1.21.5', targetCore: 'paper', targetArtifactSha256: sha, artifactCachePath: (() => {
      const dir = path.join(ctx.dir, 'cache', 'artifacts', sha);
      fs.mkdirSync(dir, { recursive: true });
      const blob = path.join(dir, 'blob');
      fs.copyFileSync(jar, blob);
      return blob;
    })(),
  });
  const trial = await ctx.migrationService.trial(instance.id, migration.id, { eulaAccepted: true, trustJar: true, holdMs: 300 });
  assert.equal(trial.trialState, 'passed');
  assert.equal(trial.trialQuality, 'process-ready');
  const previous = process.env.MC001_ALLOW_FIXTURE_MIGRATION;
  delete process.env.MC001_ALLOW_FIXTURE_MIGRATION;
  try {
    assert.throws(() => ctx.migrationService.confirm(instance.id, migration.id), (e) => e.code === 'CONFLICT');
  } finally {
    process.env.MC001_ALLOW_FIXTURE_MIGRATION = previous;
  }
  fs.rmSync(srcDir, { recursive: true, force: true });
  fs.rmSync(jar, { force: true });
});
