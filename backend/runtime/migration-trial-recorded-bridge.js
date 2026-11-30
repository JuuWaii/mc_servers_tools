// R105 private nominal bridge: record a live same-process trial through the
// hardened fixed-service broker + existing recorder, then assert the recorded
// receipt by re-reading SQL through R103 on every assertion.
// No HTTP/publish/startup; proof is WeakMap-only and carries no lease token.
import {createHash} from 'node:crypto';
import { MigrationTrialEvidenceBroker } from './migration-trial-evidence-broker.js';
import { MigrationTrialAttestation } from './migration-trial-attestation.js';
import { verifyExistingTrialAttestation } from './migration-trial-attestation-verifier.js';

const PROOFS = new WeakMap();
const SHA_RE = /^[0-9a-f]{64}$/;
const LOCK_PURPOSES = new Set(['core-write', 'migration']);
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const GENERATION_DOMAIN = 'mc001:trial-generation:v1';
function fail(code, message) { const e = new Error(message); e.code = code; throw e; }
function exact(obj, keys, label) {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) fail('TRIAL_RECORD_BRIDGE_SCHEMA_INVALID', `${label} 必须 object`);
  const actual = Object.keys(obj).sort(); const expected = [...keys].sort();
  if (JSON.stringify(actual) !== JSON.stringify(expected)) fail('TRIAL_RECORD_BRIDGE_SCHEMA_INVALID', `${label} keys 非 exact`);
}
function deepFreeze(v) { if (v && typeof v === 'object') { for (const k of Object.keys(v)) deepFreeze(v[k]); if (!Object.isFrozen(v)) Object.freeze(v); } return v; }
function validateGeneration(generation) {
  if (!generation || typeof generation !== 'object' || Array.isArray(generation)) fail('TRIAL_RECORD_BRIDGE_GENERATION_INVALID', 'generation 必须 object');
  // Producer may include non-proof fields (e.g. path) for capture; carry only
  // the exact selected proof fields and never expose producer paths.
  if (typeof generation.nonce !== 'string' || !UUID_RE.test(generation.nonce)) fail('TRIAL_RECORD_BRIDGE_GENERATION_INVALID', 'generation.nonce 非法');
  if (!SHA_RE.test(String(generation.contentDigest ?? '')) || !SHA_RE.test(String(generation.identityDigest ?? ''))) fail('TRIAL_RECORD_BRIDGE_GENERATION_INVALID', 'generation digests 非法');
  return deepFreeze({ nonce: generation.nonce, contentDigest: generation.contentDigest, identityDigest: generation.identityDigest });
}
function generationDigest(generation) { return createHash('sha256').update(GENERATION_DOMAIN).update('\0').update(JSON.stringify(generation)).digest('hex'); }
function validateAssertInput(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) fail('TRIAL_RECORD_BRIDGE_SCHEMA_INVALID', 'assert input 必须 object');
  const required = ['db', 'locks', 'lockToken', 'migrationId', 'instanceId', 'operationId', 'artifactSha256', 'artifactSize', 'runtimeId'];
  const allowed = [...required, 'generation'];
  for (const k of Object.keys(input)) if (!allowed.includes(k)) fail('TRIAL_RECORD_BRIDGE_SCHEMA_INVALID', `unknown assert input ${k}`);
  for (const k of required) if (!(k in input)) fail('TRIAL_RECORD_BRIDGE_SCHEMA_INVALID', `assert input 缺 ${k}`);
  if (input.generation !== undefined) validateGeneration(input.generation);
  return input;
}
function assertLease(locks, instanceId, lockToken, operationId, phase) {
  if (!locks || typeof locks.assertOwned !== 'function' || typeof lockToken !== 'string' || !lockToken) fail('TRIAL_RECORD_BRIDGE_LOCK_REQUIRED', '需要 live locks/lockToken');
  let details;
  try { details = locks.assertOwned(instanceId, lockToken); } catch { fail('TRIAL_RECORD_BRIDGE_LOCK_LOST', `${phase} lease 不可用`); }
  if (!details || details.holderOperationId !== operationId || !LOCK_PURPOSES.has(details.holderPurpose)) fail('TRIAL_RECORD_BRIDGE_LOCK_MISMATCH', `${phase} lease holder/operation 不一致`);
}

export async function recordObservedMigrationTrial(input = {}) {
  exact(input, ['migrationService', 'db', 'locks', 'lockToken', 'migrationId', 'evidenceId'], 'record input');
  const {migrationService,db,locks,lockToken,migrationId,evidenceId}=input;
  if (!db || typeof db.prepare !== 'function') fail('TRIAL_RECORD_BRIDGE_DB_REQUIRED', '需要 SQLite db');
  if (typeof migrationId !== 'string' || !migrationId) fail('TRIAL_RECORD_BRIDGE_MIGRATION_REQUIRED', 'migrationId 必填');
  if (typeof evidenceId !== 'string' || !evidenceId) fail('TRIAL_RECORD_BRIDGE_EVIDENCE_REQUIRED', 'evidenceId 必填');
  if(migrationService?.db!==db||migrationService?.locks!==locks)fail('TRIAL_RECORD_BRIDGE_LEASE_REFERENCE_MISMATCH','必须使用观察服务的原 DB 和租约管理器');
  const broker = new MigrationTrialEvidenceBroker({ migrationService });
  const captured = await broker.captureTrialEvidence({ migrationId });
  if (captured.evidenceId !== evidenceId) fail('TRIAL_RECORD_BRIDGE_EVIDENCE_MISMATCH', 'evidenceId 与 fixed service 实际捕获不一致');
  let resolvedEvidence = null;
  const resolver = (id) => { const e = broker.resolve(id); resolvedEvidence = e; return e; };
  const recorder = new MigrationTrialAttestation({ db, locks, resolveTrialEvidence: resolver });
  const result = await recorder.record({ migrationId, evidenceId, lockToken });
  const evidence = resolvedEvidence;
  if (!evidence) fail('TRIAL_RECORD_BRIDGE_EVIDENCE_NOT_CONSUMED', 'recorder 未消费 fixed evidence');
  const generation = evidence.generation === undefined || evidence.generation === null ? null : validateGeneration(evidence.generation);
  const generationSha256 = generation === null ? null : generationDigest(generation);
  assertLease(locks, evidence.instanceId, lockToken, evidence.operationId, 'record-after');
  const proof = Object.freeze({});
  PROOFS.set(proof, Object.freeze({
    db, locks, lockToken, migrationId,
    instanceId: evidence.instanceId, operationId: evidence.operationId,
    artifactSha256: evidence.candidate.sha256, artifactSize: evidence.candidate.size,
    runtimeId: evidence.runtime.runtimeId, evidenceId,
    attestationId: result.attestationId,
    generation, generationSha256,port:evidence.port.port,evidenceSha256:evidence.evidenceSha256,
    runtimeSnapshotJson:JSON.stringify(evidence.runtime.snapshot),runtimeExecutableSha256:evidence.runtime.snapshot.runtimeSha256,
    attestedAtMs:evidence.readiness.observedAtMs,
  }));
  return proof;
}

export function assertObservedMigrationTrialReceipt(proof, input = {}) {
  const facts = PROOFS.get(proof);
  if (!facts) fail('TRIAL_RECORD_BRIDGE_PROOF_INVALID', 'proof 不是本模块 minted 对象');
  validateAssertInput(input);
  const { db, locks, lockToken, migrationId, instanceId, operationId, artifactSha256, artifactSize, runtimeId } = input;
  if (db !== facts.db || locks !== facts.locks || lockToken !== facts.lockToken) fail('TRIAL_RECORD_BRIDGE_LEASE_REFERENCE_MISMATCH', 'db/locks/token 必须 same original reference');
  if (migrationId !== facts.migrationId || instanceId !== facts.instanceId || operationId !== facts.operationId) fail('TRIAL_RECORD_BRIDGE_EXPECTED_MISMATCH', 'migration/instance/operation 不一致');
  if (!SHA_RE.test(String(artifactSha256 ?? '')) || artifactSha256 !== facts.artifactSha256) fail('TRIAL_RECORD_BRIDGE_ARTIFACT_MISMATCH', 'artifact sha 不一致');
  if (artifactSize !== facts.artifactSize) fail('TRIAL_RECORD_BRIDGE_ARTIFACT_SIZE_MISMATCH', 'artifact size 不一致');
  if (runtimeId !== facts.runtimeId) fail('TRIAL_RECORD_BRIDGE_RUNTIME_MISMATCH', 'runtime id 不一致');
  if (input.generation !== undefined) {
    if (facts.generation === null) fail('TRIAL_RECORD_BRIDGE_GENERATION_MISSING', 'proof 无 producer generation');
    if (JSON.stringify(input.generation) !== JSON.stringify(facts.generation)) fail('TRIAL_RECORD_BRIDGE_GENERATION_MISMATCH', 'generation 与 proof 不一致');
  }
  assertLease(locks, instanceId, lockToken, operationId, 'assert-before');

  // Every assertion re-reads SQL through R103; recorded result alone is not proof.
  const reread = verifyExistingTrialAttestation({ db, migrationId, expected: { instanceId, operationId, artifactSha256, artifactSize } });
  if (reread.runtimeId !== runtimeId) fail('TRIAL_RECORD_BRIDGE_RUNTIME_MISMATCH', 'R103 runtime id 不一致');
  const snapshotDigest='sha256:'+createHash('sha256').update(facts.runtimeSnapshotJson).digest('hex');
  if (reread.attestationId!==facts.attestationId||reread.evidenceSha256!==facts.evidenceSha256||reread.port!==facts.port||reread.attestedAtMs!==facts.attestedAtMs||reread.runtimeSnapshotDigest!==snapshotDigest) fail('TRIAL_RECORD_BRIDGE_REREAD_MISMATCH','记录与同进程观察不一致');
  assertLease(locks, instanceId, lockToken, operationId, 'assert-after');
  return deepFreeze({
    schemaVersion: 1,
    status: 'observed_migration_trial_receipt_verified',
    verified: true,
    migrationId, instanceId, operationId,
    attestationId: reread.attestationId,
    artifactSha256, artifactSize, runtimeId: reread.runtimeId,
    runtimeSnapshotDigest: reread.runtimeSnapshotDigest,runtimeExecutableSha256:facts.runtimeExecutableSha256,
    runtime: reread.runtime,
    port: reread.port, loopback: reread.loopback, readyKind: reread.readyKind,
    trialState: reread.trialState, trialQuality: reread.trialQuality, txnPhase: reread.txnPhase,
    attestedAtMs: reread.attestedAtMs, evidenceSha256: reread.evidenceSha256,
    generation: facts.generation, generationSha256: facts.generationSha256,
    noWrites: true, snapshotOnly: true,
    authorization: false, publicationAuthorized: false, startAuthorized: false, automaticRecovery: false,
  });
}
