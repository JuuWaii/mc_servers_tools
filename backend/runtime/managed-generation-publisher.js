import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { ERRORS } from '../core/errors.js';
import { verifyActiveConsent } from './eula-consent.js';
import { isPortAvailable } from './isolation.js';
import { resolveGenerationManagedLayout } from './generation-managed-layout.js';
import { persistGenerationIntent, appendGenerationPhase, readGenerationPhases } from './new-instance-generation-journal.js';
import { captureManagedGenerationPrecommit } from './generation-managed-precommit.js';
import { buildGenerationBindingRecord, encodeGenerationBindingRecord } from './generation-binding-record-codec.js';
import { persistGenerationBindingRecord } from './generation-binding-record-store.js';
import { recordObservedMigrationTrial, assertObservedMigrationTrialReceipt } from './migration-trial-recorded-bridge.js';
import { collectGenerationTreeBaseline } from './generation-tree-baseline.js';
import { summarizeManagedGenerationTree } from './generation-managed-baseline-envelope.js';
import { planManagedFsTransition } from './generation-managed-fs-transition.js';
import { openGenerationDirectoryMover } from './generation-native-move.js';
import { preflightManagedForwardPublication } from './generation-forward-preflight.js';
import { commitManagedForwardPublicationDb } from './generation-managed-forward-commit.js';
import { buildManagedRollbackCompletion } from './generation-managed-rollback-completion.js';
import { persistManagedRollbackMarker } from './generation-rollback-marker-store.js';
import { verifyManagedRollbackMarker } from './generation-rollback-marker-verifier.js';
import { finalizeManagedRollbackDb } from './generation-managed-rollback-db-finalizer.js';
import { planTrialLaunchConfigReconciliation } from './trial-launch-config-reconciliation.js';
import { writePhysicalLaunchProperties } from './physical-launch-properties-writer.js';
import { verifyOneLeafTransition } from './generation-one-leaf-transition-verifier.js';
import { buildFirstLaunchConfigEvidence } from './first-launch-config-evidence-codec.js';
import { persistFirstLaunchConfigEvidence } from './first-launch-config-evidence-store.js';

function conflict(code, message, reason) {
  return ERRORS.CONFLICT(message, { code, ...(reason ? { reason } : {}) });
}

function canonicalDir(dir) {
  const st = fs.lstatSync(dir);
  if (!st.isDirectory() || fs.realpathSync(dir) !== dir) throw conflict('GENERATION_DIRECTORY_UNSAFE', '受管目录不是 canonical 实体目录');
  return st;
}

function ensureChildDir(parent, name) {
  const target = path.join(parent, name);
  const anchor = canonicalDir(parent);
  try {
    fs.mkdirSync(target, { mode: 0o700 });
    const fd = fs.openSync(parent, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW);
    try {
      const st = fs.fstatSync(fd);
      if (st.dev !== anchor.dev || st.ino !== anchor.ino) throw conflict('GENERATION_DIRECTORY_CHANGED', '受管目录身份变化');
      fs.fsyncSync(fd);
    } finally { fs.closeSync(fd); }
  } catch (error) { if (error.code !== 'EEXIST') throw error; }
  if (canonicalDir(target).dev !== anchor.dev) throw conflict('GENERATION_DIRECTORY_UNSAFE', '受管目录跨设备');
  return target;
}

function readLeaf(file, maxSize) {
  const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  try {
    const st = fs.fstatSync(fd);
    const unsafe = () => conflict('GENERATION_LEAF_UNSAFE', '发布配置不是独立的有界普通文件');
    if (!st.isFile() || st.nlink !== 1 || st.size <= 0 || st.size > maxSize) throw unsafe();
    const bytes = Buffer.alloc(st.size);
    let offset = 0;
    while (offset < bytes.length) {
      const count = fs.readSync(fd, bytes, offset, bytes.length - offset, offset);
      if (count <= 0) throw unsafe();
      offset += count;
    }
    const after = fs.lstatSync(file);
    if (after.dev !== st.dev || after.ino !== st.ino || after.size !== st.size || after.nlink !== 1 ||
        after.mtimeMs !== st.mtimeMs || after.ctimeMs !== st.ctimeMs) throw unsafe();
    return bytes;
  } finally { fs.closeSync(fd); }
}

const readProperties = (root) => readLeaf(path.join(root, 'server.properties'), 64 * 1024);
const digest = (bytes) => createHash('sha256').update(bytes).digest('hex');
const CORES = new Set(['vanilla', 'paper', 'purpur']);
const TARGET_VERSIONS = new Set(['1.21.4', '1.21.5']);
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

function pendingFacts(db, instanceId, migrationId, operationId, phase) {
  const row = db.prepare(`SELECT m.*, t.phase, t.operation_id, t.commit_nonce, t.old_receipt_id, t.new_receipt_id,
      t.java_runtime_id, t.java_snapshot_json, t.artifact_sha256, t.artifact_size
    FROM instance_migration m JOIN instance_migration_txn t ON t.migration_id=m.id
    JOIN instance i ON i.id=m.instance_id
    WHERE m.id=? AND i.id=? AND i.state='stopped' AND i.deleted_at_ms IS NULL AND m.state='prepared'
      AND i.loader IS NULL AND i.loader_version IS NULL AND i.core=m.from_core AND i.mc_version=m.from_mc_version
      AND t.phase=? AND t.operation_id=? AND t.commit_nonce IS NULL
      AND NOT EXISTS (SELECT 1 FROM instance_process WHERE instance_id=i.id)
      AND NOT EXISTS (SELECT 1 FROM instance_lock WHERE instance_id=i.id AND owner_pid IS NOT NULL)
      AND EXISTS (SELECT 1 FROM instance_core_receipt r WHERE r.id=t.old_receipt_id AND r.instance_id=i.id AND r.status='active')`)
    .get(migrationId, instanceId, phase, operationId);
  if (!row || !CORES.has(row.from_core) || !CORES.has(row.to_core) || !TARGET_VERSIONS.has(row.to_mc_version) ||
      !row.to_core_version || !UUID_RE.test(row.old_receipt_id ?? '') || !UUID_RE.test(row.new_receipt_id ?? '') ||
      row.old_receipt_id === row.new_receipt_id || row.trial_pid !== null) {
    throw conflict('GENERATION_PUBLICATION_NOT_PREPARED', '受管迁移或收据前置状态不匹配');
  }
  return row;
}

async function observeTrees(roots) {
  const baselines = {};
  const observed = {};
  for (const [role, root] of Object.entries(roots)) {
    if (fs.lstatSync(root, { throwIfNoEntry: false }) === undefined) {
      baselines[role] = observed[role] = null;
      continue;
    }
    const baseline = await collectGenerationTreeBaseline({ root });
    const { contentDigest, identityDigest } = summarizeManagedGenerationTree({ baseline });
    baselines[role] = baseline;
    observed[role] = { contentDigest, identityDigest };
  }
  return { baselines, observed };
}

async function restoreBeforeCommit(context, moveStep, recordBytes) {
  const { db, dataDir, instanceId, migrationId, nonce, journal, locks, lockToken, lock, roots } = context;
  const row = pendingFacts(db, instanceId, migrationId, lock.operationId, 'trial_attested');
  const phases = await readGenerationPhases(journal);
  if (phases.latestPhase === 'prepared') return false;
  const trees = await observeTrees(roots);
  const rollback = planManagedFsTransition({
    recordBytes, mode: 'rollback', expectedMigrationId: migrationId, expectedIntentSha256: phases.intentSha256,
    observed: { ...trees.observed, phase: phases.latestPhase, dbMoved: false },
  });
  for (const step of rollback.steps) moveStep(step, trees.baselines[step.fromRole].rootIdentity);
  const restored = await observeTrees(roots);
  const oldReceipt = db.prepare(`SELECT id, artifact_sha256 AS artifactSha256, artifact_size AS artifactSize
    FROM instance_core_receipt WHERE id=? AND instance_id=? AND status='active'`).get(row.old_receipt_id, instanceId);
  const completion = buildManagedRollbackCompletion({
    recordBytes, terminalRollbackOperationId: lock.operationId,
    journal: { intentSha256: phases.intentSha256, lastPhaseSha256: phases.phases.at(-1).sha256, lastPhase: phases.latestPhase },
    observed: restored.observed,
    db: { migrationId, operationId: lock.operationId, migrationState: row.state, txnPhase: row.phase,
      commitNonce: row.commit_nonce, oldReceipt, processRows: 0 },
  });
  persistManagedRollbackMarker({ dataDir, completion, locks, lockToken, lock, createParents: true });
  const verified = await verifyManagedRollbackMarker({ dataDir, instanceId, nonce, locks, lockToken, lock });
  finalizeManagedRollbackDb({ db, dataDir, proof: verified.proof, locks, lockToken, lock });
  return true;
}

async function publishLaunchConfig(context, config, phaseTailSha256, expectedTrial) {
  const { db, dataDir, instanceId, migrationId, nonce, locks, lockToken, lock, roots } = context;
  const before = await collectGenerationTreeBaseline({ root: roots.active });
  const trial = summarizeManagedGenerationTree({ baseline: before });
  if (trial.contentDigest !== expectedTrial.contentDigest || trial.identityDigest !== expectedTrial.identityDigest ||
      digest(readProperties(roots.retained)) !== config.sourceSha256) {
    throw conflict('GENERATION_PUBLICATION_CONFIG_DRIFT', '候选整树或保留配置发生变化');
  }
  writePhysicalLaunchProperties({
    dataDir, rootDir: roots.active, instanceId, locks, lockToken, lock, bytes: config.expectedLaunchBytes,
    expectedRootDev: before.rootIdentity.dev, expectedRootIno: before.rootIdentity.ino, expectedCurrentSha256: config.trialSha256,
  });
  const after = await collectGenerationTreeBaseline({ root: roots.active });
  const projection = verifyOneLeafTransition({
    before, after, expectedBeforeConfigSha256: config.trialSha256, expectedAfterConfigSha256: config.targetSha256,
    expectedBeforeConfigSize: config.trialBytesLength, expectedAfterConfigSize: config.targetBytesLength,
  });
  const forward = db.prepare('SELECT payload_sha256 FROM instance_migration_forward_evidence WHERE migration_id=?').get(migrationId);
  const evidence = buildFirstLaunchConfigEvidence({
    evidenceId: randomUUID(), instanceId, migrationId, nonce, originalOperationId: lock.operationId,
    forwardEvidenceSha256: forward.payload_sha256, phaseTailSha256,
    sourceConfigSha256: config.sourceSha256, sourceConfigSize: config.sourceBytesLength,
    trialConfigSha256: config.trialSha256, trialConfigSize: config.trialBytesLength,
    targetConfigSha256: config.targetSha256, targetConfigSize: config.targetBytesLength,
    nonConfigDigest: projection.nonConfigDigest, root: after.rootIdentity,
    files: { count: after.fileCount, totalBytes: after.totalBytes }, createdAtMs: Date.now(),
  });
  return persistFirstLaunchConfigEvidence({ db, dataDir, evidence, locks, lockToken });
}

// The caller owns the live lease and a manager-staged candidate_ready record.
// The same lease must remain held until this operation returns.
export async function publishPreparedManagedGeneration({
  db, dataDir, instanceId, migrationId, nonce, locks, lockToken, lock, migrationService, runtimeBinding,
  trustJar, nativeExecutable, progress = () => {},
}) {
  if (trustJar !== true) throw ERRORS.JAR_TRUST_REQUIRED();
  if (process.platform !== 'darwin' || process.arch !== 'arm64') {
    throw conflict('GENERATION_PUBLICATION_PLATFORM_UNSUPPORTED', '受管发布当前仅支持 macOS arm64');
  }
  if (!UUID_RE.test(lock?.operationId ?? '') || migrationService.db !== db || migrationService.locks !== locks ||
      runtimeBinding.db !== db || runtimeBinding.locks !== locks || fs.realpathSync(migrationService.dataDir) !== dataDir) {
    throw conflict('GENERATION_PUBLICATION_LEASE_INVALID', '发布主体或原迁移租约不匹配');
  }
  const assertLease = () => {
    const lease = locks.assertOwned(instanceId, lockToken, { purpose: lock.purpose });
    if (lease.holderOperationId !== lock.operationId) throw conflict('GENERATION_PUBLICATION_LEASE_INVALID', '原迁移租约已变化');
  };
  assertLease();
  const move = openGenerationDirectoryMover(nativeExecutable);
  const layout = resolveGenerationManagedLayout({ db, dataDir, instanceId, nonce, locks, lockToken, lock });
  const roots = { active: layout.roots.instanceRoot, candidate: layout.roots.candidateRoot, retained: layout.roots.retainedOldRoot };
  const prepared = pendingFacts(db, instanceId, migrationId, lock.operationId, 'candidate_ready');
  if (!layout.candidatePathPresent || prepared.candidate_dir !== roots.candidate) {
    throw conflict('GENERATION_PUBLICATION_CANDIDATE_UNSAFE', '待发布候选目录不属于当前 generation');
  }
  if (migrationService.bindings.activeForInstance(instanceId)?.resolvedAbsPath === '/usr/bin/java') {
    throw conflict('JAVA_SYSTEM_BINDING_REQUIRES_REBIND', '请重新登记具体 Java 可执行文件并绑定实例');
  }
  const serverPort = migrationService.instances.get(instanceId).port;
  if (!Number.isInteger(serverPort) || !(await isPortAvailable(serverPort))) throw ERRORS.INSTANCE_PORT_BUSY(serverPort);
  assertLease();
  pendingFacts(db, instanceId, migrationId, lock.operationId, 'candidate_ready');
  const journalParent = ensureChildDir(dataDir, 'generation-journal');
  const instanceJournal = path.join(journalParent, instanceId);
  if (fs.lstatSync(instanceJournal, { throwIfNoEntry: false })) {
    canonicalDir(instanceJournal);
    if (fs.readdirSync(instanceJournal).length) throw conflict('GENERATION_PUBLICATION_JOURNAL_OCCUPIED', '实例已有 generation 日志，需要先处理');
  }
  const durable = readProperties(roots.active);
  if (!planTrialLaunchConfigReconciliation({ durableBytes: durable, trialBytes: durable, expectedInstancePort: serverPort }).policy.compatible) {
    throw conflict('GENERATION_PUBLICATION_CONFIG_UNSAFE', '现用启动配置不符合受管发布要求');
  }
  const activeEula = path.join(roots.active, 'eula.txt');
  const bytes = readLeaf(activeEula, 1024 * 1024);
  const eula = verifyActiveConsent(db, instanceId, activeEula);
  if (digest(bytes) !== eula.eulaFileSha256) throw ERRORS.EULA_REQUIRED();
  const candidateEula = path.join(roots.candidate, 'eula.txt');
  try { fs.writeFileSync(candidateEula, bytes, { flag: 'wx', mode: 0o600 }); }
  catch (error) { if (error.code !== 'EEXIST') throw error; }
  if (!readLeaf(candidateEula, 1024 * 1024).equals(bytes)) throw ERRORS.EULA_REQUIRED();
  ensureChildDir(roots.candidate, 'tmp');
  ensureChildDir(roots.candidate, 'logs');
  ensureChildDir(ensureChildDir(dataDir, 'generations'), instanceId);

  const bound = runtimeBinding.bind({ migrationId, lockToken });
  const { evidenceId } = await migrationService.trialWithEvidence({
    instanceId, migrationId, lockToken, generationNonce: nonce,
    input: { eulaAccepted: true, trustJar: true, holdMs: 3000, readyTimeoutMs: 105_000 },
  });
  const trialProof = await recordObservedMigrationTrial({ migrationService, db, locks, lockToken, migrationId, evidenceId });
  const config = planTrialLaunchConfigReconciliation({
    durableBytes: durable, trialBytes: readProperties(roots.candidate), expectedInstancePort: serverPort,
  });
  if (!config.policy.compatible || digest(readProperties(roots.active)) !== config.sourceSha256 ||
      !readLeaf(candidateEula, 1024 * 1024).equals(bytes)) {
    throw conflict('GENERATION_PUBLICATION_CONFIG_DRIFT', '试运行期间启动配置发生变化');
  }
  canonicalDir(path.join(roots.candidate, 'tmp'));
  canonicalDir(path.join(roots.candidate, 'logs'));
  assertLease();
  progress('seal-candidate');
  const { authority } = await persistGenerationIntent({
    journalParent, intent: { schemaVersion: 1, instanceId, nonce, oldGenerationId: randomUUID(), newGenerationId: randomUUID(),
      oldReceiptId: prepared.old_receipt_id, newReceiptId: prepared.new_receipt_id, phase: 'prepared' },
  });

  const journal = { journalParent, instanceId, nonce, authority };
  const context = { db, dataDir, instanceId, migrationId, nonce, journal, locks, lockToken, lock, roots };
  const sample = await captureManagedGenerationPrecommit({ db, dataDir, instanceId, nonce, migrationId, authority, locks, lockToken, lock });
  const record = buildGenerationBindingRecord(sample);
  const recordBytes = encodeGenerationBindingRecord(record);
  const candidate = sample.envelope.roles.candidate;
  assertObservedMigrationTrialReceipt(trialProof, {
    db, locks, lockToken, migrationId, instanceId, operationId: lock.operationId,
    artifactSha256: prepared.artifact_sha256, artifactSize: prepared.artifact_size, runtimeId: bound.runtimeId,
    generation: { nonce, contentDigest: candidate.contentDigest, identityDigest: candidate.identityDigest },
  });
  persistGenerationBindingRecord({ dataDir, record, locks, lockToken, lock, createParents: true });
  const trees = await observeTrees(roots);
  const forward = planManagedFsTransition({
    recordBytes, expectedMigrationId: migrationId, expectedIntentSha256: sample.intentSha256,
    observed: { ...trees.observed, phase: 'prepared', dbMoved: false },
  });
  const moveStep = (step, sourceIdentity) => {
    pendingFacts(db, instanceId, migrationId, lock.operationId, 'trial_attested');
    assertLease();
    move({ from: roots[step.fromRole], to: roots[step.toRole], sourceIdentity });
  };
  let moving = false;
  let committed = false;
  try {
    let tail;
    progress('publish-generation');
    for (const [index, step] of forward.steps.entries()) {
      moveStep(step, trees.baselines[step.fromRole].rootIdentity);
      moving = true;
      tail = await appendGenerationPhase({ ...journal, phase: index === 0 ? 'old_moved' : 'new_installed' });
      moving = false;
    }
    const preflight = await preflightManagedForwardPublication({
      dataDir, instanceId, nonce, locks, lockToken, lock, authority, expectedPhaseTailSha256: tail.phaseSha256,
      expectedJavaBindingId: bound.bindingId,
    });
    const receipt = commitManagedForwardPublicationDb({ db, proof: preflight.proof, trialProof, locks, lockToken, lock });
    committed = true;
    const terminal = await appendGenerationPhase({ ...journal, phase: 'db_committed' });
    progress('publish-launch-config');
    await publishLaunchConfig(context, config, terminal.phaseSha256, candidate);
    return { status: 'managed_generation_published', instanceId, migrationId, nonce, receiptId: receipt.receiptId };
  } catch (error) {
    const reason = error.details?.code ?? error.code ?? 'publication_step';
    if (committed || moving || error.uncertain) {
      throw conflict('GENERATION_PUBLICATION_RECOVERY_REQUIRED', '发布状态需要恢复核验', reason);
    }
    let restored;
    try { restored = await restoreBeforeCommit(context, moveStep, recordBytes); }
    catch { throw conflict('GENERATION_PUBLICATION_RECOVERY_REQUIRED', '发布状态需要恢复核验', reason); }
    if (restored) throw conflict('GENERATION_PUBLICATION_ROLLED_BACK', '已恢复原目录和旧收据', reason);
    throw error;
  }
}
