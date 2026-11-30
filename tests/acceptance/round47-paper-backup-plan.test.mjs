// Round47 guard test: incomplete injected evidence is rejected before attestation;
// no handcrafted evidence / no game. Real backup/plan run needs Lead observer.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { withCandidateState } from './round46-paper-migration-state.mjs';
import { runBackupPlan } from './round47-paper-backup-plan.mjs';

test('Round47 backup/plan harness rejects incomplete evidence before attestation; no game', async () => {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'mc001-r47-plan-')));
  try {
    await withCandidateState(base, async (state) => {
      const before = state.db.prepare('SELECT * FROM instance_migration_txn WHERE migration_id=?').get(state.migrationId);
      await assert.rejects(() => runBackupPlan(state, { evidenceId: 'incomplete' }), (e) => /^ROUND47_/.test(String(e.code ?? '')));
      const after = state.db.prepare('SELECT * FROM instance_migration_txn WHERE migration_id=?').get(state.migrationId);
      assert.deepEqual(after, before);
      assert.equal(after.phase, 'candidate_ready');
      assert.equal(state.db.prepare('SELECT count(*) c FROM instance_migration_trial_attestation WHERE migration_id=?').get(state.migrationId).c, 0);
      assert.equal(state.assertOldInstanceUnchanged(), true);
      console.log('ROUND47-BACKUP-PLAN-GUARD ' + JSON.stringify({ rejectedIncompleteEvidence: true, phase: after.phase, attestationRows: 0, gameStarted: false }));
    });
  } finally { fs.rmSync(base, { recursive: true, force: true }); }
});
