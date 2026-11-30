// Read-only migration integrity classifier (task47 diagnostic slice). It does NOT
// stat/hash files, create receipts or mutate migration state. Until a producer
// exists, EVERY switched migration is recovery_required — even a plausible
// receipt_committed pair is diagnostic only and must not open start.
const IN_PROGRESS_PHASES = new Set(['candidate_ready', 'trial_attested', 'switch_intent']);
const RECOVERY_PHASES = new Set(['backup_ready', 'promoted', 'failed', 'recovery_required']);
const SOURCE_TO_CORE = {
  mojang: 'vanilla', paper: 'paper', folia: 'folia', purpur: 'purpur',
  fabric: 'fabric', forge: 'forge', neoforge: 'neoforge',
};
const ACTIVE_STATES = new Set(['prepared', 'switched']);

function result(status, { startAllowed = false, reasonCode = 'MIGRATION_RECOVERY_REQUIRED', migrationId = null, reason = null } = {}) {
  return { status, active: !startAllowed, startAllowed, reasonCode: startAllowed ? null : reasonCode, migrationId, reason };
}

export function classifyMigrationIntegrity(db, instanceId) {
  // Deterministic ordering; same timestamp ties broken by id. Any additional
  // active migration row is ambiguous and fails closed rather than guessing.
  const rows = db.prepare(`SELECT id, state, from_mc_version, from_core, to_mc_version, to_core, created_at_ms
    FROM instance_migration WHERE instance_id = ? ORDER BY created_at_ms DESC, id DESC`).all(instanceId);
  if (rows.length === 0) return result('none', { startAllowed: true });
  const latest = rows[0];
  const othersActive = rows.slice(1).filter((r) => ACTIVE_STATES.has(r.state));
  if (othersActive.length > 0) {
    return result('recovery_required', {
      migrationId: latest.id, reason: latest.state === 'rolled_back'
        ? 'older_pending_migration_entries' : 'multiple_active_migration_entries',
    });
  }
  const txn = db.prepare('SELECT * FROM instance_migration_txn WHERE migration_id = ?').get(latest.id) ?? null;
  const receipt = db.prepare(`SELECT id, migration_id, provider, game_version, artifact_sha256, artifact_size
    FROM instance_core_receipt WHERE instance_id = ? AND status = 'active'`).get(instanceId) ?? null;
  const instance = db.prepare('SELECT id, core, mc_version FROM instance WHERE id = ?').get(instanceId) ?? null;

  if (latest.state === 'rolled_back') {
    // A rolled-back row must not carry an active switch journal.
    if (txn && txn.phase !== 'rolled_back') {
      return result('recovery_required', { migrationId: latest.id, reason: 'rolled_back_with_active_journal' });
    }
    return result('rolled_back', { startAllowed: true, migrationId: latest.id });
  }
  if (!txn) {
    return result(latest.state === 'switched' ? 'legacy_switched' : 'recovery_required', {
      migrationId: latest.id,
      reason: latest.state === 'switched' ? 'legacy_switched_without_journal' : 'migration_journal_missing',
    });
  }
  if (latest.state === 'prepared') {
    if (IN_PROGRESS_PHASES.has(txn.phase)) {
      return result('in_progress', { migrationId: latest.id, reasonCode: 'MIGRATION_IN_PROGRESS' });
    }
    if (txn.phase === 'backup_ready' || txn.phase === 'promoted') {
      return result('recovery_required', { migrationId: latest.id, reason: 'migration_in_unproven_switch_phase' });
    }
    return result('recovery_required', { migrationId: latest.id, reason: 'migration_prepared_invalid_phase' });
  }
  if (latest.state === 'switched') {
    // No producer exists yet. Do not trust txn link, receipt, hashes or sizes
    // for start; classify diagnostics only and keep the instance blocked.
    let reason = 'switched_committed_untrusted_no_producer';
    if (txn.phase !== 'receipt_committed') reason = 'switched_without_committed_journal';
    else if (!receipt) reason = 'switched_missing_active_receipt';
    else if (txn.new_receipt_id && receipt.id !== txn.new_receipt_id) reason = 'switched_receipt_id_mismatch';
    else if (!instance) reason = 'instance_missing';
    else {
      const providerCore = SOURCE_TO_CORE[txn.provider ?? receipt.provider] ?? null;
      if (instance.core !== providerCore) reason = 'switched_instance_core_provider_mismatch';
      else if (receipt.migration_id !== latest.id) reason = 'switched_receipt_migration_mismatch';
      else if (txn.artifact_sha256 && receipt.artifact_sha256 !== txn.artifact_sha256) reason = 'switched_receipt_hash_mismatch';
      else if (txn.artifact_size && receipt.artifact_size !== txn.artifact_size) reason = 'switched_receipt_size_mismatch';
      else if (txn.target_version && instance.mc_version !== txn.target_version) reason = 'switched_instance_version_mismatch';
    }
    return result('legacy_switched', { migrationId: latest.id, reason });
  }
  return result('recovery_required', { migrationId: latest.id, reason: 'migration_state_unknown' });
}
