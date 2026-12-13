// Round71 private READ-ONLY startup gate for pending whole-tree generation
// intent. It discovers the durable journal for one instance, projects actual
// temp SQLite receipt/metadata, and fails closed for pending cases. It never
// writes, cleans, quarantines, reconciles, or authorizes publication.
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { projectGenerationDbState, readPostpublishRollback } from './new-instance-generation-db-evidence.js';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
function fail(code, message) { const e = new Error(message); e.code = code; throw e; }
function deepFreeze(v) { if (v && typeof v === 'object' && !Object.isFrozen(v)) { for (const k of Object.keys(v)) deepFreeze(v[k]); Object.freeze(v); } return v; }
function result(state, reason, extra = {}) {
  return deepFreeze({ schemaVersion: 1, status: state === 'allow' ? 'allow' : 'blocked', state, reason, observedOnly: true, authorization: false, publicationAuthorized: false, noWrites: true, ...extra });
}
async function canonicalRoot(root) {
  if (typeof root !== 'string' || !path.isAbsolute(root) || path.normalize(root) !== root || root.includes('\0')) fail('GENERATION_GATE_INVALID', 'journalRoot 必须 canonical 绝对路径');
  let st;
  try { st = await fsp.lstat(root); } catch (e) { if (e.code !== 'ENOENT') throw e; return { exists: false, root }; }
  if (!st.isDirectory() || st.isSymbolicLink() || (await fsp.realpath(root)) !== root) fail('GENERATION_GATE_UNSAFE', 'journalRoot 不安全');
  return { exists: true, root };
}
async function discover(journalRoot, instanceId) {
  const dir = path.join(journalRoot, instanceId);
  let st;
  try { st = await fsp.lstat(dir); } catch (e) { if (e.code !== 'ENOENT') throw e; return { exists: false, dir }; }
  if (!st.isDirectory() || st.isSymbolicLink() || (await fsp.realpath(dir)) !== dir) throw Object.assign(new Error('instance journal dir unsafe'), { code: 'GENERATION_GATE_UNSAFE' });
  let entries;
  try { entries = await fsp.readdir(dir); } catch { throw Object.assign(new Error('instance journal dir unreadable'), { code: 'GENERATION_GATE_UNSAFE' }); }
  if (entries.length > 1024) throw Object.assign(new Error('journal entry count exceeded'), { code: 'GENERATION_GATE_UNSAFE' });
  const initial = []; const evidence = [];
  const intentRe = /^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.json$/;
  const phaseRe = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.phase-\d+\.json$/;
  const evidenceRe = /^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.pre-first-write\.json$/;
  for (const name of entries) {
    if (phaseRe.test(name)) continue;
    let m;
    if ((m = evidenceRe.exec(name))) {
      const evPath = path.join(dir, name);
      let evSt;
      try { evSt = await fsp.lstat(evPath); } catch { throw Object.assign(new Error('evidence entry unreadable'), { code: 'GENERATION_GATE_UNSAFE' }); }
      if (!evSt.isFile() || evSt.isSymbolicLink() || evSt.nlink !== 1 || (evSt.mode & 0o777) !== 0o444 || evSt.size <= 0 || evSt.size > 4 * 1024 * 1024) {
        throw Object.assign(new Error('evidence entry unsafe'), { code: 'GENERATION_GATE_UNSAFE' });
      }
      evidence.push(m[1]); continue;
    }
    if (!name.endsWith('.json')) throw Object.assign(new Error('unknown journal entry'), { code: 'GENERATION_GATE_UNSAFE' });
    if ((m = intentRe.exec(name))) { initial.push(m[1]); continue; }
    throw Object.assign(new Error('invalid journal entry'), { code: 'GENERATION_GATE_UNSAFE' });
  }
  if (new Set(initial).size !== initial.length) throw Object.assign(new Error('duplicate intent'), { code: 'GENERATION_GATE_UNSAFE' });
  if (new Set(evidence).size !== evidence.length) throw Object.assign(new Error('duplicate evidence'), { code: 'GENERATION_GATE_UNSAFE' });
  return { exists: true, dir, initial, evidence };
}

function abandonedCandidateCondition(requireActiveReceipt) {
  return `EXISTS (
    SELECT 1 FROM instance_managed_candidate_abandon a
    JOIN instance_migration_txn abandoned ON abandoned.migration_id=a.migration_id
    JOIN instance_core_receipt r ON r.id=a.old_receipt_id AND r.instance_id=a.instance_id
    WHERE a.migration_id=m.id AND a.instance_id=m.instance_id AND m.state='rolled_back' AND abandoned.phase='rolled_back'
      AND r.status IN ('active','superseded') ${requireActiveReceipt ? "AND r.status='active'" : ''}
      AND abandoned.commit_nonce IS NULL AND abandoned.java_snapshot_json IS NULL
      AND abandoned.java_runtime_id IS NULL AND abandoned.trial_attestation_id IS NULL
      AND abandoned.old_receipt_id=a.old_receipt_id
      AND m.updated_at_ms=a.reverted_at_ms AND abandoned.updated_at_ms=a.reverted_at_ms
      AND CASE WHEN json_valid(abandoned.backup_manifest_json) THEN json_extract(abandoned.backup_manifest_json,'$.sourceDigest') END=a.source_tree_sha256
      AND CASE WHEN json_valid(abandoned.backup_manifest_json) THEN json_extract(abandoned.backup_manifest_json,'$.kind') END='managed-candidate-v1'
  )`;
}

function candidateMigration(db, instanceId, intent) {
  const rows = db.prepare(`SELECT m.id AS migration_id
    FROM instance_migration m JOIN instance_migration_txn t ON t.migration_id=m.id
    WHERE m.instance_id=? AND (t.commit_nonce=? OR t.old_receipt_id=? OR t.new_receipt_id=?)
      AND NOT ${abandonedCandidateCondition(false)}`).all(
    instanceId, intent.nonce, intent.oldReceiptId, intent.newReceiptId,
  );
  return rows.map((r) => r.migration_id);
}

function withoutJournal(db, instanceId, reason) {
  try {
    // A missing journal can be loss of evidence. The sole exemption is a
    // verified terminal abandonment before Java binding or any native move.
    const migrated = db.prepare(`SELECT 1 AS present FROM instance_migration m
      WHERE m.instance_id=? AND NOT ${abandonedCandidateCondition(true)} LIMIT 1`).get(instanceId);
    if (migrated) return result('block', 'JOURNAL_MISSING_UNPROVEN', { instanceId });
  } catch { return result('block', 'DB_CANDIDATE_LOOKUP_FAILED', { instanceId }); }
  return result('allow', reason, { instanceId });
}

export async function evaluateGenerationStartupGate({ db, instanceId, journalRoot } = {}) {
  if (!db || typeof db.prepare !== 'function') fail('GENERATION_GATE_INVALID', '需要 SQLite db');
  if (typeof instanceId !== 'string' || !UUID_RE.test(instanceId)) fail('GENERATION_GATE_INVALID', 'instanceId 必须是 UUID');
  let rollback;
  try { rollback = readPostpublishRollback(db, instanceId); }
  catch { return result('block', 'POSTPUBLISH_ROLLBACK_LOOKUP_FAILED', { instanceId }); }
  if (rollback?.state === 'moving') return result('block', 'POSTPUBLISH_ROLLBACK_PENDING', { instanceId });
  let root;
  try { root = await canonicalRoot(journalRoot); }
  catch { return result('block', 'JOURNAL_ROOT_UNSAFE', { instanceId }); }
  if (!root.exists) return withoutJournal(db, instanceId, 'NO_JOURNAL_ROOT');
  let discovered;
  try { discovered = await discover(journalRoot, instanceId); }
  catch (e) { return result('block', e.code ?? 'JOURNAL_UNSAFE', { instanceId }); }
  if (!discovered.exists) return withoutJournal(db, instanceId, 'NO_INTENT');
  if (discovered.initial.length === 0 && discovered.evidence.length > 0) return result('block', 'EVIDENCE_WITHOUT_INTENT', { instanceId });
  if (discovered.initial.length === 0) return result('block', 'JOURNAL_WITHOUT_INTENT', { instanceId });
  if (discovered.initial.length > 1) return result('block', 'MULTIPLE_INTENTS', { instanceId });
  if (discovered.evidence.some((n) => n !== discovered.initial[0])) return result('block', 'EVIDENCE_INTENT_MISMATCH', { instanceId, nonce: discovered.initial[0] });

  const nonce = discovered.initial[0];
  let initial; let phases; let rollbackVerifier;
  try {
    // Always check the DB and discover pending intents. Load the proof readers
    // only for an actual journal, before observing its contents.
    const { readGenerationIntent, readGenerationPhases } = await import('./new-instance-generation-journal.js');
    if (rollback) rollbackVerifier = await import('./generation-postpublish-rollback.js');
    initial = await readGenerationIntent({ journalParent: journalRoot, instanceId, nonce });
    phases = await readGenerationPhases({ journalParent: journalRoot, instanceId, nonce });
  } catch (e) {
    return result('block', e.code ?? 'JOURNAL_UNREADABLE', { instanceId, nonce });
  }
  const intent = initial.intent;
  let candidates;
  try { candidates = candidateMigration(db, instanceId, intent); }
  catch { return result('block', 'DB_CANDIDATE_LOOKUP_FAILED', { instanceId, nonce, phase: phases.latestPhase }); }
  if (candidates.length === 0) return result('block', 'PENDING_NO_DB_MIGRATION', { instanceId, nonce, phase: phases.latestPhase });
  if (candidates.length > 1) return result('block', 'AMBIGUOUS_DB_MIGRATION', { instanceId, nonce, phase: phases.latestPhase });
  if (rollback) {
    const migrationId = candidates[0];
    const verified = rollbackVerifier.verifyCompletedPostpublishRollback({
      db, dataDir: path.dirname(journalRoot), row: rollback, phases, instanceId, migrationId,
    });
    return result(verified ? 'allow' : 'block',
      verified ? 'POSTPUBLISH_ROLLBACK_VERIFIED' : 'POSTPUBLISH_ROLLBACK_UNPROVEN',
      { instanceId, nonce, migrationId, phase: phases.latestPhase });
  }
  const dbState = projectGenerationDbState({ db, instanceId, migrationId: candidates[0], intentNonce: intent.nonce });
  const finalized = dbState.db === 'new_committed'
    && (phases.latestPhase === 'db_committed' || phases.latestPhase === 'cleanup_done');
  if (finalized) {
    // DB says committed, but this gate has no durable whole-tree filesystem proof.
    // Never allow on DB+journal alone; a future real FS observer proof must be
    // separately reviewed (not a naive injected allow).
    return result('block', 'FINALIZED_UNPROVEN', { instanceId, nonce, migrationId: candidates[0], phase: phases.latestPhase, db: dbState.db });
  }
  return result('block', 'PENDING_GENERATION', {
    instanceId, nonce, migrationId: candidates.length === 1 ? candidates[0] : null,
    phase: phases.latestPhase, db: dbState.db, reclaimable: false,
  });
}
