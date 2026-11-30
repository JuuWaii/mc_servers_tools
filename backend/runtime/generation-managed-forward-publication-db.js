// R98 private READ-ONLY preflight/plan for whole-tree forward DB publication
// after native forward moves (old->retained, candidate->active). It emits an
// ordered conditional SQL transition plan; it never executes SQL, writes, uses
// JAR-only executor logic, or bypasses the startup gate.
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { readGenerationPhases } from './new-instance-generation-journal.js';
import { validateGenerationBindingRecord } from './generation-binding-record-codec.js';

const SHA_RE = /^[0-9a-f]{64}$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const SOURCE_TO_CORE = { mojang: 'vanilla', paper: 'paper', folia: 'folia', purpur: 'purpur', fabric: 'fabric', forge: 'forge', neoforge: 'neoforge' };
const OFFICIAL_HOSTS = { mojang: ['piston-data.mojang.com','piston-meta.mojang.com'], paper: ['fill-data.papermc.io','fill.papermc.io'], folia: ['fill-data.papermc.io','fill.papermc.io'], purpur: ['api.purpurmc.org','purpurmc.org','cdn.purpurmc.org'], fabric: ['meta.fabricmc.net','maven.fabricmc.net'], forge: ['files.minecraftforge.net','maven.minecraftforge.net'], neoforge: ['maven.neoforged.net'] };
function fail(code, message) { const e = new Error(message); e.code = code; throw e; }
function exact(obj, keys, label) { if (!obj || typeof obj !== 'object' || Array.isArray(obj)) fail('FORWARD_DB_SCHEMA_INVALID', `${label} 必须是 object`); for (const k of Object.keys(obj)) if (!keys.includes(k)) fail('FORWARD_DB_SCHEMA_INVALID', `${label} 未知字段 ${k}`); for (const k of keys) if (!(k in obj)) fail('FORWARD_DB_SCHEMA_INVALID', `${label} 缺字段 ${k}`); }
function sha(v, label) { if (typeof v !== 'string' || !SHA_RE.test(v)) fail('FORWARD_DB_SCHEMA_INVALID', `${label} sha256 非法`); }
function uuid(v, label) { if (typeof v !== 'string' || !UUID_RE.test(v)) fail('FORWARD_DB_SCHEMA_INVALID', `${label} UUID 非法`); }
function digest(v, label) { exact(v, ['contentDigest', 'identityDigest'], label); sha(v.contentDigest, `${label}.contentDigest`); sha(v.identityDigest, `${label}.identityDigest`); return v; }
function same(a, b) { return Boolean(a && b && a.contentDigest === b.contentDigest && a.identityDigest === b.identityDigest); }
function roleDigest(role) { return { contentDigest: role.contentDigest, identityDigest: role.identityDigest }; }
function positiveInt(v, label) { if (!Number.isInteger(v) || v <= 0) fail('FORWARD_DB_SCHEMA_INVALID', `${label} 必须正整数`); }
function canonicalDir(dir, label) { let st; try { st = fs.lstatSync(dir); } catch { fail('FORWARD_DB_PATH_UNSAFE', `${label} 不存在`); } if (!st.isDirectory() || st.isSymbolicLink() || fs.realpathSync(dir) !== dir) fail('FORWARD_DB_PATH_UNSAFE', `${label} 必须 canonical`); return st; }

export async function planManagedForwardPublicationDb({ dataDir, binding, observed, expectedJavaBindingId = null } = {}) {
  if (typeof dataDir !== 'string' || !path.isAbsolute(dataDir) || path.normalize(dataDir) !== dataDir) fail('FORWARD_DB_PATH_UNSAFE', 'dataDir 必须 canonical');
  const dataSt = canonicalDir(dataDir, 'dataDir');
  try { validateGenerationBindingRecord({ record: binding }); } catch { fail('FORWARD_DB_BINDING_INVALID', 'binding 非 canonical'); }
  const plan = binding.envelope.plan; const roles = binding.envelope.roles;
  exact(observed, ['active', 'retained', 'candidate'], 'observed');
  const active = digest(observed.active, 'observed.active'); const retained = digest(observed.retained, 'observed.retained');
  if (observed.candidate !== null) fail('FORWARD_DB_OBSERVED_CANDIDATE_PRESENT', 'forward 后 candidate path 必须 absent');
  if (!same(active, roleDigest(roles.candidate))) fail('FORWARD_DB_OBSERVED_ACTIVE_MISMATCH', 'active 必须等于 candidate role');
  if (!same(retained, roleDigest(roles.old))) fail('FORWARD_DB_OBSERVED_RETAINED_MISMATCH', 'retained 必须等于 old role');

  const journal = await readGenerationPhases({ journalParent: path.join(dataDir, 'generation-journal'), instanceId: plan.instanceId, nonce: plan.nonce });
  if (journal.latestPhase !== 'new_installed') fail('FORWARD_DB_JOURNAL_PHASE_INVALID', 'journal latestPhase 必须 new_installed');
  if (journal.intentSha256 !== binding.intentSha256) fail('FORWARD_DB_JOURNAL_INTENT_MISMATCH', 'journal intent SHA 与 binding 不一致');
  const ids = ['instanceId', 'nonce', 'oldGenerationId', 'newGenerationId', 'oldReceiptId', 'newReceiptId'];
  if (!ids.every((k) => journal.intent[k] === plan[k])) fail('FORWARD_DB_JOURNAL_PLAN_MISMATCH', 'journal intent IDs 与 binding plan 不一致');

  const dbFile = path.join(dataDir, 'data', 'mc001.sqlite');
  let dbSt; try { dbSt = fs.lstatSync(dbFile); } catch { fail('FORWARD_DB_UNSAFE', 'db 不存在'); }
  if (!dbSt.isFile() || dbSt.isSymbolicLink() || dbSt.nlink !== 1 || fs.realpathSync(dbFile) !== dbFile) fail('FORWARD_DB_UNSAFE', 'db 文件不安全');
  const db = new DatabaseSync(dbFile, { readOnly: true });
  try {
    db.exec('PRAGMA query_only=ON'); if (Number(db.prepare('PRAGMA query_only').get()?.query_only) !== 1) fail('FORWARD_DB_NOT_READONLY', 'DB 必须 readOnly');
    const row = db.prepare(`SELECT i.id AS i_id,i.root_dir AS i_root,i.state AS i_state,i.deleted_at_ms AS i_deleted,i.core AS i_core,i.mc_version AS i_version,i.java_binding_id AS i_java_binding,
        m.id AS m_id,m.instance_id AS m_instance,m.state AS m_state,m.from_core AS m_from_core,m.from_mc_version AS m_from_version,m.to_core AS m_to_core,m.to_mc_version AS m_to_version,m.to_core_version AS m_to_core_version,
        t.phase AS t_phase,t.commit_nonce AS t_nonce,t.operation_id AS t_op,t.provider AS t_provider,t.target_core AS t_target_core,t.target_version AS t_target_version,t.artifact_sha256 AS t_sha,t.artifact_size AS t_size,t.artifact_source_url AS t_url,t.candidate_jar_sha256 AS t_candidate_sha,t.old_receipt_id AS t_old,t.new_receipt_id AS t_new,
        ar.id AS ar_id,ar.artifact_sha256 AS ar_sha,ar.artifact_size AS ar_size,ar.artifact_path_relative AS ar_path,ar.status AS ar_status,
        pr.id AS pr_id,pr.status AS pr_status,pr.artifact_sha256 AS pr_sha,pr.artifact_size AS pr_size,
        EXISTS(SELECT 1 FROM instance_process p WHERE p.instance_id=i.id) AS process_present,
        (SELECT count(*) FROM instance_core_receipt x WHERE x.instance_id=i.id AND x.status='active') AS active_count
      FROM instance i LEFT JOIN instance_migration m ON m.id=? AND m.instance_id=i.id
      LEFT JOIN instance_migration_txn t ON t.migration_id=m.id
      LEFT JOIN instance_core_receipt ar ON ar.instance_id=i.id AND ar.status='active'
      LEFT JOIN instance_core_receipt pr ON pr.id=t.new_receipt_id
      WHERE i.id=?`).get(binding.migrationId, plan.instanceId);
    if (!row?.i_id) fail('FORWARD_DB_INSTANCE_NOT_FOUND', 'instance 不存在');
    if (row.i_deleted !== null || row.i_state !== 'stopped' || row.process_present !== 0) fail('FORWARD_DB_INSTANCE_NOT_STOPPED', 'instance 必须 stopped/no-process');
    if (row.i_root !== path.join(dataDir, 'instances', plan.instanceId)) fail('FORWARD_DB_ROOT_MISMATCH', 'instance root 非默认');
    if (row.active_count !== 1) fail('FORWARD_DB_ACTIVE_COUNT_INVALID', '必须 exactly one active receipt');
    if (!row.m_id || row.m_instance !== plan.instanceId || row.m_state !== 'prepared') fail('FORWARD_DB_MIGRATION_NOT_PREPARED', 'migration 必须 prepared');
    if (row.t_phase !== 'trial_attested' || row.t_nonce !== null) fail('FORWARD_DB_TXN_NOT_PRECOMMIT', 'txn 必须 trial_attested/no nonce');
    if (row.t_op !== plan.lock.operationId || row.t_old !== plan.oldReceiptId || row.t_new !== plan.newReceiptId) fail('FORWARD_DB_TXN_BINDING_MISMATCH', 'operation/receipt IDs 不匹配');
    if (row.i_core !== row.m_from_core || row.i_version !== row.m_from_version) fail('FORWARD_DB_INSTANCE_SOURCE_MISMATCH', 'instance 必须仍在 from metadata');
    if (row.t_target_core !== row.m_to_core || row.t_target_version !== row.m_to_version) fail('FORWARD_DB_TARGET_METADATA_MISMATCH', 'txn target 不匹配 migration to');
    const providerCore = SOURCE_TO_CORE[row.t_provider]; if (!providerCore || providerCore !== row.m_to_core) fail('FORWARD_DB_PROVIDER_TARGET_MISMATCH', 'provider 与 target core 不匹配');
    if (row.t_sha !== plan.newArtifactSha256 || row.t_candidate_sha !== plan.newArtifactSha256 || row.t_size !== plan.newArtifactSize) fail('FORWARD_DB_CANDIDATE_ARTIFACT_MISMATCH', 'candidate artifact 不匹配 plan');
    if (!row.ar_id || row.ar_status !== 'active' || row.ar_id !== plan.oldReceiptId || row.ar_sha !== plan.oldArtifactSha256 || row.ar_size !== plan.oldArtifactSize) fail('FORWARD_DB_OLD_ACTIVE_MISMATCH', 'old active receipt 不匹配 plan');
    if (row.pr_id) fail('FORWARD_DB_PROPOSED_RECEIPT_PRESENT', 'proposed new receipt 必须 absent，避免 ambiguous revival');
    if (row.ar_path !== 'server/server.jar') fail('FORWARD_DB_OLD_RECEIPT_PATH_INVALID', 'old active receipt path 必须 server/server.jar');
    let srcUrl; try { srcUrl = new URL(row.t_url); } catch { srcUrl = null; }
    if (!srcUrl || srcUrl.protocol !== 'https:' || srcUrl.username || srcUrl.password || srcUrl.hash || (srcUrl.port && srcUrl.port !== '443') || !OFFICIAL_HOSTS[row.t_provider]?.includes(srcUrl.hostname)) fail('FORWARD_DB_SOURCE_URL_INVALID', 'target source URL 必须 provider 官方 https');
    if (expectedJavaBindingId !== null) { uuid(expectedJavaBindingId, 'expectedJavaBindingId'); if (row.i_java_binding !== expectedJavaBindingId) fail('FORWARD_DB_JAVA_BINDING_MISMATCH', 'expected Java binding 不匹配'); }
    const after = fs.lstatSync(dbFile); if (after.dev !== dbSt.dev || after.ino !== dbSt.ino || after.size !== dbSt.size || after.mtimeMs !== dbSt.mtimeMs) fail('FORWARD_DB_DRIFT', 'DB 在 preflight 期间变化');
    const dataAfter = fs.lstatSync(dataDir); if (dataAfter.dev !== dataSt.dev || dataAfter.ino !== dataSt.ino) fail('FORWARD_DB_DRIFT', 'dataDir 在 preflight 期间变化');
    const stable = Object.freeze({ instanceId: plan.instanceId, migrationId: binding.migrationId, generationNonce: plan.nonce, oldGenerationId: plan.oldGenerationId, newGenerationId: plan.newGenerationId, oldReceiptId: plan.oldReceiptId, newReceiptId: plan.newReceiptId, oldArtifactSha256: plan.oldArtifactSha256, oldArtifactSize: plan.oldArtifactSize, commitNonce: plan.nonce });
    const steps = Object.freeze([
      Object.freeze({ seq: 1, kind: 'migration_prepared_to_switched', table: 'instance_migration', where: { id: binding.migrationId, instance_id: plan.instanceId, state: 'prepared' }, set: { state: 'switched' }, expectChanges: 1 }),
      Object.freeze({ seq: 2, kind: 'txn_trial_attested_to_receipt_committed', table: 'instance_migration_txn', where: { migration_id: binding.migrationId, phase: 'trial_attested', commit_nonce: null }, set: { phase: 'receipt_committed', new_receipt_id: plan.newReceiptId, commit_nonce: plan.nonce }, expectChanges: 1 }),
      Object.freeze({ seq: 3, kind: 'supersede_old_active_receipt', table: 'instance_core_receipt', where: { id: plan.oldReceiptId, instance_id: plan.instanceId, status: 'active' }, set: { status: 'superseded', superseded_at_ms: 'now' }, expectChanges: 1 }),
      Object.freeze({ seq: 4, kind: 'insert_new_active_receipt', table: 'instance_core_receipt', values: { id: plan.newReceiptId, instance_id: plan.instanceId, provider: row.t_provider, instance_core: row.m_to_core, game_version: row.m_to_version, artifact_sha256: plan.newArtifactSha256, artifact_size: plan.newArtifactSize, status: 'active', migration_id: binding.migrationId, receipt_version:1, artifact_path_relative:'server/server.jar', artifact_source_url:srcUrl.href, installer_version:'managed-generation/v1', created_at_ms:'transaction-time', superseded_at_ms:null }, expectChanges: 1 }),
      Object.freeze({ seq: 5, kind: 'instance_target_metadata', table: 'instance', where: { id: plan.instanceId, state: 'stopped', core: row.m_from_core, mc_version: row.m_from_version }, set: { core: row.m_to_core, mc_version: row.m_to_version, core_version: row.m_to_core_version }, expectChanges: 1 }),
    ]);
    return Object.freeze({
      schemaVersion: 1, status: 'managed_forward_publication_db_planned', terminal: false,
      stableIds: stable,
      journal: Object.freeze({ latestPhase: journal.latestPhase, intentSha256: journal.intentSha256, phaseTailSha256:journal.phases.at(-1)?.sha256 }),
      observed: Object.freeze({ active, retained, candidate: null }),
      target: Object.freeze({ provider: row.t_provider, core: row.m_to_core, version: row.m_to_version, coreVersion: row.m_to_core_version, sourceUrl: row.t_url, artifactPathRelative: 'server/server.jar', artifactSha256: plan.newArtifactSha256, artifactSize: plan.newArtifactSize }),
      transaction: Object.freeze({ begin: 'IMMEDIATE', atomic: true, allStepsExpectChanges: 1, oneActiveReceiptPostcondition: Object.freeze({ activeId: plan.newReceiptId, count: 1 }) }),
      steps,
      preconditions: Object.freeze(['stopped_no_process', 'journal_new_installed', 'db_old_prepared_trial', 'old_active_matching', 'candidate_inactive', 'target_metadata_matching', 'observed_forward_layout']),
      observedSnapshotOnly: true, observedAuthority: false,
      pendingChecks: Object.freeze(expectedJavaBindingId === null ? ['JAVA_BINDING_NOT_CHECKED'] : []),
      noWrites: true, planOnly: true, gateBypass: false, authorization: false, publicationAuthorized: false, startAuthorized: false, startupAuthorized: false,
      functionName: 'planManagedForwardPublicationDb',
      note: 'read-only preflight; caller executes later under lease; no JAR-only logic',
    });
  } finally { db.close(); }
}
