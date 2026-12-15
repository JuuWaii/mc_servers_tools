import fs from 'node:fs';
import { managedPublishAvailable } from './generation-native-move.js';

// Recovery, readiness checks and history reads do not require the migration
// writers. Pin the canonical root during startup, as for eager construction.
export function createMigrationAccess(options) {
  const { db, dataDir, instanceLocks } = options;
  const expectedRoot = fs.realpathSync(dataDir);
  let writers;
  return {
    isAvailable: managedPublishAvailable,
    list: instanceId => listMigrations(db, instanceId),
    async commands(authorize) {
      if (!writers) {
        const [{ MigrationService }, { createManagedMigrationOperations }] = await Promise.all([
          import('./migration-service.js'), import('./managed-migration-operations.js'),
        ]);
        // Every first caller must still be authorized after loading. Commit
        // one shared pair without an await, including for concurrent requests.
        authorize();
        if (!writers) {
          const migrationService = new MigrationService({ ...options, locks: instanceLocks, legacyDirectoryConfirm: false });
          const managedMigrations = createManagedMigrationOperations({ ...options, expectedRoot, migrationService });
          writers = { migrationService, managedMigrations };
        }
      }
      return writers;
    },
  };
}

export function classifyMigrationTrialStdout(window) {
  if(/(?:^|\n)(?:\u001b\[[0-9;]*m)*\[(?:(?:\d{2}:\d{2}:\d{2}) INFO|Server thread\/INFO)\]: Done \([0-9.]+s\)! For help, type "help"(?:\u001b\[[0-9;]*m)*\r?\n/.test(window)) return 'mc-ready';
  return /(?:^|\n)READY\r?\n/.test(window)?'process-ready':null;
}

export function listMigrations(db, instanceId) {
  return db
    .prepare('SELECT * FROM instance_migration WHERE instance_id = ? ORDER BY created_at_ms DESC')
    .all(instanceId)
    .map(migrationRow);
}

export function migrationRow(r) {
  return {
    id: r.id,
    instanceId: r.instance_id,
    fromMcVersion: r.from_mc_version,
    fromCore: r.from_core,
    fromCoreVersion: r.from_core_version,
    toMcVersion: r.to_mc_version,
    toCore: r.to_core,
    toCoreVersion: r.to_core_version,
    state: r.state,
    candidateDir: r.candidate_dir,
    backupDir: r.backup_dir,
    compatibility: r.compatibility_json ? JSON.parse(r.compatibility_json) : null,
    artifact: r.artifact_json ? JSON.parse(r.artifact_json) : null,
    trialState: r.trial_state,
    trialEvidence: r.trial_evidence,
    trialAtMs: r.trial_at_ms,
    trialPid: r.trial_pid,
    trialPort: r.trial_port,
    trialQuality: r.trial_quality,
    createdAtMs: r.created_at_ms,
    updatedAtMs: r.updated_at_ms,
  };
}
