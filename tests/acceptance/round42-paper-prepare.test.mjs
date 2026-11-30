// Round42: real Paper 1.20.4 build499 candidate prepare via the actual
// MigrationCandidatePrepare publication preparation path (not legacy
// MigrationService.begin). Static/candidate-only: no game, no daemon, no
// world/user roots, no trial/confirm/rollback.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { openDatabase } from '../../backend/db/database.js';
import { InstanceRepository, AuditRepository, RuntimeRepository, JavaBindingRepository } from '../../backend/db/repositories.js';
import { EventBus } from '../../backend/server/events.js';
import { InstanceService } from '../../backend/runtime/instance-service.js';
import { CoreReceiptStore } from '../../backend/runtime/core-receipts.js';
import { InstanceLocks } from '../../backend/runtime/instance-locks.js';
import { OperationService } from '../../backend/runtime/operations.js';
import { JavaService } from '../../backend/runtime/java-service.js';
import { writeCoreArtifact } from '../../backend/sources/core-write.mjs';
import { MigrationCandidatePrepare } from '../../backend/runtime/migration-candidate-prepare.js';

const ROOT = fileURLToPath(new URL('../../', import.meta.url));
const MIGRATIONS = path.join(ROOT, 'backend/db/migrations');
const VANILLA = path.join(ROOT, '.local/acceptance/artifacts/vanilla-1.20.4/server.jar');
const PAPER = path.join(ROOT, '.local/acceptance/artifacts/paper-1.20.4-499/server.jar');
const JDK17 = path.join(ROOT, '.local/managed-jdks/temurin-17/Contents/Home/bin/java');
const VANILLA_SHA = 'c03fa6f39daa69ddf413c965a3a83084db746a7a138ce535a693293b5472d363';
const VANILLA_SIZE = 49150256;
const PAPER_SHA = 'cabed3ae77cf55deba7c7d8722bc9cfd5e991201c211665f9265616d9fe5c77b';
const PAPER_SIZE = 42781488;
const PAPER_URL = `https://fill-data.papermc.io/v1/objects/${PAPER_SHA}/paper-1.20.4-499.jar`;
const SHA = (b) => createHash('sha256').update(b).digest('hex');
function tree(root) { const out=[]; const walk=(d)=>{for(const n of fs.readdirSync(d).sort()){const p=path.join(d,n);const st=fs.lstatSync(p);if(st.isDirectory())walk(p);else if(st.isFile())out.push(`${path.relative(root,p)}\0${st.size}\0${SHA(fs.readFileSync(p))}`);}};walk(root);return SHA(out.join('\n')); }

async function seed() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mc001-r42-paper-'));
  const db = openDatabase(path.join(dir, 'data/mc001.sqlite'), MIGRATIONS);
  const bus = new EventBus({ bufferSize: 100 });
  const instances = new InstanceRepository(db);
  const audit = new AuditRepository(db);
  const runtimes = new RuntimeRepository(db);
  const bindings = new JavaBindingRepository(db);
  const instanceService = new InstanceService({ instances, audit, bus, dataDir: dir, bindings });
  const locks = new InstanceLocks({ db, ownerPid: process.pid, bootId: `r42-${process.pid}` });
  const receipts = new CoreReceiptStore({ db, locks });
  const operations = new OperationService({ db, bus, audit });
  const java = new JavaService({ runtimes, bindings, instances, audit, bus, dataDir: dir, javaRoots: [path.join(ROOT, '.local/managed-jdks')] });
  const instance = instanceService.create({ name: 'r42-vanilla', mcVersion: '1.20.4', core: 'vanilla', port: 36950 }, { actor: 'round42-test', requestId: null });
  fs.writeFileSync(path.join(instance.isolation.rootDir, 'world', 'level.txt'), 'fixture-world');
  const runtime = java.importRuntime({ absPath: JDK17, consentToProbeJava: true }, { actor: 'round42-test' }).runtime;
  java.setBinding(instance.id, { runtimeId: runtime.id, confirm: true }, { actor: 'round42-test' });
  const cache = path.join(dir, 'cache', 'artifacts');
  fs.mkdirSync(cache, { recursive: true });
  const vanillaCopy = path.join(cache, 'vanilla-1.20.4.jar');
  fs.copyFileSync(VANILLA, vanillaCopy);
  const op = operations.create({ kind: 'core.install', instanceId: instance.id });
  operations.start(op, async (ctx) => writeCoreArtifact({
    instanceId: instance.id, root: instance.isolation.rootDir,
    services: { instanceLocks: locks, instanceService, coreReceipts: receipts },
    source: 'mojang',
    resolved: { gameVersion: '1.20.4', loader: null, javaMajor: 17, capabilities: {} },
    artifact: { url: `https://piston-data.mojang.com/v1/objects/8dd1a28015f51b1803213892b50b7b4fc76e594d/server.jar`, fileName: 'server.jar', hashes: { sha256: VANILLA_SHA }, license: null, size: VANILLA_SIZE },
    downloaded: { cachePath: vanillaCopy, finalUrl: `https://piston-data.mojang.com/v1/objects/8dd1a28015f51b1803213892b50b7b4fc76e594d/server.jar`, sha256: VANILLA_SHA, size: VANILLA_SIZE, verified: true },
    beginCommit: ctx.beginCommit, commitWarning: ctx.commitWarning, operationId: op.id,
  }));
  await op.done;
  assert.equal(op.state, 'succeeded', JSON.stringify(op.error));
  const oldReceipt = receipts.getActive(instance.id);
  assert.equal(oldReceipt.provider, 'mojang');
  assert.equal(oldReceipt.artifactSha256, VANILLA_SHA);
  const lock = await locks.acquire(instance.id, { purpose: 'core-write', operationId: 'round42-candidate-prepare' });
  // Candidate content-addressed cache object for Paper build499.
  fs.mkdirSync(path.join(cache, PAPER_SHA), { recursive: true });
  const blob = path.join(cache, PAPER_SHA, 'blob');
  fs.copyFileSync(PAPER, blob);
  fs.chmodSync(blob, 0o444);
  const record = { catalogRecordId: 'paper-1.20.4-499', source: 'paper', gameVersion: '1.20.4', sha256: PAPER_SHA, size: PAPER_SIZE, url: PAPER_URL, verifiedAt: Date.now() };
  const service = new MigrationCandidatePrepare({ db, instances, receipts, locks, dataDir: dir, resolveVerifiedProof: async (id) => id === record.catalogRecordId ? record : null });
  return { dir, db, instance, instanceService, locks, lockToken: lock.ownerToken, receipts, oldReceipt, service, record, cache };
}

test('Round42 Paper 1.20.4 build499 candidate prepare via actual MigrationCandidatePrepare; no game', async () => {
  assert.equal(SHA(fs.readFileSync(PAPER)), PAPER_SHA);
  assert.equal(fs.statSync(PAPER).size, PAPER_SIZE);
  const s = await seed();
  try {
    const before = { root: tree(s.instance.isolation.rootDir), receipt: s.db.prepare('SELECT id,status,artifact_sha256 FROM instance_core_receipt WHERE instance_id=? ORDER BY created_at_ms').all(s.instance.id) };
    const out = await s.service.prepare({ instanceId: s.instance.id, targetMcVersion: '1.20.4', targetCore: 'paper', catalogRecordId: s.record.catalogRecordId, lockToken: s.lockToken });
    assert.equal(out.status, 'candidate_ready');
    assert.equal(out.artifactSha256, PAPER_SHA);
    assert.equal(out.artifactSize, PAPER_SIZE);
    assert.equal(out.oldReceiptId, s.oldReceipt.id);
    assert.equal(Object.values(out).some((v) => typeof v === 'string' && path.isAbsolute(v)), false);
    const scratch = path.join(s.dir, 'migration-staging', out.scratchId);
    assert.equal(fs.statSync(path.join(scratch, 'server/server.jar')).mode & 0o777, 0o444);
    assert.equal(SHA(fs.readFileSync(path.join(scratch, 'server/server.jar'))), PAPER_SHA);
    assert.equal(fs.existsSync(path.join(scratch, 'world')), false);
    assert.equal(fs.existsSync(path.join(scratch, 'eula.txt')), false);
    const mig = s.db.prepare('SELECT state,from_core,to_core,from_mc_version,to_mc_version,artifact_json FROM instance_migration WHERE id=?').get(out.migrationId);
    assert.equal(mig.state, 'prepared'); assert.equal(mig.from_core, 'vanilla'); assert.equal(mig.to_core, 'paper');
    assert.equal(mig.from_mc_version, '1.20.4'); assert.equal(mig.to_mc_version, '1.20.4');
    const txn = s.db.prepare('SELECT phase,provider,target_core,target_version,artifact_sha256,artifact_size,candidate_jar_sha256,old_receipt_id,artifact_source_url FROM instance_migration_txn WHERE migration_id=?').get(out.migrationId);
    assert.deepEqual({ ...txn }, { phase: 'candidate_ready', provider: 'paper', target_core: 'paper', target_version: '1.20.4', artifact_sha256: PAPER_SHA, artifact_size: PAPER_SIZE, candidate_jar_sha256: PAPER_SHA, old_receipt_id: s.oldReceipt.id, artifact_source_url: PAPER_URL });
    assert.deepEqual(s.db.prepare('SELECT id,status,artifact_sha256 FROM instance_core_receipt WHERE instance_id=? ORDER BY created_at_ms').all(s.instance.id), before.receipt);
    assert.equal(tree(s.instance.isolation.rootDir), before.root, 'instance root/world unchanged');
    assert.equal(s.db.prepare('SELECT count(*) c FROM instance_process WHERE instance_id=?').get(s.instance.id).c, 0);
    console.log('ROUND42-PAPER-PREPARE ' + JSON.stringify({ artifactSha: PAPER_SHA, artifactSize: PAPER_SIZE, build: 499, sameGameVersion: true, fromCore: 'vanilla', toCore: 'paper', candidateReadonly: true, phase: 'candidate_ready', javaVersionProbe: true, gameStarted: false, trial: false, confirm: false }));
  } finally { s.db.close(); fs.rmSync(s.dir, { recursive: true, force: true }); }
});

test('Round42 candidate prep rejects wrong Paper gameVersion/cache mismatch without journal', async () => {
  const s = await seed();
  try {
    s.service.resolveVerifiedProof = async () => ({ ...s.record, gameVersion: '1.21.4' });
    await assert.rejects(() => s.service.prepare({ instanceId: s.instance.id, targetMcVersion: '1.20.4', targetCore: 'paper', catalogRecordId: 'paper-1.20.4-499', lockToken: s.lockToken }), (e) => e.details?.code === 'PROVENANCE_VERSION_MISMATCH');
    assert.equal(s.db.prepare('SELECT count(*) c FROM instance_migration WHERE instance_id=?').get(s.instance.id).c, 0);
    fs.chmodSync(path.join(s.cache, PAPER_SHA, 'blob'), 0o644);
    fs.writeFileSync(path.join(s.cache, PAPER_SHA, 'blob'), 'bad');
    s.service.resolveVerifiedProof = async () => s.record;
    await assert.rejects(() => s.service.prepare({ instanceId: s.instance.id, targetMcVersion: '1.20.4', targetCore: 'paper', catalogRecordId: 'paper-1.20.4-499', lockToken: s.lockToken }), (e) => e.details?.code === 'PROVENANCE_SHA_MISMATCH' || e.details?.code === 'PROVENANCE_SIZE_MISMATCH');
    assert.equal(s.db.prepare('SELECT count(*) c FROM instance_migration WHERE instance_id=?').get(s.instance.id).c, 0);
  } finally { s.db.close(); fs.rmSync(s.dir, { recursive: true, force: true }); }
});
