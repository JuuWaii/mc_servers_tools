// Round46 harness contract test: real candidate_ready + runtime binding, real
// lock held across async callback; no observer/game spawn; no fake attestation.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { withCandidateState } from './round46-paper-migration-state.mjs';

test('Round46 harness: candidate_ready/runtime snapshot + same lock across await; no game', async () => {
  const base = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'mc001-r46-state-'));
  try {
    await withCandidateState(base, async (state) => {
      assert.equal(state.lockToken.length > 0, true);
      assert.equal(state.migrationId.length > 0, true);
      assert.equal(state.instanceId, state.instance.id);
      assert.equal(state.candidateRoot, state.candidateCwd);
      assert.match(state.candidateCwd, /migration-staging/);
      assert.equal(state.txnOperationId, state.operationId);
      assert.equal(typeof state.assertOldInstanceUnchanged, 'function');
      assert.equal(state.assertOldInstanceUnchanged(), true);
      assert.equal(fs.statSync(state.candidateJarPath).mode & 0o777, 0o444);
      assert.equal(state.candidateSha256, 'cabed3ae77cf55deba7c7d8722bc9cfd5e991201c211665f9265616d9fe5c77b');
      assert.equal(state.runtimeSnapshot.runtimeId, state.runtimeId);
      assert.equal(state.runtimeSnapshot.version, '17.0.21+9');
      assert.match(state.runtimeSnapshot.runtimeSha256, /^[0-9a-f]{64}$/);
      const row = state.db.prepare('SELECT phase,java_runtime_id,java_snapshot_json,operation_id FROM instance_migration_txn WHERE migration_id=?').get(state.migrationId);
      assert.equal(row.phase, 'candidate_ready');
      assert.equal(row.java_runtime_id, state.runtimeId);
      assert.equal(row.operation_id, state.operationId);
      assert.equal(state.db.prepare('SELECT count(*) c FROM instance_process WHERE instance_id=?').get(state.instance.id).c, 0);
      // Same real lock must remain held across an await; no DB/lock mutation.
      const lock1 = state.db.prepare('SELECT owner_token FROM instance_operation_lock WHERE instance_id=?').get(state.instance.id);
      assert.equal(lock1.owner_token, state.lockToken);
      await new Promise((r) => setTimeout(r, 50));
      assert.equal(state.assertOldInstanceUnchanged(), true, 'old instance unchanged, scratch separate');
      const lock2 = state.db.prepare('SELECT owner_token FROM instance_operation_lock WHERE instance_id=?').get(state.instance.id);
      assert.equal(lock2.owner_token, state.lockToken);
      await assert.rejects(() => state.attest({}), /ROUND46_EVIDENCE_REQUIRED/);
      const after = state.db.prepare('SELECT phase,java_runtime_id,java_snapshot_json,operation_id FROM instance_migration_txn WHERE migration_id=?').get(state.migrationId);
      assert.deepEqual(after, row);
      console.log('ROUND46-HARNESS ' + JSON.stringify({ migrationId: state.migrationId, candidateSha: state.candidateSha256, runtimeId: state.runtimeId, java: state.runtimeSnapshot.version, sameLockAcrossAwait: true, evidenceInjected: false, gameStarted: false, observerSpawned: false }));
    });
  } finally { fs.rmSync(base, { recursive: true, force: true }); }
});
