// Round74 independent packaged-backend ProcessManager gate check.
// Loads a supplied local app after verifying its manifest against this checkout.
// No Minecraft: the child is a tiny READY/stop Java fixture.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { createServer } from 'node:net';
import { once } from 'node:events';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('../../', import.meta.url));
const APP = process.env.MC001_PACKAGE_APP ? path.resolve(process.env.MC001_PACKAGE_APP) : null;
const JDK17 = path.join(ROOT, '.local/managed-jdks/temurin-17/Contents/Home/bin/java');
const JAVAC = path.join(ROOT, '.local/managed-jdks/temurin-17/Contents/Home/bin/javac');
const JAR = path.join(ROOT, '.local/managed-jdks/temurin-17/Contents/Home/bin/jar');
const U = (n) => `01a00000-0000-7000-8000-${String(n).padStart(12, '0')}`;
async function reservePort() {
  const server = createServer();
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return server;
}
function temp() { return fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'mc001-r74-pkg-gate-'))); }
function buildFixtureJar(target) {
  const src = fs.mkdtempSync(path.join(os.tmpdir(), 'r74-jar-'));
  try {
    fs.writeFileSync(path.join(src, 'Main.java'), `public class Main { public static void main(String[] a) throws Exception {
      System.out.println("READY"); System.out.flush();
      java.io.BufferedReader br = new java.io.BufferedReader(new java.io.InputStreamReader(System.in));
      String line; while ((line=br.readLine())!=null) { if (line.equals("stop")) return; }
    }}`);
    const c = spawnSync(JAVAC, ['--release', '17', '-d', src, path.join(src, 'Main.java')], { encoding: 'utf8' });
    assert.equal(c.status, 0, c.stderr);
    const j = spawnSync(JAR, ['cfe', target, 'Main', '-C', src, 'Main.class'], { encoding: 'utf8' });
    assert.equal(j.status, 0, j.stderr);
  } finally { fs.rmSync(src, { recursive: true, force: true }); }
}
function stageCore(root, port, coreReceipts, instanceId) {
  fs.mkdirSync(path.join(root, 'server'), { recursive: true });
  const jar = path.join(root, 'server', 'server.jar'); buildFixtureJar(jar);
  const sha = createHash('sha256').update(fs.readFileSync(jar)).digest('hex');
  fs.writeFileSync(path.join(root, '.mc-core.json'), JSON.stringify({ artifactSha256: sha, source: 'mojang', artifactSource: 'mojang', artifactGameVersion: '1.25.0', artifact: { sha256: sha }, installedAt: new Date().toISOString(), launchPlan: { jarRelative: 'server/server.jar', core: 'mojang', requiresEula: true } }));
  fs.writeFileSync(path.join(root, 'server.properties'), `server-ip=127.0.0.1\nserver-port=${port}\nlevel-name=world\nworld-container=.\n`);
  fs.writeFileSync(path.join(root, 'eula.txt'), 'eula=true\n');
  return coreReceipts.recordFixture({ instanceId, source: 'mojang', instanceCore: 'vanilla', gameVersion: '1.25.0', artifactSha256: sha, artifactSize: fs.statSync(jar).size, artifactSourceUrl: 'https://piston-data.mojang.com/v1/objects/8dd1a28015f51b1803213892b50b7b4fc76e594d/server.jar' });
}
async function waitFor(fn, ms = 10000) { const end = Date.now() + ms; let v; while (Date.now() < end) { v = await fn(); if (v) return v; await new Promise((r) => setTimeout(r, 100)); } return v; }

test('R74 exact packaged backend ProcessManager gate: pending A no spawn; B no journal starts', {
  skip: !APP || ![JDK17, JAVAC, JAR].every(file => fs.existsSync(file)),
}, async () => {
  const verifier = path.join(ROOT, 'desktop/shell/package.mjs');
  const result = spawnSync(process.execPath, [verifier, ROOT, APP, '--verify-release-manifest', `${APP}.manifest.release.json`, '--artifact-dir', APP], { encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  const verified = JSON.parse(result.stdout);
  assert.equal(verified.artifactVerified, true);

  const backend = path.join(APP, 'Contents/Resources/backend');
  const load = (rel) => import(pathToFileURL(path.join(backend, rel)).href);
  const [{ openDatabase }, r, { EventBus }, { InstanceService }, { JavaService }, { CoreReceiptStore }, { InstanceLocks }, { ProcessManager }, { armConsent, recordConsent, CONSENT_PHRASE }, { persistGenerationIntent }] = await Promise.all([
    load('db/database.js'), load('db/repositories.js'), load('server/events.js'), load('runtime/instance-service.js'),
    load('runtime/java-service.js'), load('runtime/core-receipts.js'), load('runtime/instance-locks.js'),
    load('runtime/process-manager.js'), load('runtime/eula-consent.js'), load('runtime/new-instance-generation-journal.js'),
  ]);
  const dir = temp();
  const db = openDatabase(path.join(dir, 'data/mc001.sqlite'), path.join(backend, 'db/migrations'));
  const bus = new EventBus({ bufferSize: 100 });
  const instances = new r.InstanceRepository(db); const audit = new r.AuditRepository(db);
  const runtimes = new r.RuntimeRepository(db); const bindings = new r.JavaBindingRepository(db);
  const instanceService = new InstanceService({ instances, audit, bus, dataDir: dir, bindings });
  const locks = new InstanceLocks({ db, bootId: `r74-pkg-${process.pid}` });
  const receipts = new CoreReceiptStore({ db, locks, allowTestInsert: true });
  const java = new JavaService({ runtimes, bindings, instances, audit, bus, dataDir: dir, javaRoots: [path.join(ROOT, '.local/managed-jdks')] });
  const pm = new ProcessManager({ db, instances, bindings, audit, bus, dataDir: dir, locks, coreReceipts: receipts });
  const journalRoot = path.join(fs.realpathSync(dir), 'generation-journal');
  fs.mkdirSync(journalRoot, { recursive: true });
  let A, B;
  try {
    const first = await reservePort();
    const second = await reservePort();
    const portA = first.address().port;
    const portB = second.address().port;
    await Promise.all([new Promise(resolve => first.close(resolve)), new Promise(resolve => second.close(resolve))]);
    A = instanceService.create({ name: 'r74-pkg-A', mcVersion: '1.25.0', core: 'vanilla', port: portA });
    B = instanceService.create({ name: 'r74-pkg-B', mcVersion: '1.25.0', core: 'vanilla', port: portB });
    const rA = stageCore(A.isolation.rootDir, portA, receipts, A.id);
    const rB = stageCore(B.isolation.rootDir, portB, receipts, B.id);
    const rt = java.importRuntime({ absPath: JDK17, consentToProbeJava: true }, { actor: 'r74-pkg-test' }).runtime;
    for (const I of [A, B]) java.setBinding(I.id, { runtimeId: rt.id, confirm: true }, { actor: 'r74-pkg-test' });
    for (const I of [A, B]) {
      const armed = armConsent(db, I.id, { by: 'r74-pkg-test' });
      recordConsent(db, I.id, { nonce: armed.nonce, confirmation: CONSENT_PHRASE, by: 'r74-pkg-test', eulaPath: path.join(I.isolation.rootDir, 'eula.txt') });
    }
    await persistGenerationIntent({ journalParent: journalRoot, intent: {
      schemaVersion: 1, instanceId: A.id, nonce: U(974),
      oldGenerationId: U(975), newGenerationId: U(976),
      oldReceiptId: rA.receiptId, newReceiptId: U(977), phase: 'prepared',
    } });
    await assert.rejects(() => pm.start(A.id, { trustJar: true, coreReceiptId: rA.receiptId }, { actor: 'r74-pkg-test' }), (e) => e.details?.code === 'GENERATION_START_BLOCKED');
    assert.equal(db.prepare('SELECT count(*) c FROM instance_process WHERE instance_id=?').get(A.id).c, 0);
    assert.equal(db.prepare('SELECT count(*) c FROM instance_lock WHERE instance_id=?').get(A.id).c, 0);
    assert.equal(pm.status(A.id).running, false);
    await pm.start(B.id, { trustJar: true, coreReceiptId: rB.receiptId }, { actor: 'r74-pkg-test' });
    assert.equal(await waitFor(async () => (await pm.status(B.id)).running ? true : null), true);
    assert.equal(db.prepare('SELECT count(*) c FROM instance_process WHERE instance_id=?').get(B.id).c, 1);
    assert.equal(db.prepare('SELECT count(*) c FROM instance_process WHERE instance_id=?').get(A.id).c, 0);
    // Old preview was retired with owner authorization in Round79. The exact
    // packaged launch regression must not depend on a retired external daemon.
    await pm.stop(B.id,{graceful:true,timeoutMs:10000});
    assert.equal(pm.status(B.id).running,false);
    assert.equal(db.prepare('SELECT count(*) c FROM instance_process').get().c,0);
    assert.equal(db.prepare('SELECT count(*) c FROM instance_lock').get().c,0);
    console.log('ROUND74-PKG-GATE ' + JSON.stringify({ appTree: verified.treeHash, commit: verified.sourceIdentity.commit, aCode: 'GENERATION_START_BLOCKED', aProcessRows: 0, aLockRows: 0, bStarted: true, bStopped:true }));
  } finally {
    let safe=false;
    try {
      for(const instance of [A,B].filter(Boolean)) {
        if(pm.status(instance.id).running) await pm.stop(instance.id,{graceful:true,timeoutMs:10000});
        assert.equal(pm.status(instance.id).running,false);
      }
      safe=true;
    } finally { db.close(); if(safe) fs.rmSync(dir,{recursive:true,force:true}); }
  }
});
