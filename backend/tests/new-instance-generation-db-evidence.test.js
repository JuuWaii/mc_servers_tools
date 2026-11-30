import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { openDatabase } from '../db/database.js';
import { InstanceRepository, AuditRepository } from '../db/repositories.js';
import { EventBus } from '../server/events.js';
import { InstanceService } from '../runtime/instance-service.js';
import { projectGenerationDbState } from '../runtime/new-instance-generation-db-evidence.js';

const MIGRATIONS = fileURLToPath(new URL('../db/migrations/', import.meta.url));
const U = (n) => `01a00000-0000-7000-8000-${String(n).padStart(12, '0')}`;
const SHA = (c) => c.repeat(64);
function setup() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mc001-r66-db-'));
  const db = openDatabase(path.join(dir, 'data/mc001.sqlite'), MIGRATIONS);
  const bus = new EventBus({ bufferSize: 10 });
  const instances = new InstanceRepository(db); const audit = new AuditRepository(db);
  const instanceService = new InstanceService({ instances, audit, bus, dataDir: dir });
  const instance = instanceService.create({ name: 'r66', mcVersion: '1.20.4', core: 'vanilla', port: 37066 });
  const ids = { instanceId: instance.id, migrationId: U(100), oldReceiptId: U(101), newReceiptId: U(102), nonce: U(103) };
  return { dir, db, instance, ids };
}
function insertReceipt(db, { id, instanceId, core, version, status, migrationId, supersededAtMs = null }) {
  db.prepare(`INSERT INTO instance_core_receipt
    (id,instance_id,receipt_version,provider,instance_core,game_version,artifact_sha256,artifact_size,
     artifact_path_relative,artifact_source_url,installer_version,status,migration_id,created_at_ms,superseded_at_ms)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
    id, instanceId, 1, core === 'vanilla' ? 'mojang' : 'paper', core, version, SHA('a'), 1,
    'server/server.jar', 'https://piston-data.mojang.com/x/server.jar', 'r66-fixture', status, migrationId, Date.now(), supersededAtMs,
  );
}
function insertMigration(db, ids, { state, fromCore = 'vanilla', fromVersion = '1.20.4', toCore = 'paper', toVersion = '1.20.4' }) {
  const now = Date.now();
  db.prepare(`INSERT INTO instance_migration
    (id,instance_id,from_mc_version,from_core,from_core_version,to_mc_version,to_core,to_core_version,state,candidate_dir,backup_dir,compatibility_json,created_at_ms,updated_at_ms)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
    ids.migrationId, ids.instanceId, fromVersion, fromCore, fromVersion, toVersion, toCore, toVersion, state, '/tmp/candidate', null, '{}', now, now,
  );
}
function insertTxn(db, ids, { phase, oldReceiptId = ids.oldReceiptId, newReceiptId = null, commitNonce = null, toCore = 'paper', toVersion = '1.20.4' }) {
  const now = Date.now();
  db.prepare(`INSERT INTO instance_migration_txn
    (migration_id,phase,provider,target_core,target_version,artifact_sha256,artifact_size,artifact_source_url,
     candidate_jar_sha256,old_receipt_id,new_receipt_id,operation_id,commit_nonce,created_at_ms,updated_at_ms)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
    ids.migrationId, phase, 'paper', toCore, toVersion, SHA('b'), 1, 'https://fill-data.papermc.io/x/paper.jar',
    SHA('b'), oldReceiptId, newReceiptId, 'op-r66', commitNonce, now, now,
  );
}

test('Round66 DB projection: old and new_committed from real receipt + metadata + nonce/phase', () => {
  const s = setup();
  try {
    insertMigration(s.db, s.ids, { state: 'prepared' });
    insertReceipt(s.db, { id: s.ids.oldReceiptId, instanceId: s.ids.instanceId, core: 'vanilla', version: '1.20.4', status: 'active', migrationId: s.ids.migrationId });
    insertTxn(s.db, s.ids, { phase: 'promoted' });
    let p = projectGenerationDbState({ db: s.db, instanceId: s.ids.instanceId, migrationId: s.ids.migrationId, intentNonce: s.ids.nonce });
    assert.equal(p.db, 'old'); assert.equal(p.authorization, false); assert.equal(p.noWrites, true); assert.equal(p.publicationAuthorized, false);
    assert.equal(Object.isFrozen(p), true); assert.equal(Object.isFrozen(p.evidence), true); assert.equal(Object.isFrozen(p.evidence.receipts), true);
    // New committed fixture: source receipt superseded, target active, switched + receipt_committed + nonce.
    s.db.prepare("UPDATE instance_core_receipt SET status='superseded', superseded_at_ms=? WHERE id=?").run(Date.now(), s.ids.oldReceiptId);
    insertReceipt(s.db, { id: s.ids.newReceiptId, instanceId: s.ids.instanceId, core: 'paper', version: '1.20.4', status: 'active', migrationId: s.ids.migrationId });
    s.db.prepare("UPDATE instance_migration SET state='switched' WHERE id=?").run(s.ids.migrationId);
    s.db.prepare('UPDATE instance_migration_txn SET phase=?, new_receipt_id=?, commit_nonce=? WHERE migration_id=?').run('receipt_committed', s.ids.newReceiptId, s.ids.nonce, s.ids.migrationId);
    s.db.prepare("UPDATE instance SET core='paper', mc_version='1.20.4', core_version='1.20.4' WHERE id=?").run(s.ids.instanceId);
    p = projectGenerationDbState({ db: s.db, instanceId: s.ids.instanceId, migrationId: s.ids.migrationId, intentNonce: s.ids.nonce });
    assert.equal(p.db, 'new_committed'); assert.equal(p.evidence.txn.commitNonceMatches, true);
    assert.equal(p.evidence.instance.core, 'paper'); assert.equal(p.publicationAuthorized, false);
    console.log('ROUND66-DB-PROJECTION ' + JSON.stringify({ old: true, newCommitted: true, authorization: false, noWrites: true }));
  } finally { s.db.close(); fs.rmSync(s.dir, { recursive: true, force: true }); }
});

test('Round66 DB projection: nonce/partial/active mismatch ambiguous; no writes; strict IDs', () => {
  const s = setup();
  try {
    insertMigration(s.db, s.ids, { state: 'prepared' });
    insertReceipt(s.db, { id: s.ids.oldReceiptId, instanceId: s.ids.instanceId, core: 'vanilla', version: '1.20.4', status: 'active', migrationId: s.ids.migrationId });
    insertTxn(s.db, s.ids, { phase: 'promoted' });
    const before = s.db.prepare('SELECT count(*) c FROM instance_core_receipt').get().c;
    let p = projectGenerationDbState({ db: s.db, instanceId: s.ids.instanceId, migrationId: s.ids.migrationId, intentNonce: U(999) });
    assert.equal(p.db, 'old');
    // Old-state with any commit_nonce must NOT be old.
    s.db.prepare('UPDATE instance_migration_txn SET commit_nonce=? WHERE migration_id=?').run(U(997), s.ids.migrationId);
    p = projectGenerationDbState({ db: s.db, instanceId: s.ids.instanceId, migrationId: s.ids.migrationId, intentNonce: s.ids.nonce });
    assert.equal(p.db, 'new_partial');
    s.db.prepare('UPDATE instance_migration_txn SET commit_nonce=NULL WHERE migration_id=?').run(s.ids.migrationId);
    // Historical old receipt may have NULL migration_id; still valid old.
    s.db.prepare('UPDATE instance_core_receipt SET migration_id=NULL WHERE id=?').run(s.ids.oldReceiptId);
    p = projectGenerationDbState({ db: s.db, instanceId: s.ids.instanceId, migrationId: s.ids.migrationId, intentNonce: s.ids.nonce });
    assert.equal(p.db, 'old');
    // New active but committed phase/nonce mismatch => partial.
    s.db.prepare("UPDATE instance_core_receipt SET status='superseded' WHERE id=?").run(s.ids.oldReceiptId);
    insertReceipt(s.db, { id: s.ids.newReceiptId, instanceId: s.ids.instanceId, core: 'paper', version: '1.20.4', status: 'active', migrationId: s.ids.migrationId });
    s.db.prepare('UPDATE instance_migration_txn SET phase=?, new_receipt_id=?, commit_nonce=? WHERE migration_id=?').run('receipt_committed', s.ids.newReceiptId, U(998), s.ids.migrationId);
    s.db.prepare("UPDATE instance SET core='paper', mc_version='1.20.4' WHERE id=?").run(s.ids.instanceId);
    p = projectGenerationDbState({ db: s.db, instanceId: s.ids.instanceId, migrationId: s.ids.migrationId, intentNonce: s.ids.nonce });
    assert.equal(p.db, 'new_partial');
    // New receipt core/game/migration mismatch remains partial, never committed.
    s.db.prepare("UPDATE instance_core_receipt SET instance_core='vanilla', game_version='1.21.9', migration_id='wrong' WHERE id=?").run(s.ids.newReceiptId);
    p = projectGenerationDbState({ db: s.db, instanceId: s.ids.instanceId, migrationId: s.ids.migrationId, intentNonce: s.ids.nonce });
    assert.equal(p.db, 'new_partial');
    assert.equal(s.db.prepare('SELECT count(*) c FROM instance_core_receipt').get().c, before + 1, 'projection wrote no receipt rows');
    assert.throws(() => projectGenerationDbState({ db: s.db, instanceId: 'x', migrationId: s.ids.migrationId, intentNonce: s.ids.nonce }), (e) => e.code === 'GENERATION_DB_INVALID');
    // Missing txn => unknown, not inferred.
    s.db.prepare('DELETE FROM instance_migration_txn WHERE migration_id=?').run(s.ids.migrationId);
    p = projectGenerationDbState({ db: s.db, instanceId: s.ids.instanceId, migrationId: s.ids.migrationId, intentNonce: s.ids.nonce });
    assert.equal(p.db, 'unknown');
  } finally { s.db.close(); fs.rmSync(s.dir, { recursive: true, force: true }); }
});
