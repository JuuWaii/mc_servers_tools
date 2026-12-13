// Round66 private READ-ONLY SQLite projection for ADR 0008 generation commit
// evidence. One joined SELECT (coherent SQLite snapshot) derives db old/new/
// partial/unknown from real receipt + instance metadata + txn phase/nonce.
// No writes, markers, schema migrations, FS, HTTP, or publication authorization.
export function readPostpublishRollback(db, instanceId) {
  return db.prepare('SELECT * FROM instance_generation_postpublish_rollback WHERE instance_id=?').get(instanceId);
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
function fail(code, message) { const e = new Error(message); e.code = code; throw e; }
function deepFreeze(v) {
  if (v && typeof v === 'object' && !Object.isFrozen(v)) {
    for (const k of Object.keys(v)) deepFreeze(v[k]);
    Object.freeze(v);
  }
  return v;
}
function evidenceOf(row, ids) {
  if (!row) return { instanceId: ids.instanceId, migrationId: ids.migrationId, intentNonce: ids.intentNonce, instance: null, migration: null, txn: null, receipts: null };
  return {
    instanceId: ids.instanceId, migrationId: ids.migrationId, intentNonce: ids.intentNonce,
    instance: row.i_id ? { core: row.i_core, mcVersion: row.i_mc_version, coreVersion: row.i_core_version, state: row.i_state } : null,
    migration: row.m_id ? { state: row.m_state, fromCore: row.m_from_core, fromVersion: row.m_from_mc_version, toCore: row.m_to_core, toVersion: row.m_to_mc_version } : null,
    txn: row.t_migration_id ? { phase: row.t_phase, oldReceiptId: row.t_old_receipt_id ?? null, newReceiptId: row.t_new_receipt_id ?? null, commitNoncePresent: Boolean(row.t_commit_nonce), commitNonceMatches: row.t_commit_nonce === ids.intentNonce } : null,
    receipts: {
      activeId: row.ar_id ?? null, activeCore: row.ar_core ?? null, activeGame: row.ar_game ?? null,
      oldId: row.old_id ?? null, oldStatus: row.old_status ?? null, oldCore: row.old_core ?? null, oldGame: row.old_game ?? null, oldMigrationId: row.old_migration_id ?? null,
      newId: row.new_id ?? null, newStatus: row.new_status ?? null, newCore: row.new_core ?? null, newGame: row.new_game ?? null, newMigrationId: row.new_migration_id ?? null,
    },
  };
}
function result(db, reason, evidence) {
  if (db !== 'old' && db !== 'new_committed' && db !== 'new_partial' && db !== 'unknown') throw new Error('invalid db projection');
  return deepFreeze({ status: 'generation_db_evidence', db, reason, evidence, observedOnly: true, authorization: false, publicationAuthorized: false, noWrites: true, powerLossDurabilityProven: false });
}

export function projectGenerationDbState({ db, instanceId, migrationId, intentNonce } = {}) {
  if (!db || typeof db.prepare !== 'function') fail('GENERATION_DB_INVALID', '需要 SQLite db');
  for (const [v, label] of [[instanceId, 'instanceId'], [migrationId, 'migrationId'], [intentNonce, 'intentNonce']]) {
    if (typeof v !== 'string' || !UUID_RE.test(v)) fail('GENERATION_DB_INVALID', `${label} 必须是 UUID`);
  }
  // Single joined SELECT: one coherent SQLite read snapshot; no independent
  // SELECTs that could observe a mixed phase/receipt state.
  const row = db.prepare(`SELECT
      i.id AS i_id, i.mc_version AS i_mc_version, i.core AS i_core, i.core_version AS i_core_version, i.state AS i_state,
      m.id AS m_id, m.instance_id AS m_instance_id, m.state AS m_state, m.from_core AS m_from_core,
      m.from_mc_version AS m_from_mc_version, m.to_core AS m_to_core, m.to_mc_version AS m_to_mc_version,
      t.migration_id AS t_migration_id, t.phase AS t_phase, t.old_receipt_id AS t_old_receipt_id,
      t.new_receipt_id AS t_new_receipt_id, t.commit_nonce AS t_commit_nonce,
      ar.id AS ar_id, ar.status AS ar_status, ar.instance_core AS ar_core, ar.game_version AS ar_game, ar.migration_id AS ar_migration_id,
      old.id AS old_id, old.status AS old_status, old.instance_core AS old_core, old.game_version AS old_game, old.migration_id AS old_migration_id,
      nw.id AS new_id, nw.status AS new_status, nw.instance_core AS new_core, nw.game_version AS new_game, nw.migration_id AS new_migration_id
    FROM instance i
    LEFT JOIN instance_migration m ON m.id = ? AND m.instance_id = i.id
    LEFT JOIN instance_migration_txn t ON t.migration_id = m.id
    LEFT JOIN instance_core_receipt ar ON ar.instance_id = i.id AND ar.status = 'active'
    LEFT JOIN instance_core_receipt old ON old.id = t.old_receipt_id AND old.instance_id = i.id
    LEFT JOIN instance_core_receipt nw ON nw.id = t.new_receipt_id AND nw.instance_id = i.id
    WHERE i.id = ?`).get(migrationId, instanceId);
  const ids = { instanceId, migrationId, intentNonce };
  const evidence = evidenceOf(row, ids);
  if (!row) return result('unknown', 'INSTANCE_NOT_FOUND', evidence);
  if (!row.m_id || row.m_instance_id !== instanceId) return result('unknown', 'MIGRATION_NOT_FOUND_OR_FOREIGN', evidence);
  if (!row.t_migration_id) return result('unknown', 'TXN_MISSING', evidence);

  // Old requires a truly precommit journal: any commit_nonce (even another value)
  // means old cannot be inferred.
  const oldPrecommit = row.t_phase !== 'receipt_committed' && row.t_commit_nonce === null;
  const oldReceiptValid = Boolean(row.ar_id && row.ar_id === row.t_old_receipt_id && row.old_status === 'active'
    && row.old_core === row.m_from_core && row.old_game === row.m_from_mc_version);
  const noNewActive = !row.new_id || row.new_status !== 'active';
  if (row.m_state === 'prepared' && oldPrecommit && oldReceiptValid && noNewActive
    && row.i_core === row.m_from_core && row.i_mc_version === row.m_from_mc_version) {
    return result('old', 'ACTIVE_OLD_RECEIPT_SOURCE_METADATA_PRECOMMIT_NO_NONCE', evidence);
  }
  // New committed requires receipt identity/core/game/migration and instance to
  // metadata to all match migration target + exact intent nonce.
  const newReceiptValid = Boolean(row.ar_id && row.new_id && row.new_status === 'active'
    && row.ar_id === row.new_id && row.ar_id === row.t_new_receipt_id
    && row.new_migration_id === migrationId
    && row.new_core === row.m_to_core && row.new_game === row.m_to_mc_version
    && row.ar_core === row.m_to_core && row.ar_game === row.m_to_mc_version);
  if (row.m_state === 'switched' && row.t_phase === 'receipt_committed' && row.t_commit_nonce === intentNonce
    && newReceiptValid && row.old_status === 'superseded'
    && row.i_core === row.m_to_core && row.i_mc_version === row.m_to_mc_version) {
    return result('new_committed', 'ACTIVE_NEW_RECEIPT_TARGET_METADATA_NONCE', evidence);
  }
  if (!row.ar_id) return result('unknown', 'NO_ACTIVE_RECEIPT', evidence);
  if (row.new_id || row.t_new_receipt_id || row.t_phase === 'receipt_committed' || row.t_commit_nonce !== null) {
    return result('new_partial', 'NEW_RECEIPT_OR_COMMITTED_PHASE_OR_NONCE_INCONSISTENT', evidence);
  }
  return result('unknown', 'ACTIVE_RECEIPT_DOES_NOT_MATCH_OLD_OR_NEW', evidence);
}
