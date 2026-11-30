// Round47 test-only backup/plan continuation on a live Round46 candidate state.
// It uses the SAME verified observation object for attestation and backup
// resolver; no persistent seed, no handcrafted evidence, no publish/switch.
import { createHash } from 'node:crypto';
import { MigrationBackupPrepare } from '../../backend/runtime/migration-backup-prepare.js';
import { MigrationBackupVerifier } from '../../backend/runtime/migration-backup-verifier.js';
import { MigrationPublicationPlanner } from '../../backend/runtime/migration-publication-plan.js';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const SHA_RE = /^[0-9a-f]{64}$/;
function fail(code, message) { throw Object.assign(new Error(message), { code }); }

function assertSameObservation(state, evidence) {
  if (!evidence || typeof evidence !== 'object') fail('ROUND47_EVIDENCE_REQUIRED', '需要 Round46 observer evidence');
  if (typeof evidence.evidenceId !== 'string' || !evidence.evidenceId) fail('ROUND47_EVIDENCE_ID', 'evidenceId 缺失');
  if (evidence.migrationId !== state.migrationId || evidence.instanceId !== state.instanceId) fail('ROUND47_EVIDENCE_TARGET', 'evidence 不属于当前 migration/instance');
  if (evidence.operationId !== state.operationId) fail('ROUND47_EVIDENCE_OPERATION', 'evidence operationId 与 state 不一致');
  if (!SHA_RE.test(String(evidence.evidenceSha256 ?? ''))) fail('ROUND47_EVIDENCE_SHA', 'evidenceSha256 非法');
  const c = evidence.candidate;
  if (!c || c.cwdId !== state.migrationId || c.sha256 !== state.candidateSha256 || c.size !== state.candidateSize || c.fileSha256 !== state.candidateSha256) {
    fail('ROUND47_EVIDENCE_CANDIDATE', 'candidate evidence 与冻结 state 不一致');
  }
  const rt = evidence.runtime;
  if (!rt || rt.runtimeId !== state.runtimeId || JSON.stringify(rt.snapshot) !== JSON.stringify(state.runtimeSnapshot)) {
    fail('ROUND47_EVIDENCE_RUNTIME', 'runtime evidence 与 txn snapshot 不一致');
  }
  if (evidence.oldReceiptId !== state.oldReceiptId
    || String(evidence.oldJarSha256) !== String(state.oldReceipt?.artifactSha256)
    || evidence.oldJarSize !== state.oldReceipt?.artifactSize) {
    fail('ROUND47_EVIDENCE_OLD_RECEIPT', 'old receipt/artifact digest 与 state 不一致');
  }
  const p = evidence.process;
  if (!p || p.cwdOwned !== true || p.cwdId !== state.migrationId || !Number.isInteger(p.pid) || p.pid <= 0
    || typeof p.runId !== 'string' || !p.runId || typeof p.bootId !== 'string' || !p.bootId) {
    fail('ROUND47_EVIDENCE_PROCESS', 'process cwd/identity evidence 不完整');
  }
  if (!evidence.port || evidence.port.loopback !== true || !Number.isInteger(evidence.port.port)
    || evidence.port.port < 40000 || evidence.port.port > 40099 || typeof evidence.port.id !== 'string') {
    fail('ROUND47_EVIDENCE_PORT', 'candidate port evidence 不是 40000-40099 loopback');
  }
  if (!evidence.readiness || evidence.readiness.kind !== 'mc-ready' || evidence.readiness.source !== 'server-stdout'
    || evidence.readiness.levelReady !== true || !Number.isInteger(evidence.readiness.observedAtMs)) {
    fail('ROUND47_EVIDENCE_READY', 'readiness 不是真实 server-stdout mc-ready');
  }
}

export async function runBackupPlan(state, evidence) {
  if (!state || typeof state.attest !== 'function' || typeof state.lockToken !== 'string') fail('ROUND47_STATE_REQUIRED', '需要 active Round46 state');
  assertSameObservation(state, evidence);
  const {evidenceSha256,...payload}=evidence;
  if (createHash('sha256').update(JSON.stringify(payload)).digest('hex') !== evidenceSha256) fail('ROUND47_EVIDENCE_DIGEST', 'in-memory observation digest mismatch');
  const attestation = await state.attest(evidence);
  // BackupPrepare's observer port reads a flat projection; it comes from the
  // same in-memory run, not a new proof or the redacted archive JSON.
  const backupEvidence=Object.freeze({...evidence,observedAtMs:evidence.readiness.observedAtMs,
    candidateSha256:evidence.candidate.sha256,candidateSize:evidence.candidate.size});
  const resolver = async (id) => id === evidence.evidenceId ? backupEvidence : null;
  const backup = new MigrationBackupPrepare({
    db: state.db, instances: state.instances, receipts: state.receipts, locks: state.locks, dataDir: state.dir,
    resolveTrialEvidence: resolver,
  });
  const backupResult = await backup.prepare({ migrationId: state.migrationId, lockToken: state.lockToken });
  const verifier = new MigrationBackupVerifier({ db: state.db, instances: state.instances, receipts: state.receipts, locks: state.locks, dataDir: state.dir });
  const planner = new MigrationPublicationPlanner({ db: state.db, instances: state.instances, receipts: state.receipts, locks: state.locks, dataDir: state.dir, verifier });
  const plan = await planner.plan({ migrationId: state.migrationId, lockToken: state.lockToken });
  if (plan.status !== 'planned' || plan.migrationId !== state.migrationId) fail('ROUND47_PLAN_INVALID', 'planner 输出不合法');
  const txn = state.db.prepare('SELECT phase,backup_dir,backup_manifest_json FROM instance_migration_txn WHERE migration_id=?').get(state.migrationId);
  if (txn.phase !== 'backup_ready' || !txn.backup_dir || !txn.backup_manifest_json) fail('ROUND47_BACKUP_NOT_READY', 'txn 未到 backup_ready');
  return {
    status: 'backup_plan_ready',
    migrationId: state.migrationId,
    instanceId: state.instanceId,
    attestation,
    backup: {
      status: backupResult.status, backupId: backupResult.backupId,
      oldJarSha256: backupResult.oldJarSha256, oldJarSize: backupResult.oldJarSize,
      candidateSha256: backupResult.candidateSha256, candidateSize: backupResult.candidateSize,
      manifestSha256: backupResult.manifestSha256, oldReceiptId: backupResult.oldReceiptId,
    },
    plan: {
      status: plan.status, migrationId: plan.migrationId, instanceId: plan.instanceId,
      from: plan.from, to: plan.to, digests: plan.digests, steps: plan.steps,
    },
    txnPhase: txn.phase,
    published: false,
    switched: false,
    receiptCommitted: false,
  };
}
