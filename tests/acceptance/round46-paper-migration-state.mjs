// Round46 test-only real migration state harness. It uses actual product
// MigrationCandidatePrepare + MigrationRuntimeBinding + MigrationTrialAttestation
// against real DB/lock. It never starts a game/JVM observer; the caller/Lead
// injects a trusted same-process observed evidence object into state.attest().
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { openDatabase } from '../../backend/db/database.js';
import { InstanceRepository, AuditRepository, RuntimeRepository, JavaBindingRepository } from '../../backend/db/repositories.js';
import { EventBus } from '../../backend/server/events.js';
import { InstanceService } from '../../backend/runtime/instance-service.js';
import { JavaService } from '../../backend/runtime/java-service.js';
import { CoreReceiptStore } from '../../backend/runtime/core-receipts.js';
import { InstanceLocks } from '../../backend/runtime/instance-locks.js';
import { OperationService } from '../../backend/runtime/operations.js';
import { writeCoreArtifact } from '../../backend/sources/core-write.mjs';
import { MigrationCandidatePrepare } from '../../backend/runtime/migration-candidate-prepare.js';
import { MigrationRuntimeBinding } from '../../backend/runtime/migration-runtime-binding.js';
import { MigrationTrialAttestation } from '../../backend/runtime/migration-trial-attestation.js';

const ROOT = new URL('../../', import.meta.url).pathname;
const MIGRATIONS = path.join(ROOT, 'backend/db/migrations');
const VANILLA = path.join(ROOT, '.local/acceptance/artifacts/vanilla-1.20.4/server.jar');
const PAPER = path.join(ROOT, '.local/acceptance/artifacts/paper-1.20.4-499/server.jar');
const JDK17 = path.join(ROOT, '.local/managed-jdks/temurin-17/Contents/Home/bin/java');
const VANILLA_SHA = 'c03fa6f39daa69ddf413c965a3a83084db746a7a138ce535a693293b5472d363';
const VANILLA_SIZE = 49150256;
const PAPER_SHA = 'cabed3ae77cf55deba7c7d8722bc9cfd5e991201c211665f9265616d9fe5c77b';
const PAPER_SIZE = 42781488;
const PAPER_URL = `https://fill-data.papermc.io/v1/objects/${PAPER_SHA}/paper-1.20.4-499.jar`;
const sha = (b) => createHash('sha256').update(b).digest('hex');
function treeHash(root) {
  const rows = [];
  const walk = (dir) => {
    for (const name of fs.readdirSync(dir).sort()) {
      const full = path.join(dir, name); const st = fs.lstatSync(full);
      if (st.isSymbolicLink()) throw new Error('ROUND46_OLD_INSTANCE_SYMLINK');
      if (st.isDirectory()) walk(full);
      else if (st.isFile()) rows.push(`${path.relative(root, full)}\0${st.size}\0${sha(fs.readFileSync(full))}`);
      else throw new Error('ROUND46_OLD_INSTANCE_UNSAFE_ENTRY');
    }
  };
  walk(root);
  const manifest = rows.join('\n');
  return { manifest, hash: sha(manifest) };
}

function assertPinned(file, size, hash) {
  const st = fs.lstatSync(file);
  if (!st.isFile() || st.isSymbolicLink() || st.size !== size || sha(fs.readFileSync(file)) !== hash) throw new Error('ROUND46_ARTIFACT_PIN_MISMATCH');
}

export async function prepareState(base) {
  if (typeof base !== 'string' || !path.isAbsolute(base)) throw new Error('ROUND46_BASE_REQUIRED');
  if (fs.realpathSync(base) !== base || !fs.lstatSync(base).isDirectory()) throw new Error('ROUND46_BASE_UNSAFE');
  assertPinned(VANILLA, VANILLA_SIZE, VANILLA_SHA);
  assertPinned(PAPER, PAPER_SIZE, PAPER_SHA);
  const dir = path.join(base, 'manager');
  fs.mkdirSync(dir, { mode: 0o700 }); // Exclusive: never adopt a prior manager database.
  const db = openDatabase(path.join(dir, 'data/mc001.sqlite'), MIGRATIONS);
  const bus = new EventBus({ bufferSize: 100 });
  const instances = new InstanceRepository(db); const audit = new AuditRepository(db);
  const runtimes = new RuntimeRepository(db); const bindings = new JavaBindingRepository(db);
  const instanceService = new InstanceService({ instances, audit, bus, dataDir: dir, bindings });
  const locks = new InstanceLocks({ db, ownerPid: process.pid, bootId: `r46-${process.pid}` });
  const receipts = new CoreReceiptStore({ db, locks });
  const operations = new OperationService({ db, bus, audit });
  const java = new JavaService({ runtimes, bindings, instances, audit, bus, dataDir: dir, javaRoots: [path.join(ROOT, '.local/managed-jdks')] });
  const instance = instanceService.create({ name: 'r46-vanilla', mcVersion: '1.20.4', core: 'vanilla', port: 36962 }, { actor: 'round46-test', requestId: null });
  const instanceRoot = instance.isolation.rootDir;
  fs.writeFileSync(path.join(instanceRoot, 'world', 'level.txt'), 'round46-world');
  const runtime = java.importRuntime({ absPath: JDK17, consentToProbeJava: true }, { actor: 'round46-test' }).runtime;
  java.setBinding(instance.id, { runtimeId: runtime.id, confirm: true }, { actor: 'round46-test' });
  const oldCache = path.join(dir, 'cache/artifacts/vanilla-1.20.4.jar');
  fs.mkdirSync(path.dirname(oldCache), { recursive: true });
  fs.copyFileSync(VANILLA, oldCache);
  const op = operations.create({ kind: 'core.install', instanceId: instance.id });
  operations.start(op, async (ctx) => writeCoreArtifact({
    instanceId: instance.id, root: instanceRoot,
    services: { instanceLocks: locks, instanceService, coreReceipts: receipts },
    source: 'mojang', resolved: { gameVersion: '1.20.4', loader: null, javaMajor: 17, capabilities: {} },
    artifact: { url: 'https://piston-data.mojang.com/v1/objects/8dd1a28015f51b1803213892b50b7b4fc76e594d/server.jar', fileName: 'server.jar', hashes: { sha256: VANILLA_SHA }, license: null, size: VANILLA_SIZE },
    downloaded: { cachePath: oldCache, finalUrl: 'https://piston-data.mojang.com/v1/objects/8dd1a28015f51b1803213892b50b7b4fc76e594d/server.jar', sha256: VANILLA_SHA, size: VANILLA_SIZE, verified: true },
    beginCommit: ctx.beginCommit, commitWarning: ctx.commitWarning, operationId: op.id,
  }));
  await op.done;
  if (op.state !== 'succeeded') throw new Error('ROUND46_OLD_RECEIPT_FAILED ' + JSON.stringify(op.error));
  const oldReceipt = receipts.getActive(instance.id);
  if (!oldReceipt || oldReceipt.provider !== 'mojang' || oldReceipt.artifactSha256 !== VANILLA_SHA) throw new Error('ROUND46_OLD_RECEIPT_INVALID');
  const oldBaseline = treeHash(instanceRoot);
  // Hold one real lock across candidate prepare + runtime bind + async attestation.
  const lock = await locks.acquire(instance.id, { purpose: 'core-write', operationId: 'round46-attest' });
  let handle = { db, bus, instances, audit, runtimes, bindings, instanceService, locks, receipts, operations, java, instance, runtime, op, lock, dir, oldReceipt };
  let heartbeatFailure;
  const heartbeat = setInterval(() => { lock.heartbeat().catch(error => { heartbeatFailure = error; }); }, 10000);
  heartbeat.unref();
  try {
    const cache = path.join(dir, 'cache/artifacts');
    fs.mkdirSync(path.join(cache, PAPER_SHA), { recursive: true });
    const blob = path.join(cache, PAPER_SHA, 'blob');
    fs.copyFileSync(PAPER, blob); fs.chmodSync(blob, 0o444);
    const record = { catalogRecordId: 'paper-1.20.4-499', source: 'paper', gameVersion: '1.20.4', sha256: PAPER_SHA, size: PAPER_SIZE, url: PAPER_URL, verifiedAt: Date.now() };
    const prepare = new MigrationCandidatePrepare({ db, instances, receipts, locks, dataDir: dir, resolveVerifiedProof: async (id) => id === record.catalogRecordId ? record : null });
    const prepared = await prepare.prepare({ instanceId: instance.id, targetMcVersion: '1.20.4', targetCore: 'paper', catalogRecordId: record.catalogRecordId, lockToken: lock.ownerToken });
    const binder = new MigrationRuntimeBinding({ db, instances, bindings, runtimes, locks });
    const bound = binder.bind({ migrationId: prepared.migrationId, lockToken: lock.ownerToken });
    const txn = db.prepare('SELECT phase,java_runtime_id,java_snapshot_json,operation_id,artifact_sha256,artifact_size,candidate_jar_sha256,old_receipt_id FROM instance_migration_txn WHERE migration_id=?').get(prepared.migrationId);
    if (txn.phase !== 'candidate_ready' || !txn.java_runtime_id || !txn.java_snapshot_json) throw new Error('ROUND46_STATE_NOT_CANDIDATE_READY');
    const candidateCwd = path.join(dir, 'migration-staging', prepared.migrationId);
    if (!fs.existsSync(path.join(candidateCwd, 'server/server.jar'))) throw new Error('ROUND46_CANDIDATE_MISSING');
    // In-memory evidence resolver; only state.attest can add evidence, and only
    // while this same lock remains held. No serialized/raw seed is accepted.
    const evidenceStore = new Map();
    const attestation = new MigrationTrialAttestation({ db, locks, resolveTrialEvidence: async (id) => evidenceStore.get(id) ?? null });
    const state = {
      ...handle,
      migrationId: prepared.migrationId,
      instanceId: instance.id,
      candidateRoot: candidateCwd,
      candidateCwd,
      candidateJarPath: path.join(candidateCwd, 'server/server.jar'),
      candidateSha256: PAPER_SHA,
      candidateSize: PAPER_SIZE,
      oldReceiptId: oldReceipt.id,
      oldInstanceRoot: instanceRoot,
      oldInstanceTreeHash: oldBaseline.hash,
      oldInstanceManifest: oldBaseline.manifest,
      runtimeId: txn.java_runtime_id,
      runtimeSnapshot: JSON.parse(txn.java_snapshot_json),
      operationId: txn.operation_id,
      txnOperationId: txn.operation_id,
      lockToken: lock.ownerToken,
      assertOldInstanceUnchanged() {
        const now = treeHash(instanceRoot);
        if (now.hash !== oldBaseline.hash) throw new Error('ROUND46_OLD_INSTANCE_CHANGED');
        return true;
      },
      async attest(evidence) {
        if (heartbeatFailure) throw heartbeatFailure;
        await lock.heartbeat();
        if (!evidence || typeof evidence !== 'object' || typeof evidence.evidenceId !== 'string' || !evidence.evidenceId) throw new Error('ROUND46_EVIDENCE_REQUIRED');
        if (evidenceStore.has(evidence.evidenceId)) throw new Error('ROUND46_EVIDENCE_REUSED');
        evidenceStore.set(evidence.evidenceId, evidence);
        return attestation.record({ migrationId: prepared.migrationId, evidenceId: evidence.evidenceId, lockToken: lock.ownerToken });
      },
      async release() {
        clearInterval(heartbeat);
        if (handle) { const h = handle; handle = null; try { await h.lock.release(); } finally { h.db.close(); } }
      },
    };
    return state;
  } catch (error) {
    clearInterval(heartbeat);
    try { await lock.release(); } catch { /* ignore */ }
    try { db.close(); } catch { /* ignore */ }
    throw error;
  }
}

export async function withCandidateState(base, callback) {
  if (typeof callback !== 'function') throw new Error('ROUND46_CALLBACK_REQUIRED');
  const state = await prepareState(base);
  try { const value = await callback(state); state.assertOldInstanceUnchanged(); return value; }
  finally { await state.release(); }
}
