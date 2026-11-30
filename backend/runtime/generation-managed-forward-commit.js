// R99 fixed private forward CAS DB commit. It accepts ONLY a nominal preflight
// proof minted by the lead's generation-forward-preflight assert, executes the
// fixed 5-step one-active-receipt transition inside BEGIN IMMEDIATE (no await),
// and never consumes the startup gate, deploys, or starts anything.
import fs from 'node:fs';
import path from 'node:path';
import { assertVerifiedManagedForwardPreflight, readVerifiedForwardJavaExecutableSha256 } from './generation-forward-preflight.js';
import {buildGenerationForwardEvidence,encodeGenerationForwardEvidence} from './generation-forward-evidence-codec.js';
import {assertObservedMigrationTrialReceipt} from './migration-trial-recorded-bridge.js';

const SHA_RE = /^[0-9a-f]{64}$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const LOCK_PURPOSES = new Set(['core-write', 'migration']);
const PROVIDERS = new Set(['mojang', 'paper', 'folia', 'purpur', 'fabric', 'forge', 'neoforge']);
const SUPPORTED_CORES = new Set(['vanilla', 'paper', 'purpur']);
const SUPPORTED_TARGET_VERSIONS = new Set(['1.21.4', '1.21.5']);
const SOURCE_TO_CORE = { mojang: 'vanilla', paper: 'paper', folia: 'folia', purpur: 'purpur', fabric: 'fabric', forge: 'forge', neoforge: 'neoforge' };
const OFFICIAL_HOSTS = { mojang: ['piston-data.mojang.com','piston-meta.mojang.com'], paper: ['fill-data.papermc.io','fill.papermc.io'], folia: ['fill-data.papermc.io','fill.papermc.io'], purpur: ['api.purpurmc.org','purpurmc.org','cdn.purpurmc.org'], fabric: ['meta.fabricmc.net','maven.fabricmc.net'], forge: ['files.minecraftforge.net','maven.minecraftforge.net'], neoforge: ['maven.neoforged.net'] };
function fail(code, message) { const e = new Error(message); e.code = code; throw e; }
function exact(obj, keys, label) { if (!obj || typeof obj !== 'object' || Array.isArray(obj)) fail('FORWARD_COMMIT_SCHEMA_INVALID', `${label} 必须是 object`); for (const k of Object.keys(obj)) if (!keys.includes(k)) fail('FORWARD_COMMIT_SCHEMA_INVALID', `${label} 未知字段 ${k}`); for (const k of keys) if (!(k in obj)) fail('FORWARD_COMMIT_SCHEMA_INVALID', `${label} 缺字段 ${k}`); }
function uuid(v, label) { if (typeof v !== 'string' || !UUID_RE.test(v)) fail('FORWARD_COMMIT_SCHEMA_INVALID', `${label} UUID 非法`); }
function sha(v, label) { if (typeof v !== 'string' || !SHA_RE.test(v)) fail('FORWARD_COMMIT_SCHEMA_INVALID', `${label} sha256 非法`); }
function positiveInt(v, label) { if (!Number.isInteger(v) || v <= 0) fail('FORWARD_COMMIT_SCHEMA_INVALID', `${label} 必须正整数`); }
function assertLease(locks, instanceId, token, lock, phase) {
  if (!locks || typeof locks.assertOwned !== 'function') fail('FORWARD_COMMIT_LOCK_REQUIRED', '需要 live locks');
  let details; try { details = locks.assertOwned(instanceId, token, { purpose: lock.purpose }); } catch { fail('FORWARD_COMMIT_LOCK_LOST', `${phase} lease 丢失`); }
  if (!details || details.holderPurpose !== lock.purpose || details.holderOperationId !== lock.operationId) fail('FORWARD_COMMIT_LOCK_MISMATCH', `${phase} lease operation/purpose 不匹配`);
}
function javaCompatibility(facts, target) {
  exact(facts, ['bindingId', 'runtimeId', 'major', 'version', 'vendor', 'arch'], 'proof.java');
  uuid(facts.bindingId, 'java.bindingId'); uuid(facts.runtimeId, 'java.runtimeId');
  if (!Number.isInteger(facts.major) || typeof facts.version !== 'string' || typeof facts.vendor !== 'string' || typeof facts.arch !== 'string') fail('JAVA_PREFLIGHT_UNVERIFIED', 'java facts 不完整');
  if (!SUPPORTED_TARGET_VERSIONS.has(target.version)) fail('JAVA_PREFLIGHT_VERSION_UNSUPPORTED', 'target version 不在 pinned 支持范围');
  if (facts.major !== 21 || facts.arch !== 'arm64') fail('JAVA_PREFLIGHT_UNVERIFIED', '仅允许 pinned arm64 Java21');
  return facts;
}
function assertTrialProof(trialProof, { db, locks, lockToken, stable, facts, target, java, lock }) {
  try {
    return assertObservedMigrationTrialReceipt(trialProof, {
      db, locks, lockToken, migrationId: stable.migrationId, instanceId: facts.instanceId,
      operationId: lock.operationId, artifactSha256: target.artifactSha256,
      artifactSize: target.artifactSize, runtimeId: java.runtimeId,
      generation:{nonce:facts.nonce,contentDigest:facts.active.contentDigest,identityDigest:facts.active.identityDigest},
    });
  } catch (e) { if (e?.code) throw e; fail('FORWARD_COMMIT_TRIAL_PROOF_INVALID', 'trial receipt proof 校验失败'); }
}

export function commitManagedForwardPublicationDb({ db, proof, trialProof, locks, lockToken, lock } = {}) {
  if (!db || typeof db.prepare !== 'function' || typeof db.exec !== 'function') fail('FORWARD_COMMIT_DB_REQUIRED', '需要 SQLite db');
  if (!trialProof || typeof trialProof !== 'object') fail('FORWARD_COMMIT_TRIAL_PROOF_REQUIRED', 'forward commit 需要 trusted trial receipt proof');
  exact(lock, ['operationId', 'purpose'], 'lock'); uuid(lock.operationId, 'lock.operationId'); if (!LOCK_PURPOSES.has(lock.purpose)) fail('FORWARD_COMMIT_LOCK_FACTS_INVALID', 'lock purpose 非法');
  let facts; try { facts = assertVerifiedManagedForwardPreflight(proof, { locks, lockToken }); } catch (e) { if (e?.code) throw e; fail('FORWARD_COMMIT_PROOF_INVALID', 'preflight proof 校验失败'); }
  if (facts.verified !== true || facts.nominalProof !== true) fail('FORWARD_COMMIT_PROOF_INVALID', 'proof 非 nominal');
  if (facts.lockPurpose !== lock.purpose || facts.terminalOperationId !== lock.operationId) fail('FORWARD_COMMIT_LOCK_BINDING_MISMATCH', 'proof lock 不匹配');
  const plan = facts.plan; if (!plan || plan.planOnly !== true || plan.gateBypass !== false) fail('FORWARD_COMMIT_PROOF_INVALID', 'proof.plan 非法');
  const stable = plan.stableIds; const target = plan.target;
  if (!stable || stable.instanceId !== facts.instanceId || stable.migrationId !== facts.migrationId) fail('FORWARD_COMMIT_PROOF_INVALID', 'stable IDs 不匹配');
  uuid(stable.instanceId, 'stable.instanceId'); uuid(stable.migrationId, 'stable.migrationId'); uuid(stable.oldReceiptId, 'stable.oldReceiptId'); uuid(stable.newReceiptId, 'stable.newReceiptId'); uuid(stable.commitNonce, 'stable.commitNonce');
  sha(stable.oldArtifactSha256, 'stable.oldArtifactSha256'); positiveInt(stable.oldArtifactSize, 'stable.oldArtifactSize');
  if (!target || !PROVIDERS.has(target.provider)) fail('FORWARD_COMMIT_TARGET_INVALID', 'target provider 非法');
  if (SOURCE_TO_CORE[target.provider] !== target.core || !SUPPORTED_CORES.has(target.core)) fail('FORWARD_COMMIT_TARGET_INVALID', 'provider/target core 不匹配或不支持');
  if (!SUPPORTED_TARGET_VERSIONS.has(target.version)) fail('JAVA_PREFLIGHT_VERSION_UNSUPPORTED', 'target version 不支持');
  if (target.artifactPathRelative !== 'server/server.jar') fail('FORWARD_COMMIT_TARGET_INVALID', 'target artifact path 非受管');
  sha(target.artifactSha256, 'target.artifactSha256'); positiveInt(target.artifactSize, 'target.artifactSize');
  if (typeof target.sourceUrl !== 'string' || typeof target.coreVersion !== 'string') fail('FORWARD_COMMIT_TARGET_INVALID', 'target source/coreVersion 缺失');
  const java = javaCompatibility(facts.java, target);
  assertTrialProof(trialProof, { db, locks, lockToken, stable, facts, target, java, lock });
  assertLease(locks, facts.instanceId, lockToken, lock, 'before');
  const dbPath = path.join(facts.dataDir, 'data', 'mc001.sqlite');
  const main = db.prepare('PRAGMA database_list').all().find((r) => r.name === 'main');
  if (!main?.file || fs.realpathSync(main.file) !== dbPath) fail('FORWARD_COMMIT_DB_IDENTITY_MISMATCH', 'physical main DB 不是 prepare dataDir 下的 canonical db');
  const dbSt = fs.lstatSync(dbPath);
  if (!dbSt.isFile() || dbSt.isSymbolicLink() || dbSt.nlink !== 1 || fs.realpathSync(dbPath) !== dbPath) fail('FORWARD_COMMIT_DB_IDENTITY_MISMATCH', 'DB 文件不安全');
  const now = Date.now();
  db.exec('BEGIN IMMEDIATE');
  try {
    const row = db.prepare(`SELECT i.id AS i_id,i.state AS i_state,i.deleted_at_ms AS i_deleted,i.core AS i_core,i.mc_version AS i_version,i.java_binding_id AS i_java,i.loader AS i_loader,i.loader_version AS i_loader_version,
        m.id AS m_id,m.instance_id AS m_instance,m.state AS m_state,m.from_core AS m_from_core,m.from_mc_version AS m_from_version,m.to_core AS m_to_core,m.to_mc_version AS m_to_version,m.to_core_version AS m_to_core_version,
        t.phase AS t_phase,t.commit_nonce AS t_nonce,t.operation_id AS t_op,t.provider AS t_provider,t.target_core AS t_target_core,t.target_version AS t_target_version,t.artifact_sha256 AS t_sha,t.artifact_size AS t_size,t.artifact_source_url AS t_url,t.candidate_jar_sha256 AS t_candidate_sha,t.old_receipt_id AS t_old,t.new_receipt_id AS t_new,t.java_runtime_id AS t_java,
        ar.id AS ar_id,ar.artifact_sha256 AS ar_sha,ar.artifact_size AS ar_size,ar.artifact_path_relative AS ar_path,ar.status AS ar_status,
        pr.id AS pr_id,
        EXISTS(SELECT 1 FROM instance_process p WHERE p.instance_id=i.id) AS process_present,
        (SELECT count(*) FROM instance_core_receipt x WHERE x.instance_id=i.id AND x.status='active') AS active_count
      FROM instance i
      LEFT JOIN instance_migration m ON m.id=? AND m.instance_id=i.id
      LEFT JOIN instance_migration_txn t ON t.migration_id=m.id
      LEFT JOIN instance_core_receipt ar ON ar.instance_id=i.id AND ar.status='active'
      LEFT JOIN instance_core_receipt pr ON pr.id=t.new_receipt_id
      WHERE i.id=?`).get(stable.migrationId, facts.instanceId);
    if (!row?.i_id || row.i_deleted !== null || row.i_state !== 'stopped' || row.process_present !== 0) fail('FORWARD_COMMIT_INSTANCE_NOT_STOPPED', 'instance 必须 stopped/no-process');
    if (row.i_loader !== null || row.i_loader_version !== null) fail('FORWARD_COMMIT_LOADER_PRESENT', '不支持 loader 配置');
    if (row.i_java !== java.bindingId) fail('JAVA_PREFLIGHT_UNVERIFIED', 'instance.java_binding_id 与 proof 不一致');
    if (!SUPPORTED_CORES.has(row.i_core) || !SUPPORTED_CORES.has(row.m_to_core)) fail('FORWARD_COMMIT_TARGET_INVALID', 'core 不在支持集合');
    if (row.active_count !== 1) fail('FORWARD_COMMIT_ACTIVE_COUNT_INVALID', '必须 exactly one active receipt');
    if (!row.m_id || row.m_instance !== facts.instanceId || row.m_state !== 'prepared') fail('FORWARD_COMMIT_MIGRATION_NOT_PREPARED', 'migration 必须 prepared');
    if (row.t_phase !== 'trial_attested' || row.t_nonce !== null) fail('FORWARD_COMMIT_TXN_NOT_PRECOMMIT', 'txn 必须 trial_attested/no nonce');
    if (row.t_op !== lock.operationId || row.t_old !== stable.oldReceiptId || row.t_new !== stable.newReceiptId) fail('FORWARD_COMMIT_TXN_BINDING_MISMATCH', 'operation/receipt IDs 不匹配');
    if (row.i_core !== row.m_from_core || row.i_version !== row.m_from_version) fail('FORWARD_COMMIT_INSTANCE_SOURCE_MISMATCH', 'instance from metadata 不匹配');
    if (row.t_target_core !== row.m_to_core || row.t_target_version !== row.m_to_version || row.m_to_core !== target.core || row.m_to_version !== target.version || row.m_to_core_version !== target.coreVersion) fail('FORWARD_COMMIT_TARGET_MISMATCH', 'target metadata 不匹配');
    if (row.t_provider !== target.provider || SOURCE_TO_CORE[row.t_provider] !== target.core) fail('FORWARD_COMMIT_PROVIDER_MISMATCH', 'provider 不匹配');
    if (row.t_url !== target.sourceUrl) fail('FORWARD_COMMIT_TARGET_MISMATCH', 'target source metadata 不匹配');
    if (row.t_sha !== target.artifactSha256 || row.t_candidate_sha !== target.artifactSha256 || row.t_size !== target.artifactSize) fail('FORWARD_COMMIT_CANDIDATE_ARTIFACT_MISMATCH', 'candidate artifact 不匹配');
    if (!row.ar_id || row.ar_status !== 'active' || row.ar_id !== stable.oldReceiptId || row.ar_sha !== stable.oldArtifactSha256 || row.ar_size !== stable.oldArtifactSize) fail('FORWARD_COMMIT_OLD_ACTIVE_MISMATCH', 'old active receipt 不匹配');
    if (row.ar_path !== 'server/server.jar') fail('FORWARD_COMMIT_OLD_RECEIPT_PATH_INVALID', 'old receipt path 非法');
    if (row.pr_id) fail('FORWARD_COMMIT_PROPOSED_RECEIPT_PRESENT', 'new receipt 必须 absent');
    assertJavaDb(db, facts.instanceId, java, row.t_java);
    let src; try { src = new URL(row.t_url); } catch { src = null; }
    if (!src || src.protocol !== 'https:' || src.username || src.password || src.hash || (src.port && src.port !== '443') || !OFFICIAL_HOSTS[target.provider]?.includes(src.hostname)) fail('FORWARD_COMMIT_SOURCE_URL_INVALID', 'source URL 必须 provider 官方 https');
    assertNoAdverseMigrations(db, facts.instanceId, stable.migrationId);
    // Re-assert the trusted trial receipt inside BEGIN IMMEDIATE, immediately before writes.
    const trialReceipt=assertTrialProof(trialProof, { db, locks, lockToken, stable, facts, target, java, lock });
    if(trialReceipt.runtimeExecutableSha256!==readVerifiedForwardJavaExecutableSha256(proof,{locks,lockToken}))fail('FORWARD_COMMIT_TRIAL_JAVA_MISMATCH','trial and publication use different Java launcher bytes');
    // Fixed 5 CAS steps.
    let c = db.prepare(`UPDATE instance_migration SET state='switched',updated_at_ms=? WHERE id=? AND instance_id=? AND state='prepared'`).run(now, stable.migrationId, facts.instanceId);
    if (c.changes !== 1) fail('FORWARD_COMMIT_MIGRATION_CAS_FAILED', 'migration CAS 失败');
    c = db.prepare(`UPDATE instance_migration_txn SET phase='receipt_committed',new_receipt_id=?,commit_nonce=?,updated_at_ms=? WHERE migration_id=? AND phase='trial_attested' AND commit_nonce IS NULL`).run(stable.newReceiptId, stable.commitNonce, now, stable.migrationId);
    if (c.changes !== 1) fail('FORWARD_COMMIT_TXN_CAS_FAILED', 'txn CAS 失败');
    c = db.prepare(`UPDATE instance_core_receipt SET status='superseded',superseded_at_ms=? WHERE id=? AND instance_id=? AND status='active'`).run(now, stable.oldReceiptId, facts.instanceId);
    if (c.changes !== 1) fail('FORWARD_COMMIT_OLD_RECEIPT_CAS_FAILED', 'old receipt CAS 失败');
    c = db.prepare(`INSERT INTO instance_core_receipt
      (id,instance_id,receipt_version,provider,instance_core,game_version,artifact_sha256,artifact_sha1,artifact_size,artifact_path_relative,artifact_source_url,installer_version,install_operation_id,launch_flags_json,status,migration_id,created_at_ms,superseded_at_ms)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,NULL)`).run(
      stable.newReceiptId, facts.instanceId, 1, target.provider, target.core, target.version, target.artifactSha256, null, target.artifactSize, 'server/server.jar', target.sourceUrl, 'managed-forward-commit/1', lock.operationId, '[]', 'active', stable.migrationId, now,
    );
    if (c.changes !== 1) fail('FORWARD_COMMIT_NEW_RECEIPT_INSERT_FAILED', 'new receipt insert 失败');
    c = db.prepare(`UPDATE instance SET core=?,mc_version=?,core_version=?,updated_at_ms=? WHERE id=? AND state='stopped' AND core=? AND mc_version=?`).run(target.core, target.version, target.coreVersion, now, facts.instanceId, row.m_from_core, row.m_from_version);
    if (c.changes !== 1) fail('FORWARD_COMMIT_INSTANCE_CAS_FAILED', 'instance metadata CAS 失败');
    const check = db.prepare(`SELECT (SELECT count(*) FROM instance_core_receipt WHERE instance_id=? AND status='active') AS active_count,
        (SELECT id FROM instance_core_receipt WHERE instance_id=? AND status='active') AS active_id,
        (SELECT status FROM instance_core_receipt WHERE id=?) AS old_status,
        m.state AS m_state,t.phase AS t_phase,t.commit_nonce AS t_nonce,i.core AS i_core,i.mc_version AS i_version
      FROM instance i JOIN instance_migration m ON m.id=? JOIN instance_migration_txn t ON t.migration_id=m.id WHERE i.id=?`).get(facts.instanceId, facts.instanceId, stable.oldReceiptId, stable.migrationId, facts.instanceId);
    if (!check || check.active_count !== 1 || check.active_id !== stable.newReceiptId || check.old_status !== 'superseded' || check.m_state !== 'switched' || check.t_phase !== 'receipt_committed' || check.t_nonce !== stable.commitNonce || check.i_core !== target.core || check.i_version !== target.version) fail('FORWARD_COMMIT_POSTCHECK_FAILED', 'one-active/postcondition 失败');
    assertLease(locks, facts.instanceId, lockToken, lock, 'after');
    let second;
    try { second = assertVerifiedManagedForwardPreflight(proof, { locks, lockToken }); } catch (e) { throw e; }
    const sameFacts = second && second.verified === true && second.bindingSha256 === facts.bindingSha256
      && second.phaseTailSha256 === facts.phaseTailSha256 && second.migrationId === facts.migrationId
      && second.terminalOperationId === facts.terminalOperationId && JSON.stringify(second.plan) === JSON.stringify(facts.plan)
      && JSON.stringify(second.java) === JSON.stringify(facts.java);
    if (!sameFacts) fail('FORWARD_COMMIT_PREFLIGHT_DRIFT', 'preflight facts changed before COMMIT');
    const dbAfter = fs.lstatSync(dbPath);
    if (dbAfter.dev !== dbSt.dev || dbAfter.ino !== dbSt.ino || dbAfter.size !== dbSt.size || dbAfter.mtimeMs !== dbSt.mtimeMs) fail('FORWARD_COMMIT_DB_DRIFT', 'DB 文件在事务内变化');
    const executableSha256=readVerifiedForwardJavaExecutableSha256(proof,{locks,lockToken});
    const evidence=encodeGenerationForwardEvidence(buildGenerationForwardEvidence({instanceId:facts.instanceId,migrationId:facts.migrationId,
      nonce:facts.nonce,originalOperationId:lock.operationId,bindingSha256:facts.bindingSha256,phaseTailSha256:facts.phaseTailSha256,
      observedContentDigest:facts.active.contentDigest,java:{executableSha256,javaBindingId:java.bindingId,runtimeId:java.runtimeId}}));
    c=db.prepare('INSERT INTO instance_migration_forward_evidence (migration_id,payload_json,payload_sha256) VALUES (?,?,?)').run(facts.migrationId,evidence.text,evidence.digest);
    if(c.changes!==1)fail('FORWARD_COMMIT_EVIDENCE_INSERT_FAILED','forward evidence insert failed');
    const stored=db.prepare('SELECT payload_json,payload_sha256 FROM instance_migration_forward_evidence WHERE migration_id=?').get(facts.migrationId);
    if(stored?.payload_json!==evidence.text||stored.payload_sha256!==evidence.digest)fail('FORWARD_COMMIT_EVIDENCE_POSTCHECK_FAILED','forward evidence did not read back');
    db.exec('COMMIT');
    return Object.freeze({ schemaVersion: 1, status: 'forward_publication_committed', receiptId: stable.newReceiptId, instanceId: facts.instanceId, migrationId: stable.migrationId,
      stableIds: Object.freeze({ ...stable }), target: Object.freeze({ ...target }), java: Object.freeze({ ...java }),
      transitions: Object.freeze({ migration: 'prepared->switched', txn: 'trial_attested->receipt_committed', receipt: 'old_superseded/new_active' }),
      oneActiveReceipt: true, trialReceiptVerified: true, noGateConsumption: true, noDeploy: true, noStart: true,
      authorization: false, publicationAuthorized: false, startAuthorized: false, startupAuthorized: false,
    });
  } catch (error) { try { db.exec('ROLLBACK'); } catch { /* ignore */ } throw error; }
}

function assertNoAdverseMigrations(db, instanceId, migrationId) {
  const rows = db.prepare(`SELECT m.id,m.state,t.phase FROM instance_migration m LEFT JOIN instance_migration_txn t ON t.migration_id=m.id WHERE m.instance_id=? AND m.id<>?`).all(instanceId, migrationId);
  for (const r of rows) if (!(r.state === 'rolled_back' && (r.phase === null || r.phase === 'rolled_back'))) fail('FORWARD_COMMIT_ADVERSE_MIGRATION', '存在其他未闭合/不相容 migration');
}
function assertJavaDb(db, instanceId, java, txnJavaRuntimeId) {
  const rows = db.prepare(`SELECT jb.id,jb.instance_id,jb.runtime_id,jb.resolved_arch,jb.resolved_vendor,jb.resolved_version,jb.retired_at_ms,
      rj.major,rj.arch,rj.state,rj.vendor,rj.version_text
    FROM instance_java_binding jb JOIN runtime_java rj ON rj.id=jb.runtime_id
    WHERE jb.instance_id=? AND jb.retired_at_ms IS NULL`).all(instanceId);
  if (rows.length !== 1) fail('JAVA_PREFLIGHT_UNVERIFIED', '必须 exactly one active Java binding');
  const r = rows[0];
  if (r.id !== java.bindingId || r.runtime_id !== java.runtimeId || r.resolved_arch !== 'arm64'
    || r.resolved_vendor !== java.vendor || r.resolved_version !== java.version) fail('JAVA_PREFLIGHT_UNVERIFIED', 'Java binding 与 proof 不一致');
  if (r.major !== 21 || r.arch !== 'arm64' || r.state !== 'active' || r.vendor !== java.vendor || r.version_text !== java.version) fail('JAVA_PREFLIGHT_UNVERIFIED', 'runtime Java facts 与 proof 不一致');
  if (txnJavaRuntimeId !== java.runtimeId) fail('JAVA_PREFLIGHT_UNVERIFIED', 'txn Java runtime 与 proof 不一致');
}
