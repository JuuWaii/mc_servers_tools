// Round72 focused integration harness (NO product wiring): actual ProcessManager
// start is guarded by the private read-only generation startup gate. A pending
// A never reaches pm.start/spawn/process-row; B without intent remains startable.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { openDatabase } from '../../backend/db/database.js';
import { InstanceRepository, AuditRepository, RuntimeRepository, JavaBindingRepository } from '../../backend/db/repositories.js';
import { EventBus } from '../../backend/server/events.js';
import { InstanceService } from '../../backend/runtime/instance-service.js';
import { JavaService } from '../../backend/runtime/java-service.js';
import { CoreReceiptStore } from '../../backend/runtime/core-receipts.js';
import { InstanceLocks } from '../../backend/runtime/instance-locks.js';
import { ProcessManager } from '../../backend/runtime/process-manager.js';
import { armConsent, recordConsent, CONSENT_PHRASE } from '../../backend/runtime/eula-consent.js';
import { persistGenerationIntent } from '../../backend/runtime/new-instance-generation-journal.js';
import { evaluateGenerationStartupGate } from '../../backend/runtime/generation-startup-gate.js';

const ROOT = fileURLToPath(new URL('../../', import.meta.url));
const MIGRATIONS = path.join(ROOT, 'backend/db/migrations');
const JDK17 = path.join(ROOT, '.local/managed-jdks/temurin-17/Contents/Home/bin/java');
const JAVAC = path.join(ROOT, '.local/managed-jdks/temurin-17/Contents/Home/bin/javac');
const JAR = path.join(ROOT, '.local/managed-jdks/temurin-17/Contents/Home/bin/jar');
const U = (n) => `01a00000-0000-7000-8000-${String(n).padStart(12, '0')}`;
const SHA = (x) => createHash('sha256').update(String(x)).digest('hex');
function temp() { return fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'mc001-r72-gate-int-'))); }
function buildFixtureJar(target) {
  const src = fs.mkdtempSync(path.join(os.tmpdir(), 'r72-jar-'));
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
function consent(db, instanceId, root) {
  const armed = armConsent(db, instanceId, { by: 'r72-test' });
  return recordConsent(db, instanceId, { nonce: armed.nonce, confirmation: CONSENT_PHRASE, by: 'r72-test', eulaPath: path.join(root, 'eula.txt') });
}
async function waitFor(fn, ms = 10000) { const end = Date.now() + ms; let v; while (Date.now() < end) { v = await fn(); if (v) return v; await new Promise((r) => setTimeout(r, 100)); } return v; }

test('Round72 actual ProcessManager guarded by private gate: pending A no spawn/process; B unaffected', async () => {
  const dir = temp(); const db = openDatabase(path.join(dir, 'data/mc001.sqlite'), MIGRATIONS);
  const bus = new EventBus({ bufferSize: 100 });
  const instances = new InstanceRepository(db); const audit = new AuditRepository(db);
  const runtimes = new RuntimeRepository(db); const bindings = new JavaBindingRepository(db);
  const instanceService = new InstanceService({ instances, audit, bus, dataDir: dir, bindings });
  const locks = new InstanceLocks({ db, bootId: `r72-${process.pid}` });
  const receipts = new CoreReceiptStore({ db, locks, allowTestInsert: true });
  const java = new JavaService({ runtimes, bindings, instances, audit, bus, dataDir: dir, javaRoots: [path.join(ROOT, '.local/managed-jdks')] });
  const pm = new ProcessManager({ db, instances, bindings, audit, bus, dataDir: dir, locks, coreReceipts: receipts });
  const journalRoot = path.join(dir, 'generation-journal');
  fs.mkdirSync(journalRoot, { recursive: true });
  let A, B, bStarted = false;
  try {
    A = instanceService.create({ name: 'r72-A', mcVersion: '1.25.0', core: 'vanilla', port: 37201 });
    B = instanceService.create({ name: 'r72-B', mcVersion: '1.25.0', core: 'vanilla', port: 37202 });
    const rt = java.importRuntime({ absPath: JDK17, consentToProbeJava: true }, { actor: 'r72-test' }).runtime;
    for (const I of [A, B]) java.setBinding(I.id, { runtimeId: rt.id, confirm: true }, { actor: 'r72-test' });
    const rA = stageCore(A.isolation.rootDir, 37201, receipts, A.id);
    const rB = stageCore(B.isolation.rootDir, 37202, receipts, B.id);
    for (const I of [A, B]) consent(db, I.id, I.isolation.rootDir);
    // A pending journal + matching pending DB migration/txn (old receipt active).
    const oldReceiptA = receipts.getActive(A.id);
    const newReceiptA = U(900); const migA = U(901); const nonceA = U(902);
    const now = Date.now();
    db.prepare(`INSERT INTO instance_migration
      (id,instance_id,from_mc_version,from_core,from_core_version,to_mc_version,to_core,to_core_version,state,candidate_dir,backup_dir,compatibility_json,created_at_ms,updated_at_ms)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(migA, A.id, '1.25.0', 'vanilla', '1.25.0', '1.25.0', 'paper', '1.25.0', 'prepared', path.join(dir, 'cand-A'), null, '{}', now, now);
    db.prepare(`INSERT INTO instance_migration_txn
      (migration_id,phase,provider,target_core,target_version,artifact_sha256,artifact_size,artifact_source_url,candidate_jar_sha256,old_receipt_id,new_receipt_id,operation_id,commit_nonce,created_at_ms,updated_at_ms)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(migA, 'promoted', 'paper', 'paper', '1.25.0', SHA('new'), 10, 'https://fill-data.papermc.io/v1/objects/new/server.jar', SHA('new'), oldReceiptA.id, newReceiptA, 'r72-op', null, now, now);
    await persistGenerationIntent({ journalParent: journalRoot, intent: { schemaVersion: 1, instanceId: A.id, nonce: nonceA, oldGenerationId: U(910), newGenerationId: U(911), oldReceiptId: oldReceiptA.id, newReceiptId: newReceiptA, phase: 'prepared' } });

    // Test-only guard wrapper: actual pm.start is only called after allow.
    let startCalls = [];
    const realStart = pm.start.bind(pm);
    pm.start = async (instanceId, input, opts) => { startCalls.push(instanceId); return realStart(instanceId, input, opts); };

    async function guardedStart(instanceId, receiptId) {
      const gate = await evaluateGenerationStartupGate({ db, instanceId, journalRoot });
      if (gate.status !== 'allow') return { gate, started: false };
      const process = await pm.start(instanceId, { trustJar:true, coreReceiptId:receiptId }, { actor:'r72-test', requestId:null });
      return { gate, started:true, process };
    }
    const {gate:gateA,started:aStarted} = await guardedStart(A.id,rA.receiptId);
    assert.equal(aStarted,false);
    assert.equal(gateA.status, 'blocked'); assert.equal(gateA.reason, 'PENDING_GENERATION');
    assert.equal(startCalls.includes(A.id), false, 'guard prevented A pm.start');
    assert.equal(db.prepare('SELECT count(*) c FROM instance_process WHERE instance_id=?').get(A.id).c, 0, 'no A process row');
    assert.equal(pm.status(A.id).running, false, 'no A child');

    const {gate:gateB,started:startedB} = await guardedStart(B.id,rB.receiptId);
    bStarted = startedB;
    assert.equal(bStarted,true);
    assert.equal(gateB.status, 'allow'); assert.equal(gateB.reason, 'NO_INTENT');
    assert.equal(startCalls.includes(B.id), true);
    const running = await waitFor(async () => (await pm.status(B.id)).running ? true : null);
    assert.equal(running, true);
    assert.equal(db.prepare('SELECT count(*) c FROM instance_process WHERE instance_id=?').get(B.id).c, 1);
    assert.equal(db.prepare('SELECT count(*) c FROM instance_process WHERE instance_id=?').get(A.id).c, 0);
    console.log('ROUND72-GATE-INT ' + JSON.stringify({ aGate: gateA.reason, aStartCalls: 0, aProcessRows: 0, bGate: gateB.reason, bRunning: true, bReceipt: rB.receiptId, noProductWiring: true }));
    await pm.stop(B.id, { graceful: true, timeoutMs: 10000 });
  } finally {
    let safeToRemove = true;
    try {
      for (const instance of [A,B].filter(Boolean)) {
        if (pm.status(instance.id).running) await pm.stop(instance.id,{graceful:true,timeoutMs:5000});
        assert.equal(pm.status(instance.id).running,false);
      }
    } catch (error) { safeToRemove = false; throw error; }
    finally { db.close(); if (safeToRemove) fs.rmSync(dir,{recursive:true,force:true}); }
  }
});
