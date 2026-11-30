import fs from 'node:fs';
import path from 'node:path';
import { ERRORS } from '../core/errors.js';
import { isUuid } from '../core/ids.js';
import { isPortAvailable } from './isolation.js';
import { matchesStoppedGenerationTree, readGenerationCleanStop } from './generation-clean-stop.js';
import { readGenerationPhases } from './new-instance-generation-journal.js';
import { inspectFirstLaunchConfig } from './first-launch-config-cold-observation.js';
import { decodeGenerationForwardEvidence } from './generation-forward-evidence-codec.js';
import { verifyManagedForwardTerminalDb } from './generation-forward-terminal-db.js';
import { readFirstLaunchConfigEvidence } from './first-launch-config-evidence-store.js';
import { readGenerationBindingRecord } from './generation-binding-record-store.js';
import { collectGenerationTreeBaseline } from './generation-tree-baseline.js';
import { summarizeManagedGenerationTree } from './generation-managed-baseline-envelope.js';
import { openGenerationDirectoryMover } from './generation-native-move.js';

const SHA = /^[a-f0-9]{64}$/;
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const RECOVERY_MESSAGE = '回滚状态需要外部核验。请保留实例目录、两棵 generation 树和迁移记录，核验完成前请勿启动、再次发布或手工换位。';

function conflict(code, message, reason) {
  return ERRORS.CONFLICT(message, { code, ...(reason ? { reason } : {}) });
}

function paths(dataDir, instanceId, nonce) {
  return {
    active: path.join(dataDir, 'instances', instanceId),
    old: path.join(dataDir, 'generations', instanceId, `old-${nonce}`),
    archived: path.join(dataDir, 'generations', instanceId, `new-${nonce}`),
    staging: path.join(dataDir, 'generation-staging', instanceId, nonce),
  };
}

function identity(root) {
  const st = fs.lstatSync(root);
  if (!st.isDirectory() || fs.realpathSync(root) !== root) throw conflict('ROLLBACK_LAYOUT_UNSAFE', '回滚目录不安全');
  return { dev: st.dev, ino: st.ino, mode: st.mode };
}

function absent(root) {
  return fs.lstatSync(root, { throwIfNoEntry: false }) === undefined;
}

function parseProof(row) {
  let proof;
  try { proof = JSON.parse(row.proof_json); } catch { return null; }
  if (!proof || !isUuid(proof.oldReceiptId) || !isUuid(proof.newReceiptId) || proof.oldReceiptId === proof.newReceiptId ||
      !SHA.test(proof.phaseTailSha256) || !SHA.test(proof.bindingSha256) || !SHA.test(proof.configSha256) ||
      !SHA.test(proof.javaExecutableSha256) ||
      (proof.stoppedRunId !== undefined && !isUuid(proof.stoppedRunId))) return null;
  for (const root of [proof.oldRoot, proof.newRoot]) {
    if (!root || !Number.isSafeInteger(root.dev) || !Number.isSafeInteger(root.ino) || root.ino <= 0 ||
        !Number.isSafeInteger(root.mode)) return null;
  }
  return proof;
}

export function readPostpublishRollback(db, instanceId) {
  return db.prepare('SELECT * FROM instance_generation_postpublish_rollback WHERE instance_id=?').get(instanceId);
}

function currentFacts(db, instanceId, migrationId) {
  return db.prepare(`SELECT i.state AS instance_state, i.root_dir, i.server_port, i.core, i.mc_version, i.core_version,
      i.java_binding_id, m.state AS migration_state, m.from_core, m.from_mc_version, m.from_core_version, m.to_core, m.to_mc_version,
      m.to_core_version, m.updated_at_ms AS migration_at, m.trial_pid, m.trial_state,
      t.phase, t.commit_nonce, t.java_runtime_id, t.java_snapshot_json, t.old_receipt_id, t.new_receipt_id, t.updated_at_ms AS txn_at,
      old.status AS old_status, old.superseded_at_ms AS old_superseded_at, old.instance_core AS old_core, old.game_version AS old_version,
      old.artifact_sha256 AS old_sha, old.artifact_size AS old_size, old.artifact_path_relative AS old_path,
      nw.status AS new_status, nw.superseded_at_ms AS new_superseded_at, nw.migration_id AS new_migration,
      nw.instance_core AS new_core, nw.game_version AS new_version,
      nw.artifact_sha256 AS new_sha, nw.artifact_size AS new_size, nw.artifact_path_relative AS new_path,
      EXISTS(SELECT 1 FROM instance_process WHERE instance_id=i.id) AS process_row,
      EXISTS(SELECT 1 FROM instance_lock WHERE instance_id=i.id AND owner_pid IS NOT NULL) AS process_lock,
      EXISTS(SELECT 1 FROM instance_start_attempt WHERE migration_id=m.id) AS start_attempt,
      EXISTS(SELECT 1 FROM instance_generation_launch WHERE instance_id=i.id) AS launch_history,
      EXISTS(SELECT 1 FROM instance_migration WHERE instance_id=i.id AND id<>m.id AND state IN ('prepared','switched')) AS other_active
    FROM instance i JOIN instance_migration m ON m.instance_id=i.id
    JOIN instance_migration_txn t ON t.migration_id=m.id
    JOIN instance_core_receipt old ON old.id=t.old_receipt_id AND old.instance_id=i.id
    JOIN instance_core_receipt nw ON nw.id=t.new_receipt_id AND nw.instance_id=i.id
    WHERE i.id=? AND m.id=? AND i.deleted_at_ms IS NULL`).get(instanceId, migrationId);
}

function eligibleFacts(db, instanceId, migrationId, newReceiptId) {
  const facts = currentFacts(db, instanceId, migrationId);
  if (!facts || !isUuid(facts.commit_nonce) || facts.instance_state !== 'stopped' || facts.process_row || facts.process_lock ||
      facts.other_active || facts.trial_pid !== null || facts.trial_state !== 'passed' ||
      facts.migration_state !== 'switched' || facts.phase !== 'receipt_committed' || facts.new_receipt_id !== newReceiptId ||
      facts.old_status !== 'superseded' || facts.new_status !== 'active' || facts.new_migration !== migrationId ||
      facts.old_core !== facts.from_core || facts.old_version !== facts.from_mc_version ||
      facts.new_core !== facts.to_core || facts.new_version !== facts.to_mc_version ||
      facts.core !== facts.to_core || facts.mc_version !== facts.to_mc_version || facts.core_version !== facts.to_core_version ||
      facts.old_path !== 'server/server.jar' || facts.new_path !== 'server/server.jar') {
    throw conflict('ROLLBACK_PUBLISHED_NOT_ELIGIBLE', '回滚要求已完整发布且处于可核验的停服状态');
  }
  const cleanStop = readGenerationCleanStop(db, instanceId, migrationId) ?? null;
  if ((facts.start_attempt || facts.launch_history) && !cleanStop) {
    throw conflict('ROLLBACK_PUBLISHED_STOP_UNPROVEN', '缺少当前就绪进程正常停服的证据，请保留现场并由人工核验');
  }
  return { ...facts, cleanStop };
}

async function inspectStoppedGeneration({ dataDir, roots, instanceId, migrationId, nonce, java, config, facts }) {
  const record = config.record;
  const terminal = await verifyManagedForwardTerminalDb({
    dataDir, instanceId, nonce, java, expectedPhaseTailSha256: record.journal.phaseTailSha256,
  });
  if (!terminal.terminal || !terminal.java.executableHashVerified || terminal.migrationId !== migrationId ||
      terminal.forwardEvidence.digest !== record.forwardEvidenceSha256 || terminal.db.operationId !== record.originalOperationId ||
      record.instanceId !== instanceId || record.migrationId !== migrationId || record.nonce !== nonce) {
    throw conflict('ROLLBACK_PUBLISHED_UNPROVEN', '发布、配置或 Java launcher 证据无法核验');
  }
  const binding = readGenerationBindingRecord({ dataDir, instanceId, nonce, expectedMigrationId: migrationId });
  const active = await collectGenerationTreeBaseline({ root: roots.active });
  const retained = await collectGenerationTreeBaseline({ root: roots.old });
  const oldTree = summarizeManagedGenerationTree({ baseline: retained });
  const oldRole = binding.record.envelope.roles.old;
  const oldProperties = retained.entries.find(entry => entry.rel === 'server.properties');
  const newJar = active.entries.find(entry => entry.rel === 'server/server.jar');
  if (binding.recordSha256 !== terminal.bindingSha256 ||
      oldTree.contentDigest !== oldRole.contentDigest || oldTree.identityDigest !== oldRole.identityDigest ||
      oldProperties?.sha256 !== record.configs.sourceSha256 || oldProperties.size !== record.configs.sourceSize ||
      !same(active.rootIdentity, record.root) || !matchesStoppedGenerationTree(facts.cleanStop, active) ||
      newJar?.sha256 !== facts.new_sha || newJar.size !== facts.new_size ||
      !active.entries.some(entry => entry.rel === 'world/level.dat' && entry.type === 'file')) {
    throw conflict('ROLLBACK_PUBLISHED_UNPROVEN', '旧树与发布证据不符，或新树在正常停服后发生变化');
  }
  return { matched: true, active, retained, bindingSha256: terminal.bindingSha256,
    configSha256: config.payloadSha256, javaExecutableSha256: terminal.java.executableDigest };
}

function writeDurably(db, write) {
  const { synchronous } = db.prepare('PRAGMA synchronous').get();
  db.exec('PRAGMA synchronous=FULL');
  try {
    db.exec('BEGIN IMMEDIATE');
    try {
      write();
      db.exec('COMMIT');
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  } finally { db.exec(`PRAGMA synchronous=${synchronous}`); }
}

function requireChanged(result) {
  if (result.changes !== 1) throw conflict('ROLLBACK_METADATA_CHANGED', '回滚提交期间元数据已变化');
}

export async function rollbackPublishedGeneration({
  db, dataDir, instanceId, migrationId, operationId, expectedReceiptId,
  locks, lockToken, nativeExecutable, beginCommit, progress,
}) {
  const assertLease = () => {
    const lease = locks.assertOwned(instanceId, lockToken, { purpose: 'core-write' });
    if (lease.holderOperationId !== operationId) throw conflict('ROLLBACK_LEASE_CHANGED', '回滚租约不匹配');
  };
  assertLease();
  const previous = readPostpublishRollback(db, instanceId);
  if (previous) {
    if (previous.state === 'complete' && previous.migration_id === migrationId && isUuid(previous.nonce)) {
      const proof = parseProof(previous);
      let phases;
      try {
        phases = await readGenerationPhases({ journalParent: path.join(dataDir, 'generation-journal'), instanceId, nonce: previous.nonce });
      } catch { /* An unreadable journal keeps the operation on hold. */ }
      assertLease();
      if (proof?.newReceiptId === expectedReceiptId && phases &&
          verifyCompletedPostpublishRollback({ db, dataDir, row: previous, phases, instanceId, migrationId })) {
        return { instanceId, migrationId, receiptId: proof.oldReceiptId };
      }
    }
    throw conflict('ROLLBACK_PUBLISHED_RECOVERY_REQUIRED', RECOVERY_MESSAGE);
  }
  const facts = eligibleFacts(db, instanceId, migrationId, expectedReceiptId);
  const nonce = facts.commit_nonce;
  const roots = paths(dataDir, instanceId, nonce);
  const move = openGenerationDirectoryMover(nativeExecutable);
  if (facts.root_dir !== roots.active || !absent(roots.archived) || !absent(roots.staging)) {
    throw conflict('ROLLBACK_LAYOUT_UNSAFE', '回滚要求原位根及空的候选和新树保留位置');
  }
  if (!Number.isInteger(facts.server_port) || !(await isPortAvailable(facts.server_port))) {
    throw conflict('ROLLBACK_LISTENER_PRESENT', '实例端口仍在使用或无法核验');
  }
  const java = db.prepare(`SELECT b.id AS bindingId, r.id AS runtimeId, r.major, r.version_text AS version,r.vendor,r.arch
    FROM instance i JOIN instance_java_binding b ON b.id=i.java_binding_id AND b.instance_id=i.id AND b.retired_at_ms IS NULL
    JOIN runtime_java r ON r.id=b.runtime_id WHERE i.id=?`).get(instanceId);
  let config;
  try { config = readFirstLaunchConfigEvidence({ db, migrationId }); }
  catch { throw conflict('ROLLBACK_PUBLISHED_UNPROVEN', '缺少完整的发布配置证据'); }

  progress('verify-published-trees');
  const phaseTailSha256 = config.record.journal.phaseTailSha256;
  const checked = facts.cleanStop
    ? await inspectStoppedGeneration({ dataDir, roots, instanceId, migrationId, nonce, java, config, facts })
    : await inspectFirstLaunchConfig({ dataDir, instanceId, nonce, migrationId, expectedPhaseTailSha256: phaseTailSha256, java });
  if (!checked.matched || checked.configSha256 !== config.payloadSha256) {
    throw conflict('ROLLBACK_PUBLISHED_UNPROVEN', '两棵 generation 或发布证据无法核验', checked.reason);
  }
  const proof = {
    oldReceiptId: facts.old_receipt_id, newReceiptId: facts.new_receipt_id, phaseTailSha256,
    bindingSha256: checked.bindingSha256, configSha256: checked.configSha256,
    javaExecutableSha256: checked.javaExecutableSha256,
    ...(facts.cleanStop ? { stoppedRunId: facts.cleanStop.run_id } : {}),
    oldRoot: checked.retained.rootIdentity, newRoot: checked.active.rootIdentity,
  };
  const proofJson = JSON.stringify(proof);
  const assertSameMetadata = () => {
    assertLease();
    const current = eligibleFacts(db, instanceId, migrationId, expectedReceiptId);
    if (!same(current, facts) || readFirstLaunchConfigEvidence({ db, migrationId }).payloadSha256 !== proof.configSha256) {
      throw conflict('ROLLBACK_METADATA_CHANGED', '回滚期间发布记录已变化');
    }
  };
  assertSameMetadata();
  if (!same(identity(roots.old), proof.oldRoot) || !same(identity(roots.active), proof.newRoot) ||
      !absent(roots.archived) || !absent(roots.staging)) throw conflict('ROLLBACK_LAYOUT_UNSAFE', '回滚前目录身份变化');
  beginCommit();
  writeDurably(db, () => {
    assertSameMetadata();
    requireChanged(db.prepare(`INSERT INTO instance_generation_postpublish_rollback
      (migration_id,instance_id,operation_id,nonce,state,proof_json,started_at_ms)
      VALUES (?,?,?,?,'moving',?,?)`).run(migrationId, instanceId, operationId, nonce, proofJson, Date.now()));
  });

  try {
    progress('preserve-new-generation');
    assertSameMetadata();
    move({ from: roots.active, to: roots.archived, sourceIdentity: proof.newRoot });
    progress('restore-old-generation');
    assertSameMetadata();
    move({ from: roots.old, to: roots.active, sourceIdentity: proof.oldRoot });

    progress('verify-restored-trees');
    const terminal = await verifyManagedForwardTerminalDb({
      dataDir, instanceId, nonce, java, expectedPhaseTailSha256: phaseTailSha256,
    });
    if (!terminal.terminal || !terminal.java.executableHashVerified ||
        terminal.java.executableDigest !== proof.javaExecutableSha256) {
      throw conflict('ROLLBACK_JAVA_PROOF_CHANGED', '回滚提交前 Java launcher 证据变化');
    }
    const old = await collectGenerationTreeBaseline({ root: roots.active });
    const archived = await collectGenerationTreeBaseline({ root: roots.archived });
    if (!same(summarizeManagedGenerationTree({ baseline: old }), summarizeManagedGenerationTree({ baseline: checked.retained })) ||
        !same(summarizeManagedGenerationTree({ baseline: archived }), summarizeManagedGenerationTree({ baseline: checked.active }))) {
      throw conflict('ROLLBACK_RESTORED_TREES_CHANGED', '回滚两侧整树和配置复核失败');
    }
    writeDurably(db, () => {
      assertSameMetadata();
      if (!same(identity(roots.active), proof.oldRoot) || !same(identity(roots.archived), proof.newRoot) ||
          !absent(roots.old) || !absent(roots.staging)) throw conflict('ROLLBACK_LAYOUT_UNSAFE', '回滚后的目录身份变化');
      const now = Date.now();
      requireChanged(db.prepare("UPDATE instance_core_receipt SET status='superseded',superseded_at_ms=? WHERE id=? AND status='active'")
        .run(now, proof.newReceiptId));
      requireChanged(db.prepare("UPDATE instance_core_receipt SET status='active',superseded_at_ms=NULL WHERE id=? AND status='superseded'")
        .run(proof.oldReceiptId));
      requireChanged(db.prepare("UPDATE instance SET core=?,mc_version=?,core_version=?,updated_at_ms=? WHERE id=? AND state='stopped'")
        .run(facts.from_core, facts.from_mc_version, facts.from_core_version, now, instanceId));
      requireChanged(db.prepare("UPDATE instance_migration SET state='rolled_back',updated_at_ms=? WHERE id=? AND state='switched'")
        .run(now, migrationId));
      requireChanged(db.prepare("UPDATE instance_migration_txn SET phase='rolled_back',updated_at_ms=? WHERE migration_id=? AND phase='receipt_committed'")
        .run(now, migrationId));
      requireChanged(db.prepare(`UPDATE instance_generation_postpublish_rollback SET state='complete',completed_at_ms=?
        WHERE migration_id=? AND operation_id=? AND proof_json=? AND state='moving'`).run(now, migrationId, operationId, proofJson));
    });
  } catch (error) {
    throw conflict('ROLLBACK_PUBLISHED_RECOVERY_REQUIRED', RECOVERY_MESSAGE, error?.details?.code ?? error?.code);
  }
  return { instanceId, migrationId, receiptId: proof.oldReceiptId };
}

export function verifyCompletedPostpublishRollback({ db, dataDir, row, phases, instanceId, migrationId }) {
  try {
    if (row.state !== 'complete' || row.instance_id !== instanceId || row.migration_id !== migrationId ||
        !isUuid(instanceId) || !isUuid(row.nonce)) return false;
    const proof = parseProof(row);
    const facts = currentFacts(db, instanceId, migrationId);
    if (!proof || !facts || facts.other_active ||
        (proof.stoppedRunId !== undefined
          ? readGenerationCleanStop(db, instanceId, migrationId)?.run_id !== proof.stoppedRunId
          : facts.start_attempt || facts.launch_history) ||
        facts.migration_state !== 'rolled_back' || facts.phase !== 'rolled_back' ||
        facts.migration_at !== row.completed_at_ms || facts.txn_at !== row.completed_at_ms ||
        facts.commit_nonce !== row.nonce || facts.old_receipt_id !== proof.oldReceiptId || facts.new_receipt_id !== proof.newReceiptId ||
        facts.old_status !== 'active' || facts.old_superseded_at !== null ||
        facts.new_status !== 'superseded' || facts.new_superseded_at !== row.completed_at_ms || facts.new_migration !== migrationId ||
        facts.core !== facts.from_core || facts.mc_version !== facts.from_mc_version || facts.core_version !== facts.from_core_version ||
        facts.old_core !== facts.from_core || facts.old_version !== facts.from_mc_version ||
        facts.old_path !== 'server/server.jar' || facts.new_path !== 'server/server.jar' ||
        phases.latestPhase !== 'db_committed' || phases.phases.at(-1)?.sha256 !== proof.phaseTailSha256 ||
        phases.intent.nonce !== row.nonce || phases.intent.oldReceiptId !== proof.oldReceiptId ||
        phases.intent.newReceiptId !== proof.newReceiptId) return false;
    const binding = readGenerationBindingRecord({ dataDir, instanceId, nonce: row.nonce, expectedMigrationId: migrationId,
      expectedIntentSha256: phases.intentSha256 });
    const plan = binding.record?.envelope.plan;
    if (binding.recordSha256 !== proof.bindingSha256 || plan.oldReceiptId !== proof.oldReceiptId ||
        plan.newReceiptId !== proof.newReceiptId || plan.oldArtifactSha256 !== facts.old_sha ||
        plan.oldArtifactSize !== facts.old_size || plan.newArtifactSha256 !== facts.new_sha || plan.newArtifactSize !== facts.new_size) return false;
    const config = readFirstLaunchConfigEvidence({ db, migrationId });
    if (config.payloadSha256 !== proof.configSha256) return false;
    const stored = db.prepare('SELECT payload_json,payload_sha256 FROM instance_migration_forward_evidence WHERE migration_id=?').get(migrationId);
    if (!stored || stored.payload_sha256 !== config.record.forwardEvidenceSha256) return false;
    const forward = decodeGenerationForwardEvidence(stored.payload_json, {
      expectedInstanceId: instanceId, expectedMigrationId: migrationId, expectedNonce: row.nonce,
      expectedOriginalOperationId: config.record.originalOperationId, expectedBindingSha256: proof.bindingSha256,
      expectedPhaseTailSha256: phases.phases.at(-2)?.sha256,
    });
    if (forward.digest !== stored.payload_sha256 || forward.record.java.executableSha256 !== proof.javaExecutableSha256) return false;
    const roots = paths(dataDir, instanceId, row.nonce);
    return facts.root_dir === roots.active && same(identity(roots.active), proof.oldRoot) &&
      same(identity(roots.archived), proof.newRoot) && absent(roots.old) && absent(roots.staging);
  } catch { return false; }
}
