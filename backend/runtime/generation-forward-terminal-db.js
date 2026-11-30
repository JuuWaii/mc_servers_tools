// R101 private COLD read-only verifier for the actual R100 forward DB final
// state. It requires the exact prior binding,
// actual journal db_committed (or new_installed only as committed phase-lag hold),
// old superseded/new sole active receipts, target/meta, pinned Java proof, nonce/
// operation and stable identity.
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { readGenerationPhases } from './new-instance-generation-journal.js';
import { validateGenerationBindingRecord, encodeGenerationBindingRecord } from './generation-binding-record-codec.js';
import { readGenerationBindingRecord } from './generation-binding-record-store.js';
import { decodeGenerationForwardEvidence } from './generation-forward-evidence-codec.js';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const SHA_RE = /^[0-9a-f]{64}$/;
const SUPPORTED_VERSIONS = new Set(['1.21.4', '1.21.5']);
const SUPPORTED_CORES = new Set(['vanilla', 'paper', 'purpur']);
const SOURCE_TO_CORE = { mojang: 'vanilla', paper: 'paper', purpur: 'purpur' };
const OFFICIAL_HOSTS = { mojang: ['piston-data.mojang.com', 'piston-meta.mojang.com'], paper: ['fill-data.papermc.io', 'fill.papermc.io'], purpur: ['api.purpurmc.org', 'purpurmc.org', 'cdn.purpurmc.org'] };
function fail(code, message) { const e = new Error(message); e.code = code; throw e; }
function exact(obj, keys, label) { if (!obj || typeof obj !== 'object' || Array.isArray(obj)) fail('FORWARD_TERMINAL_SCHEMA_INVALID', `${label} 必须是 object`); for (const k of Object.keys(obj)) if (!keys.includes(k)) fail('FORWARD_TERMINAL_SCHEMA_INVALID', `${label} 未知字段 ${k}`); for (const k of keys) if (!(k in obj)) fail('FORWARD_TERMINAL_SCHEMA_INVALID', `${label} 缺字段 ${k}`); }
function uuid(v, label) { if (typeof v !== 'string' || !UUID_RE.test(v)) fail('FORWARD_TERMINAL_INVALID', `${label} UUID 非法`); }
function sha(v, label) { if (typeof v !== 'string' || !SHA_RE.test(v)) fail('FORWARD_TERMINAL_INVALID', `${label} sha256 非法`); }
function positiveInt(v, label) { if (!Number.isInteger(v) || v <= 0) fail('FORWARD_TERMINAL_INVALID', `${label} 必须正整数`); }
function canonicalDir(dir, label) { let st; try { st = fs.lstatSync(dir); } catch { fail('FORWARD_TERMINAL_PATH_UNSAFE', `${label} 不存在`); } if (!st.isDirectory() || st.isSymbolicLink() || fs.realpathSync(dir) !== dir) fail('FORWARD_TERMINAL_PATH_UNSAFE', `${label} 必须 canonical`); return st; }
function identity(st) { return [st.dev, st.ino, st.size, st.mode, st.nlink, st.mtimeMs, st.ctimeMs]; }
function scanJavaExecutable(executable) {
  const fd = fs.openSync(executable, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  try {
    const st = fs.fstatSync(fd);
    if (!st.isFile() || !(st.mode & 0o111) || st.size < 8 || st.size > 32 * 1024 * 1024) fail('JAVA_PREFLIGHT_UNVERIFIED', 'java executable unsafe');
    const bytes = Buffer.alloc(st.size); let n = 0;
    while (n < bytes.length) { const m = fs.readSync(fd, bytes, n, bytes.length - n, n); if (!m) fail('JAVA_PREFLIGHT_UNVERIFIED', 'java short read'); n += m; }
    if (JSON.stringify(identity(st)) !== JSON.stringify(identity(fs.fstatSync(fd)))
      || JSON.stringify(identity(st)) !== JSON.stringify(identity(fs.lstatSync(executable)))
      || fs.realpathSync(executable) !== executable) fail('JAVA_PREFLIGHT_UNVERIFIED', 'java executable identity changed');
    if (bytes.readUInt32LE(0) !== 0xfeedfacf || bytes.readUInt32LE(4) !== 0x0100000c) fail('JAVA_PREFLIGHT_UNVERIFIED', 'java executable not thin arm64 Mach-O');
    return { digest: createHash('sha256').update(bytes).digest('hex'), identity: identity(st) };
  } finally { fs.closeSync(fd); }
}
function validateJava(java) { exact(java, ['bindingId', 'runtimeId', 'major', 'version', 'vendor', 'arch'], 'java'); uuid(java.bindingId, 'java.bindingId'); uuid(java.runtimeId, 'java.runtimeId'); if (!Number.isInteger(java.major) || typeof java.version !== 'string' || typeof java.vendor !== 'string' || typeof java.arch !== 'string') fail('JAVA_PREFLIGHT_UNVERIFIED', 'java facts 不完整'); if (java.major !== 21 || java.arch !== 'arm64') fail('JAVA_PREFLIGHT_UNVERIFIED', '仅允许 pinned arm64 Java21'); return java; }

export async function verifyManagedForwardTerminalDb({ dataDir, binding = null, instanceId = null, nonce = null, java, expectedPhaseTailSha256, restartAfterExit = false } = {}) {
  if (typeof dataDir !== 'string' || !path.isAbsolute(dataDir) || path.normalize(dataDir) !== dataDir) fail('FORWARD_TERMINAL_PATH_UNSAFE', 'dataDir must be canonical');
  const dataSt = canonicalDir(dataDir, 'dataDir');
  if (binding !== null) { try { validateGenerationBindingRecord({ record: binding }); } catch { fail('FORWARD_TERMINAL_BINDING_INVALID', 'caller binding non-canonical'); } }
  const idForLookup = instanceId ?? binding?.envelope?.plan?.instanceId ?? null;
  const nonceForLookup = nonce ?? binding?.envelope?.plan?.nonce ?? null;
  uuid(idForLookup, 'instanceId'); uuid(nonceForLookup, 'nonce');
  const actual = readGenerationBindingRecord({ dataDir, instanceId: idForLookup, nonce: nonceForLookup });
  if (actual.status !== 'binding_record_read') fail('FORWARD_TERMINAL_BINDING_MISSING', 'fixed-store binding missing');
  if (binding !== null) {
    const callerBytes = encodeGenerationBindingRecord(binding);
    const callerSha = createHash('sha256').update(callerBytes).digest('hex');
    if (callerSha !== actual.recordSha256) fail('FORWARD_TERMINAL_BINDING_MISMATCH', 'caller binding does not match fixed-store actual');
  }
  const record = actual.record; const plan = record.envelope.plan; const roles = record.envelope.roles;
  if (plan.instanceId !== idForLookup || plan.nonce !== nonceForLookup) fail('FORWARD_TERMINAL_BINDING_PAIR_MISMATCH', 'actual binding plan path mismatch');
  if (expectedPhaseTailSha256 === undefined) fail('FORWARD_TERMINAL_PHASE_TAIL_REQUIRED', 'expectedPhaseTailSha256 mandatory');
  sha(expectedPhaseTailSha256, 'expectedPhaseTailSha256');
  const javaFacts = validateJava(java);

  const journal = await readGenerationPhases({ journalParent: path.join(dataDir, 'generation-journal'), instanceId: plan.instanceId, nonce: plan.nonce });
  const phases = journal.phases.map((p) => p.phase);
  const phase = journal.latestPhase;
  if (phase !== 'db_committed' && phase !== 'new_installed') fail('FORWARD_TERMINAL_PHASE_INVALID', 'journal must be db_committed or new_installed');
  const expectedChain = phase === 'db_committed' ? ['old_moved', 'new_installed', 'db_committed'] : ['old_moved', 'new_installed'];
  if (JSON.stringify(phases) !== JSON.stringify(expectedChain)) fail('FORWARD_TERMINAL_PHASE_CHAIN_INVALID', 'journal phase chain not expected');
  if (journal.intentSha256 !== record.intentSha256) fail('FORWARD_TERMINAL_INTENT_MISMATCH', 'journal intent SHA mismatch');
  for (const k of ['instanceId', 'nonce', 'oldGenerationId', 'newGenerationId', 'oldReceiptId', 'newReceiptId']) if (journal.intent[k] !== plan[k]) fail('FORWARD_TERMINAL_INTENT_MISMATCH', `journal ${k} mismatch`);
  const tailSha = journal.phases[journal.phases.length - 1]?.sha256 ?? journal.intentSha256;
  if (tailSha !== expectedPhaseTailSha256) fail('FORWARD_TERMINAL_PHASE_TAIL_MISMATCH', 'journal tail sha mismatch');
  const newInstalledTail = phases.length >= 2 ? journal.phases[journal.phases.length - 2].sha256 : null;
  if (phase === 'db_committed') {
    const dbPhase = journal.phases[journal.phases.length - 1];
    if (!newInstalledTail || dbPhase.previousSha256 !== newInstalledTail) fail('FORWARD_TERMINAL_PHASE_CHAIN_INVALID', 'db_committed previous sha must equal new_installed tail');
  }
  if (roles.old.relativePath !== `instances/${plan.instanceId}` || roles.candidate.relativePath !== `generation-staging/${plan.instanceId}/${plan.nonce}` || roles.retained.relativePath !== `generations/${plan.instanceId}/old-${plan.nonce}`) fail('FORWARD_TERMINAL_ROOT_METADATA_MISMATCH', 'binding roles not exact same-instance paths');

  const dbFile = path.join(dataDir, 'data', 'mc001.sqlite'); let dbSt; try { dbSt = fs.lstatSync(dbFile); } catch { fail('FORWARD_TERMINAL_DB_UNSAFE', 'db missing'); }
  if (!dbSt.isFile() || dbSt.isSymbolicLink() || dbSt.nlink !== 1 || fs.realpathSync(dbFile) !== dbFile) fail('FORWARD_TERMINAL_DB_UNSAFE', 'db unsafe');
  const db = new DatabaseSync(dbFile, { readOnly: true });
  try {
    db.exec('PRAGMA query_only=ON'); if (Number(db.prepare('PRAGMA query_only').get()?.query_only) !== 1) fail('FORWARD_TERMINAL_DB_NOT_READONLY', 'db not readonly');
    db.exec('BEGIN'); // pin receipt, runtime, and evidence reads to one SQLite snapshot
    const row = db.prepare(`SELECT i.id AS i_id,i.state AS i_state,i.deleted_at_ms AS i_deleted,i.core AS i_core,i.mc_version AS i_version,i.core_version AS i_core_version,i.loader AS i_loader,i.loader_version AS i_loader_version,i.java_binding_id AS i_java,i.root_dir AS i_root,
        m.id AS m_id,m.instance_id AS m_instance,m.state AS m_state,m.to_core AS m_to_core,m.to_mc_version AS m_to_version,m.to_core_version AS m_to_core_version,m.updated_at_ms AS m_updated,
        t.phase AS t_phase,t.commit_nonce AS t_nonce,t.operation_id AS t_op,t.new_receipt_id AS t_new,t.old_receipt_id AS t_old,t.provider AS t_provider,t.target_core AS t_target_core,t.target_version AS t_target_version,t.artifact_sha256 AS t_sha,t.artifact_size AS t_size,t.artifact_source_url AS t_url,t.java_runtime_id AS t_java,t.updated_at_ms AS t_updated,
        old.id AS old_id,old.status AS old_status,old.superseded_at_ms AS old_superseded,old.artifact_sha256 AS old_sha,old.artifact_size AS old_size,old.artifact_path_relative AS old_path,
        nw.id AS new_id,nw.status AS new_status,nw.provider AS new_provider,nw.instance_core AS new_core,nw.game_version AS new_game,nw.artifact_sha256 AS new_sha,nw.artifact_size AS new_size,nw.artifact_path_relative AS new_path,nw.artifact_source_url AS new_url,nw.migration_id AS new_migration,
        (SELECT count(*) FROM instance_core_receipt x WHERE x.instance_id=i.id AND x.status='active') AS active_count,
        EXISTS(SELECT 1 FROM instance_process p WHERE p.instance_id=i.id) AS process_present
      FROM instance i
      LEFT JOIN instance_migration m ON m.id=? AND m.instance_id=i.id
      LEFT JOIN instance_migration_txn t ON t.migration_id=m.id
      LEFT JOIN instance_core_receipt old ON old.id=t.old_receipt_id
      LEFT JOIN instance_core_receipt nw ON nw.id=t.new_receipt_id
      WHERE i.id=?`).get(record.migrationId, plan.instanceId);
    if (!row?.i_id) fail('FORWARD_TERMINAL_DB_NOT_FOUND', 'instance missing');
    if (row.i_deleted !== null || (row.i_state !== 'stopped' && !(restartAfterExit && row.i_state === 'crashed')) || row.process_present !== 0) fail('FORWARD_TERMINAL_INSTANCE_NOT_STOPPED', 'instance not stopped/no-process');
    if (row.i_loader !== null || row.i_loader_version !== null) fail('FORWARD_TERMINAL_LOADER_PRESENT', 'loader not supported');
    if (row.i_root !== path.join(dataDir, roles.old.relativePath)) fail('FORWARD_TERMINAL_ROOT_METADATA_MISMATCH', 'instance root not exact same-instance root');
    if (!SUPPORTED_CORES.has(row.i_core) || !SUPPORTED_CORES.has(row.m_to_core) || !SUPPORTED_CORES.has(row.new_core)) fail('FORWARD_TERMINAL_CORE_UNSUPPORTED', 'core unsupported');
    if (!row.m_id || row.m_instance !== plan.instanceId || row.m_state !== 'switched') fail('FORWARD_TERMINAL_MIGRATION_NOT_SWITCHED', 'migration not switched');
    if (row.t_phase !== 'receipt_committed' || row.t_nonce !== plan.nonce || row.t_op !== plan.lock.operationId || row.t_new !== plan.newReceiptId || row.t_old !== plan.oldReceiptId) fail('FORWARD_TERMINAL_TXN_MISMATCH', 'txn phase/nonce/operation/receipts mismatch');
    if (!SUPPORTED_VERSIONS.has(row.m_to_version) || row.m_to_version !== row.t_target_version || row.m_to_core !== row.t_target_core) fail('FORWARD_TERMINAL_TARGET_MISMATCH', 'target mismatch');
    if (row.i_core !== row.m_to_core || row.i_version !== row.m_to_version || row.i_core_version !== row.m_to_core_version) fail('FORWARD_TERMINAL_INSTANCE_METADATA_MISMATCH', 'instance metadata mismatch');
    positiveInt(row.m_updated, 'migration.updated_at_ms'); positiveInt(row.t_updated, 'txn.updated_at_ms');
    if (row.m_updated !== row.t_updated) fail('FORWARD_TERMINAL_FINALIZED_TIMESTAMP_MISMATCH', 'migration/txn finalized timestamps differ');
    if (!row.old_id || row.old_id !== plan.oldReceiptId || row.old_status !== 'superseded' || row.old_superseded === null) fail('FORWARD_TERMINAL_OLD_NOT_SUPERSEDED', 'old receipt not superseded');
    if (row.old_sha !== plan.oldArtifactSha256 || row.old_size !== plan.oldArtifactSize || row.old_path !== 'server/server.jar') fail('FORWARD_TERMINAL_OLD_RECEIPT_MISMATCH', 'old receipt mismatch');
    if (!row.new_id || row.new_id !== plan.newReceiptId || row.new_status !== 'active' || row.active_count !== 1) fail('FORWARD_TERMINAL_NEW_NOT_SOLE_ACTIVE', 'new receipt not sole active');
    if (!SOURCE_TO_CORE[row.t_provider] || SOURCE_TO_CORE[row.t_provider] !== row.m_to_core || row.new_provider !== row.t_provider || row.new_core !== row.m_to_core || row.new_game !== row.m_to_version) fail('FORWARD_TERMINAL_TARGET_MISMATCH', 'receipt target mismatch');
    if (row.new_sha !== plan.newArtifactSha256 || row.new_size !== plan.newArtifactSize || row.new_path !== 'server/server.jar' || row.new_migration !== record.migrationId) fail('FORWARD_TERMINAL_NEW_RECEIPT_MISMATCH', 'new receipt mismatch');
    if (row.t_sha !== plan.newArtifactSha256 || row.t_size !== plan.newArtifactSize) fail('FORWARD_TERMINAL_ARTIFACT_MISMATCH', 'artifact mismatch');
    let url; try { url = new URL(row.new_url); } catch { url = null; }
    if (!url || url.protocol !== 'https:' || url.username || url.password || url.hash || (url.port && url.port !== '443') || !OFFICIAL_HOSTS[row.t_provider]?.includes(url.hostname)) fail('FORWARD_TERMINAL_SOURCE_URL_INVALID', 'source URL invalid');
    if (row.i_java !== null && row.i_java !== javaFacts.bindingId) fail('JAVA_PREFLIGHT_UNVERIFIED', 'instance java binding mismatch');
    if (!row.i_java || row.i_java !== javaFacts.bindingId) fail('JAVA_PREFLIGHT_UNVERIFIED', 'instance.java_binding_id must be exact non-null');
    const jb = db.prepare(`SELECT jb.id,jb.instance_id,jb.runtime_id,jb.resolved_abs_path,jb.resolved_vendor,jb.resolved_version,jb.resolved_arch,jb.retired_at_ms,jb.checksum,jb.activated_at_ms,
        rj.major,rj.arch,rj.state,rj.vendor,rj.version_text,rj.real_path,rj.sha256,rj.kind
      FROM instance_java_binding jb JOIN runtime_java rj ON rj.id=jb.runtime_id WHERE jb.instance_id=? AND jb.retired_at_ms IS NULL`).all(plan.instanceId);
    if (jb.length !== 1) fail('JAVA_PREFLIGHT_UNVERIFIED', 'must be exactly one active java binding');
    const j = jb[0];
    if (j.id !== javaFacts.bindingId || j.runtime_id !== javaFacts.runtimeId || j.resolved_arch !== 'arm64' || j.resolved_vendor !== javaFacts.vendor || j.resolved_version !== javaFacts.version
      || j.major !== 21 || j.arch !== 'arm64' || j.state !== 'active' || j.vendor !== javaFacts.vendor || j.version_text !== javaFacts.version || row.t_java !== javaFacts.runtimeId) fail('JAVA_PREFLIGHT_UNVERIFIED', 'java facts mismatch');
    if (typeof j.resolved_abs_path !== 'string' || !path.isAbsolute(j.resolved_abs_path) || path.normalize(j.resolved_abs_path) !== j.resolved_abs_path
      || j.resolved_abs_path !== j.real_path) fail('JAVA_PREFLIGHT_UNVERIFIED', 'java executable path incoherent');
    if (!['managed', 'user'].includes(j.kind) || j.checksum !== j.sha256 ||
        ((j.kind === 'managed' || j.sha256 !== null) && !SHA_RE.test(j.checksum ?? ''))) {
      fail('JAVA_PREFLIGHT_UNVERIFIED', 'java checksum metadata incoherent');
    }
    if (!Number.isInteger(j.activated_at_ms) || j.activated_at_ms <= 0) fail('JAVA_PREFLIGHT_UNVERIFIED', 'java binding activation missing');
    let javaExecutableHashVerified = false; let javaExecutableDigest = null;
    try { const scanned = scanJavaExecutable(j.real_path); javaExecutableHashVerified = true; javaExecutableDigest = scanned.digest; } catch { javaExecutableHashVerified = false; }

    let evidence = null;
    let evidenceStatus = 'missing';
    let diagnostic = false;
    if (phase === 'db_committed') {
      let evRow = null;
      try { evRow = db.prepare('SELECT payload_json,payload_sha256 FROM instance_migration_forward_evidence WHERE migration_id=?').get(record.migrationId); }
      catch { evRow = null; }
      if (!evRow) { diagnostic = true; evidenceStatus = 'missing'; }
      else {
        if (typeof evRow.payload_json !== 'string' || typeof evRow.payload_sha256 !== 'string') fail('FORWARD_TERMINAL_EVIDENCE_INVALID', 'evidence payload malformed');
        let decoded;
        try {
          decoded = decodeGenerationForwardEvidence(evRow.payload_json, {
            expectedInstanceId: plan.instanceId, expectedMigrationId: record.migrationId, expectedNonce: plan.nonce,
            expectedOriginalOperationId: plan.lock.operationId, expectedBindingSha256: actual.recordSha256,
            expectedPhaseTailSha256: newInstalledTail, expectedObservedContentDigest: roles.candidate.contentDigest,
            expectedJavaBindingId: javaFacts.bindingId, expectedRuntimeId: javaFacts.runtimeId,
          });
        } catch (e) { if (e?.code) throw e; fail('FORWARD_TERMINAL_EVIDENCE_INVALID', 'evidence decode failed'); }
        if (decoded.digest !== evRow.payload_sha256) fail('FORWARD_TERMINAL_EVIDENCE_SHA_MISMATCH', 'payload_sha256 mismatch');
        if (javaExecutableHashVerified && decoded.record.java.executableSha256 !== javaExecutableDigest) fail('FORWARD_TERMINAL_EVIDENCE_JAVA_HASH_MISMATCH', 'evidence Java executable hash mismatch');
        evidence = Object.freeze({ digest: decoded.digest, phaseTailSha256: decoded.record.phaseTailSha256, observedContentDigest: decoded.record.observedContentDigest,
          originalOperationId: decoded.record.originalOperationId, java: Object.freeze({ ...decoded.record.java }) });
        evidenceStatus = 'matched';
      }
    }
    const after = fs.lstatSync(dbFile); if (after.dev !== dbSt.dev || after.ino !== dbSt.ino || after.size !== dbSt.size || after.mtimeMs !== dbSt.mtimeMs) fail('FORWARD_TERMINAL_DB_DRIFT', 'db changed during read');
    const dataAfter = fs.lstatSync(dataDir); if (dataAfter.dev !== dataSt.dev || dataAfter.ino !== dataSt.ino) fail('FORWARD_TERMINAL_DB_DRIFT', 'dataDir changed');
    const terminal = phase === 'db_committed' && evidenceStatus === 'matched';
    const bindingBytes = encodeGenerationBindingRecord(record);
    return Object.freeze({
      schemaVersion: 1,
      status: phase === 'new_installed' ? 'forward_committed_phase_lag_hold' : (terminal ? 'forward_terminal_db_verified' : 'forward_terminal_db_diagnostic_only'),
      terminal, matched: terminal, persisted: terminal, diagnostic,
      classification: phase === 'new_installed' ? 'committed_phase_lag' : (terminal ? 'forward_terminal_sql' : 'forward_terminal_db_diagnostic'),
      phase, lag: terminal ? 0 : 1,
      instanceId: plan.instanceId, migrationId: record.migrationId, nonce: plan.nonce,
      stableIds: Object.freeze({ oldGenerationId: plan.oldGenerationId, newGenerationId: plan.newGenerationId, oldReceiptId: plan.oldReceiptId, newReceiptId: plan.newReceiptId, commitNonce: plan.nonce }),
      target: Object.freeze({ provider: row.t_provider, core: row.m_to_core, version: row.m_to_version, coreVersion: row.m_to_core_version, sourceUrl: row.new_url, artifactPathRelative: 'server/server.jar', artifactSha256: plan.newArtifactSha256, artifactSize: plan.newArtifactSize }),
      journal: Object.freeze({ latestPhase: phase, phaseTailSha256: tailSha, newInstalledPhaseTailSha256: newInstalledTail, intentSha256: journal.intentSha256, durableTailProven: false }),
      forwardEvidence: Object.freeze({ status: evidenceStatus, present: evidence !== null, ...(evidence ?? {}) }),
      bindingSha256: actual.recordSha256,
      db: Object.freeze({ migrationState: 'switched', txnPhase: 'receipt_committed', commitNonce: plan.nonce, operationId: plan.lock.operationId, oldStatus: 'superseded', newStatus: 'active', activeCount: 1, finalizedAtMs: row.t_updated }),
      java: Object.freeze({ ...javaFacts, snapshotOnly: true, executableHashVerified: javaExecutableHashVerified, executableHashClaimed: javaExecutableHashVerified, executableDigest: javaExecutableHashVerified ? javaExecutableDigest : null }),
      snapshotOnly: true, noWrites: true, dbOnly: true, unteachable: true, sanitizedObservationOnly: true,
      durableTailProven: false, powerLossDurabilityProven: false, priorJavaExecutableIdentityProven: false,
      authorization: false, publicationAuthorized: false, startAuthorized: false, startupAuthorized: false,
      note: 'cold final-state verification only; phase lag is hold, never startup authorization',
    });
  } finally { db.close(); }
}
