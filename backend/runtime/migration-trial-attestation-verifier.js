// R103 private READ-ONLY bridge verifier between an existing MigrationService
// trial attestation and the stable forward preflight. It never writes DB, takes
// no lock, starts no game, and returns a sanitized attested-facts object only.
// Fixture/process-ready readiness is rejected; the existing attestation must be
// tied to the migration, txn journal, runtime snapshot, exact artifact, and an
// independent loopback port.
import { createHash } from 'node:crypto';

const SHA_RE = /^[0-9a-f]{64}$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
function fail(code, message) { const e = new Error(message); e.code = code; throw e; }
function sha(v, label) { if (typeof v !== 'string' || !SHA_RE.test(v)) fail('TRIAL_ATTESTATION_SCHEMA_INVALID', `${label} sha256 非法`); }
function uuid(v, label) { if (typeof v !== 'string' || !UUID_RE.test(v)) fail('TRIAL_ATTESTATION_SCHEMA_INVALID', `${label} UUID 非法`); }
function positiveInt(v, label) { if (!Number.isInteger(v) || v <= 0) fail('TRIAL_ATTESTATION_SCHEMA_INVALID', `${label} 必须正整数`); }
function deepFreeze(v) { if (v && typeof v === 'object') { for (const k of Object.keys(v)) deepFreeze(v[k]); if (!Object.isFrozen(v)) Object.freeze(v); } return v; }
const SNAPSHOT_TOKEN_RE = /^[A-Za-z0-9 ._+()-]{1,64}$/;
function sanitizeSnapshotToken(v) { return typeof v === 'string' && SNAPSHOT_TOKEN_RE.test(v) ? v : null; }
function sanitizeRuntimeSnapshot(snapshot) {
  // Never expose the raw producer snapshot (it contains absPath/arbitrary data).
  return Object.freeze({
    vendor: sanitizeSnapshotToken(snapshot.vendor),
    version: sanitizeSnapshotToken(snapshot.version),
    arch: sanitizeSnapshotToken(snapshot.arch),
  });
}
function validateExpected(expected) {
  if (!expected || typeof expected !== 'object' || Array.isArray(expected)) fail('TRIAL_ATTESTATION_EXPECTED_INVALID', '需要 expected object');
  const keys = ['artifactSha256', 'artifactSize', 'instanceId', 'operationId', 'runtimeId', 'port'];
  for (const k of Object.keys(expected)) if (!keys.includes(k)) fail('TRIAL_ATTESTATION_EXPECTED_INVALID', `unknown expected ${k}`);
  sha(expected.artifactSha256, 'expected.artifactSha256');
  positiveInt(expected.artifactSize, 'expected.artifactSize');
  if (expected.instanceId !== undefined) uuid(expected.instanceId, 'expected.instanceId');
  if (expected.runtimeId !== undefined) uuid(expected.runtimeId, 'expected.runtimeId');
  if (expected.operationId !== undefined && (typeof expected.operationId !== 'string' || !expected.operationId)) fail('TRIAL_ATTESTATION_EXPECTED_INVALID', 'expected.operationId 非法');
  if (expected.port !== undefined && (!Number.isInteger(expected.port) || expected.port < 40000 || expected.port > 40099)) fail('TRIAL_ATTESTATION_EXPECTED_INVALID', 'expected.port 必须 40000-40099');
  return expected;
}

export function verifyExistingTrialAttestation({ db, migrationId, expected } = {}) {
  if (!db || typeof db.prepare !== 'function') fail('TRIAL_ATTESTATION_DB_REQUIRED', '需要 SQLite db');
  uuid(migrationId, 'migrationId');
  const exp = validateExpected(expected);
  const row = db.prepare(`SELECT
      m.id AS m_id, m.instance_id AS m_instance, m.state AS m_state, m.trial_state AS m_trial_state,
      m.trial_quality AS m_trial_quality, m.trial_pid AS m_trial_pid,
      t.phase AS t_phase, t.artifact_sha256 AS t_artifact_sha, t.artifact_size AS t_artifact_size,
      t.candidate_jar_sha256 AS t_candidate_sha, t.trial_attestation_id AS t_attestation_id,
      t.java_runtime_id AS t_runtime_id, t.java_snapshot_json AS t_snapshot_json, t.operation_id AS t_operation_id,
      a.id AS a_id, a.migration_id AS a_migration, a.artifact_sha256 AS a_artifact_sha,
      a.candidate_jar_sha256 AS a_candidate_sha, a.runtime_id AS a_runtime_id,
      a.runtime_snapshot_json AS a_snapshot_json, a.port AS a_port, a.loopback AS a_loopback,
      a.ready_kind AS a_ready_kind, a.evidence_sha256 AS a_evidence_sha, a.attested_at_ms AS a_attested_at
    FROM instance_migration m
    JOIN instance_migration_txn t ON t.migration_id = m.id
    LEFT JOIN instance_migration_trial_attestation a ON a.id = t.trial_attestation_id AND a.migration_id = m.id
    WHERE m.id = ?`).get(migrationId);
  if (!row) fail('TRIAL_ATTESTATION_MIGRATION_MISSING', 'migration/txn 不存在');
  if (!row.t_attestation_id || !row.a_id) fail('TRIAL_ATTESTATION_MISSING', '不存在已绑定的 trial attestation');
  if (row.a_migration !== row.m_id) fail('TRIAL_ATTESTATION_MIGRATION_MISMATCH', 'attestation migration 不一致');
  if (row.m_state !== 'prepared') fail('TRIAL_ATTESTATION_MIGRATION_NOT_PREPARED', 'migration 必须 prepared');
  if (row.t_phase !== 'trial_attested') fail('TRIAL_ATTESTATION_TXN_PHASE_INVALID', 'txn 必须 trial_attested');
  if (row.m_trial_state !== 'passed' || row.m_trial_quality !== 'mc-ready' || row.m_trial_pid !== null) {
    fail('TRIAL_ATTESTATION_TRIAL_NOT_REAL', 'migration trial 必须是 passed/mc-ready/无 pid（拒绝 fixture/process-ready）');
  }
  if (row.a_ready_kind !== 'mc-ready') fail('TRIAL_ATTESTATION_READY_KIND_INVALID', 'ready_kind 必须 mc-ready');
  sha(row.a_evidence_sha, 'attestation.evidence_sha256');
  sha(row.a_artifact_sha, 'attestation.artifact_sha256');
  sha(row.a_candidate_sha, 'attestation.candidate_jar_sha256');
  sha(row.t_artifact_sha, 'txn.artifact_sha256');
  sha(row.t_candidate_sha, 'txn.candidate_jar_sha256');
  positiveInt(row.t_artifact_size, 'txn.artifact_size');
  if (row.a_artifact_sha !== row.a_candidate_sha || row.t_artifact_sha !== row.t_candidate_sha) fail('TRIAL_ATTESTATION_SINGLE_ARTIFACT_REQUIRED', 'artifact/candidate sha 不一致');
  if (row.a_artifact_sha !== row.t_artifact_sha) fail('TRIAL_ATTESTATION_ARTIFACT_MISMATCH', 'attestation 与 txn artifact 不一致');
  if (row.a_artifact_sha !== exp.artifactSha256) fail('TRIAL_ATTESTATION_EXPECTED_ARTIFACT_MISMATCH', 'artifact sha 与 expected 不一致');
  if (row.t_artifact_size !== exp.artifactSize) fail('TRIAL_ATTESTATION_EXPECTED_SIZE_MISMATCH', 'artifact size 与 expected 不一致');
  if (exp.instanceId !== undefined && row.m_instance !== exp.instanceId) fail('TRIAL_ATTESTATION_INSTANCE_MISMATCH', 'instance 与 expected 不一致');
  if (exp.operationId !== undefined && row.t_operation_id !== exp.operationId) fail('TRIAL_ATTESTATION_OPERATION_MISMATCH', 'operation 与 expected 不一致');
  if (typeof row.t_operation_id !== 'string' || !row.t_operation_id) fail('TRIAL_ATTESTATION_OPERATION_MISSING', 'txn operation_id 缺失');
  if (typeof row.t_runtime_id !== 'string' || !row.t_runtime_id || row.a_runtime_id !== row.t_runtime_id) fail('TRIAL_ATTESTATION_RUNTIME_MISMATCH', 'runtime id 不一致');
  if (exp.runtimeId !== undefined && row.t_runtime_id !== exp.runtimeId) fail('TRIAL_ATTESTATION_EXPECTED_RUNTIME_MISMATCH', 'runtime id 与 expected 不一致');
  if (typeof row.t_snapshot_json !== 'string' || typeof row.a_snapshot_json !== 'string' || row.a_snapshot_json !== row.t_snapshot_json) {
    fail('TRIAL_ATTESTATION_SNAPSHOT_MISMATCH', 'attestation runtime snapshot 与 txn 不一致');
  }
  let snapshot;
  try { snapshot = JSON.parse(row.a_snapshot_json); } catch { fail('TRIAL_ATTESTATION_SNAPSHOT_INVALID', 'runtime snapshot 非 JSON'); }
  if (!snapshot || typeof snapshot !== 'object' || Array.isArray(snapshot)) fail('TRIAL_ATTESTATION_SNAPSHOT_INVALID', 'runtime snapshot 必须 object');
  if (!Number.isInteger(row.a_port) || row.a_port < 40000 || row.a_port > 40099) fail('TRIAL_ATTESTATION_PORT_INVALID', 'port 必须 40000-40099');
  if (row.a_loopback !== 1) fail('TRIAL_ATTESTATION_LOOPBACK_INVALID', 'loopback 必须 true');
  if (exp.port !== undefined && row.a_port !== exp.port) fail('TRIAL_ATTESTATION_EXPECTED_PORT_MISMATCH', 'port 与 expected 不一致');
  positiveInt(row.a_attested_at, 'attestation.attested_at_ms');
  const snapshotSha256 = createHash('sha256').update(row.a_snapshot_json).digest('hex');
  const runtimeSnapshotDigest = `sha256:${snapshotSha256}`;
  const runtime = sanitizeRuntimeSnapshot(snapshot);
  return deepFreeze({
    schemaVersion: 1,
    status: 'trial_attestation_verified',
    migrationId: row.m_id, instanceId: row.m_instance, attestationId: row.a_id,
    operationId: row.t_operation_id,
    artifactSha256: row.a_artifact_sha, artifactSize: row.t_artifact_size,
    runtimeId: row.t_runtime_id, runtimeSnapshotDigest, runtime,
    port: row.a_port, loopback: true, readyKind: row.a_ready_kind,
    trialState: row.m_trial_state, trialQuality: row.m_trial_quality, txnPhase: row.t_phase,
    attestedAtMs: row.a_attested_at, evidenceSha256: row.a_evidence_sha,
    noWrites: true,
    authorization: false, publicationAuthorized: false, startAuthorized: false, automaticRecovery: false,
  });
}
