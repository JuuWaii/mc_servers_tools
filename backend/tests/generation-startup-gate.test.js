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
import { persistGenerationIntent, appendGenerationPhase } from '../runtime/new-instance-generation-journal.js';
import { evaluateGenerationStartupGate } from '../runtime/generation-startup-gate.js';

const MIGRATIONS = fileURLToPath(new URL('../db/migrations/', import.meta.url));
const U = (n) => `01a00000-0000-7000-8000-${String(n).padStart(12, '0')}`;
const SHA = (x) => x.repeat(64).slice(0, 64);
function ids(n = 0) { return { instanceId: U(1 + n), nonce: U(9 + n), oldGenerationId: U(2 + n), newGenerationId: U(3 + n), oldReceiptId: U(4 + n), newReceiptId: U(5 + n), migrationId: U(6 + n) }; }
function temp() { return fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'mc001-r71-gate-'))); }
function setupDb(dir, i) {
  const db = openDatabase(path.join(dir, 'data/mc001.sqlite'), MIGRATIONS);
  const bus = new EventBus({ bufferSize: 10 });
  const instances = new InstanceRepository(db); const audit = new AuditRepository(db);
  const service = new InstanceService({ instances, audit, bus, dataDir: dir });
  const instance = service.create({ name: `r71-${i.instanceId}`, mcVersion: '1.21.4', core: 'paper', port: 37075 + Math.floor(Math.random() * 1000) });
  i.instanceId = instance.id;
  const now = Date.now();
  db.prepare(`INSERT INTO instance_migration
    (id,instance_id,from_mc_version,from_core,from_core_version,to_mc_version,to_core,to_core_version,state,candidate_dir,backup_dir,compatibility_json,created_at_ms,updated_at_ms)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(i.migrationId, instance.id, '1.21.4', 'paper', '1.21.4', '1.21.5', 'paper', '1.21.5', 'prepared', path.join(dir, 'candidate'), null, '{}', now, now);
  db.prepare(`INSERT INTO instance_core_receipt
    (id,instance_id,receipt_version,provider,instance_core,game_version,artifact_sha256,artifact_size,artifact_path_relative,artifact_source_url,installer_version,status,migration_id,created_at_ms,superseded_at_ms)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,NULL)`).run(
    i.oldReceiptId, instance.id, 1, 'paper', 'paper', '1.21.4', SHA('a'), 10, 'server/server.jar', 'https://fill-data.papermc.io/v1/objects/old/server.jar', 'r71-fixture', 'active', null, now,
  );
  db.prepare(`INSERT INTO instance_migration_txn
    (migration_id,phase,provider,target_core,target_version,artifact_sha256,artifact_size,artifact_source_url,candidate_jar_sha256,old_receipt_id,new_receipt_id,operation_id,commit_nonce,created_at_ms,updated_at_ms)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
    i.migrationId, 'promoted', 'paper', 'paper', '1.21.5', SHA('b'), 10, 'https://fill-data.papermc.io/v1/objects/new/server.jar', SHA('b'), i.oldReceiptId, i.newReceiptId, 'r71-op', null, now, now,
  );
  return { db, instance, newReceiptId: i.newReceiptId, oldReceiptId: i.oldReceiptId };
}
async function journal(root, i, phases = []) {
  fs.mkdirSync(root, { recursive: true });
  const intent = { schemaVersion: 1, instanceId: i.instanceId, nonce: i.nonce, oldGenerationId: i.oldGenerationId, newGenerationId: i.newGenerationId, oldReceiptId: i.oldReceiptId, newReceiptId: i.newReceiptId, phase: 'prepared' };
  let p;
  try { p = await persistGenerationIntent({ journalParent: root, intent }); } catch (e) { e.message += ` root=${root} nonce=${i.nonce}`; throw e; }
  for (const phase of phases) await appendGenerationPhase({ journalParent: root, instanceId: i.instanceId, nonce: i.nonce, phase, authority: p.authority });
  return p;
}
function finalizeDb(s, i) {
  const now = Date.now();
  s.db.prepare("UPDATE instance_core_receipt SET status='superseded', superseded_at_ms=? WHERE id=?").run(now, i.oldReceiptId);
  s.db.prepare(`INSERT INTO instance_core_receipt
    (id,instance_id,receipt_version,provider,instance_core,game_version,artifact_sha256,artifact_size,artifact_path_relative,artifact_source_url,installer_version,status,migration_id,created_at_ms,superseded_at_ms)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,NULL)`).run(
    i.newReceiptId, s.instance.id, 1, 'paper', 'paper', '1.21.5', SHA('b'), 10, 'server/server.jar', 'https://fill-data.papermc.io/v1/objects/new/server.jar', 'r71-fixture', 'active', i.migrationId, now,
  );
  s.db.prepare("UPDATE instance_migration SET state='switched' WHERE id=?").run(i.migrationId);
  s.db.prepare("UPDATE instance_migration_txn SET phase='receipt_committed', commit_nonce=? WHERE migration_id=?").run(i.nonce, i.migrationId);
  s.db.prepare("UPDATE instance SET core='paper', mc_version='1.21.5', core_version='1.21.5' WHERE id=?").run(s.instance.id);
}

test('rollback is checked without a journal and an unproven completion stays blocked on concurrent reads', async () => {
  const dir = temp(); const i = ids(); const { db } = setupDb(dir, i);
  const root = path.join(dir, 'journal');
  const evaluate = () => evaluateGenerationStartupGate({ db, instanceId: i.instanceId, journalRoot: root });
  try {
    db.prepare(`INSERT INTO instance_generation_postpublish_rollback
      (migration_id, instance_id, operation_id, nonce, state, proof_json, started_at_ms)
      VALUES (?, ?, ?, ?, 'moving', '{}', 1)`).run(i.migrationId, i.instanceId, U(70), i.nonce);
    assert.equal((await evaluate()).reason, 'POSTPUBLISH_ROLLBACK_PENDING');
    await journal(root, i);
    db.prepare("UPDATE instance_generation_postpublish_rollback SET state='complete', completed_at_ms=2").run();
    for (const result of await Promise.all([evaluate(), evaluate()])) {
      assert.equal(result.status, 'blocked');
      assert.equal(result.reason, 'POSTPUBLISH_ROLLBACK_UNPROVEN');
    }
  } finally {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Round91 switched+receipt_committed without durable generation evidence remains blocked', async () => {
  const dir=temp();const i=ids(90);const s=setupDb(dir,i);const root=path.join(dir,'journal');
  try {
    finalizeDb(s,i);
    const evaluate=()=>evaluateGenerationStartupGate({db:s.db,instanceId:i.instanceId,journalRoot:root});
    for (const createRoot of [false,true]) {
      if (createRoot) fs.mkdirSync(root);
      const g=await evaluate();assert.equal(g.status,'blocked');assert.equal(g.reason,'JOURNAL_MISSING_UNPROVEN');
    }
    fs.mkdirSync(path.join(root,i.instanceId));
    assert.equal((await evaluate()).reason,'JOURNAL_WITHOUT_INTENT');
    // SQLite rolled_back cannot substitute for missing filesystem evidence.
    s.db.prepare("UPDATE instance_migration SET state='rolled_back' WHERE id=?").run(i.migrationId);
    const generationWithoutRoot=()=>evaluateGenerationStartupGate({db:s.db,instanceId:i.instanceId,journalRoot:path.join(dir,'other')});
    assert.equal((await generationWithoutRoot()).reason,'JOURNAL_MISSING_UNPROVEN');
    s.db.prepare("UPDATE instance_migration_txn SET phase='rolled_back' WHERE migration_id=?").run(i.migrationId);
    const old=await evaluateGenerationStartupGate({db:s.db,instanceId:i.instanceId,journalRoot:path.join(dir,'other')});
    assert.equal(old.status,'blocked');assert.equal(old.reason,'JOURNAL_MISSING_UNPROVEN');
    // Even reconstructing the old active receipt and old metadata does not
    // prove that the filesystem was reversed or that the journal was retained.
    s.db.prepare("UPDATE instance_core_receipt SET status='revoked',superseded_at_ms=? WHERE id=?").run(Date.now(),i.newReceiptId);
    s.db.prepare("UPDATE instance_core_receipt SET status='active',superseded_at_ms=NULL WHERE id=?").run(i.oldReceiptId);
    s.db.prepare("UPDATE instance SET mc_version='1.21.4',core_version='1.21.4' WHERE id=?").run(i.instanceId);
    assert.equal((await generationWithoutRoot()).reason,'JOURNAL_MISSING_UNPROVEN');
  } finally { s.db.close();if(fs.realpathSync(dir)===dir&&path.basename(dir).startsWith('mc001-r71-gate-'))fs.rmSync(dir,{recursive:true,force:true}); }
});

test('Round71 startup gate: unresolved or unwitnessed blocks; legacy without unresolved state allows', async () => {
  const dir = temp(); const i = ids();
  const s = setupDb(dir, i); const root = path.join(dir, 'journal');
  try {
    let g = await evaluateGenerationStartupGate({ db: s.db, instanceId: s.instance.id, journalRoot: root });
    assert.equal(g.status, 'blocked'); assert.equal(g.reason, 'JOURNAL_MISSING_UNPROVEN');
    fs.mkdirSync(root);
    g = await evaluateGenerationStartupGate({ db: s.db, instanceId: s.instance.id, journalRoot: root });
    assert.equal(g.reason, 'JOURNAL_MISSING_UNPROVEN');
    const legacy = await evaluateGenerationStartupGate({db:s.db,instanceId:U(100),journalRoot:root});
    assert.equal(legacy.status,'allow');assert.equal(legacy.reason,'NO_INTENT');
    await journal(root, i);
    const beforeRows = s.db.prepare('SELECT count(*) c FROM instance_core_receipt').get().c;
    const journalFile = path.join(root, i.instanceId, `${i.nonce}.json`);
    const beforeMtime = fs.lstatSync(journalFile).mtimeMs;
    g = await evaluateGenerationStartupGate({ db: s.db, instanceId: s.instance.id, journalRoot: root });
    assert.equal(g.status, 'blocked'); assert.equal(g.reason, 'PENDING_GENERATION'); assert.equal(g.db, 'old'); assert.equal(g.noWrites, true);
    assert.equal(s.db.prepare('SELECT count(*) c FROM instance_core_receipt').get().c, beforeRows);
    assert.equal(fs.lstatSync(journalFile).mtimeMs, beforeMtime);
    // New installed journal + DB old remains pending (fresh fixture).
    const rootPending = path.join(dir, 'journal-pending'); const iP = ids(20);
    const sP = setupDb(path.join(dir, 'db-pending'), iP);
    try {
      await journal(rootPending, iP, ['old_moved', 'new_installed']);
      const gp = await evaluateGenerationStartupGate({ db: sP.db, instanceId: sP.instance.id, journalRoot: rootPending });
      assert.equal(gp.status, 'blocked'); assert.equal(gp.reason, 'PENDING_GENERATION'); assert.equal(gp.phase, 'new_installed');
    } finally { sP.db.close(); }
    // DB and journal alone cannot prove the finalized on-disk generation.
    const rootFinal = path.join(dir, 'journal-final'); const iF = ids(30);
    const sF = setupDb(path.join(dir, 'db-final'), iF);
    try {
      await journal(rootFinal, iF, ['old_moved', 'new_installed', 'db_committed']);
      finalizeDb(sF, iF);
      let gf = await evaluateGenerationStartupGate({ db: sF.db, instanceId: sF.instance.id, journalRoot: rootFinal });
      assert.equal(gf.status, 'blocked'); assert.equal(gf.reason, 'FINALIZED_UNPROVEN');

      // DB committed + phase new_installed (lag) is conservatively blocked pending.
      const rootLag = path.join(dir, 'journal-lag'); const iL = ids(40);
      const sL = setupDb(path.join(dir, 'db-lag'), iL);
      try {
        await journal(rootLag, iL, ['old_moved', 'new_installed']);
        finalizeDb(sL, iL);
        const gl = await evaluateGenerationStartupGate({ db: sL.db, instanceId: sL.instance.id, journalRoot: rootLag });
        assert.equal(gl.status, 'blocked'); assert.equal(gl.reason, 'PENDING_GENERATION'); assert.equal(gl.db, 'new_committed');
      } finally { sL.db.close(); }
      // Multiple intent files block before DB.
      const rootMulti = path.join(dir, 'journal-multi'); const iM = ids(50);
      const sM = setupDb(path.join(dir, 'db-multi'), iM);
      try {
        await journal(rootMulti, iM);
        await journal(rootMulti, { ...iM, nonce: U(69), oldGenerationId: U(72), newGenerationId: U(73), oldReceiptId: U(74), newReceiptId: U(75) });
        const gm = await evaluateGenerationStartupGate({ db: sM.db, instanceId: sM.instance.id, journalRoot: rootMulti });
        assert.equal(gm.status, 'blocked'); assert.equal(gm.reason, 'MULTIPLE_INTENTS');
      } finally { sM.db.close(); }
    } finally { sF.db.close(); }
    // Empty instance journal dir (mkdir crash shape) blocks.
    const rootEmpty = path.join(dir, 'journal-empty'); fs.mkdirSync(path.join(rootEmpty, i.instanceId), { recursive: true });
    const ge = await evaluateGenerationStartupGate({ db: s.db, instanceId: s.instance.id, journalRoot: rootEmpty });
    assert.equal(ge.status, 'blocked'); assert.equal(ge.reason, 'JOURNAL_WITHOUT_INTENT');
    // Unsafe root (regular file / symlink) blocks, not allow.
    const rootFile = path.join(dir, 'journal-root-file'); fs.writeFileSync(rootFile, 'not-a-dir');
    const gu = await evaluateGenerationStartupGate({ db: s.db, instanceId: s.instance.id, journalRoot: rootFile });
    assert.equal(gu.status, 'blocked'); assert.equal(gu.reason, 'JOURNAL_ROOT_UNSAFE');
    const rootLink = path.join(dir, 'journal-root-link'); fs.symlinkSync(root, rootLink);
    const gs = await evaluateGenerationStartupGate({ db: s.db, instanceId: s.instance.id, journalRoot: rootLink });
    assert.equal(gs.status, 'blocked'); assert.equal(gs.reason, 'JOURNAL_ROOT_UNSAFE');
    // No DB migration candidate blocks.
    const rootNoDb = path.join(dir, 'journal-nodb'); const iN = ids(60);
    const dbN = openDatabase(path.join(dir, 'db-nodb', 'data/mc001.sqlite'), MIGRATIONS);
    try {
      await journal(rootNoDb, iN);
      const gN = await evaluateGenerationStartupGate({ db: dbN, instanceId: iN.instanceId, journalRoot: rootNoDb });
      assert.equal(gN.status, 'blocked'); assert.equal(gN.reason, 'PENDING_NO_DB_MIGRATION');
    } finally { dbN.close(); }
  } finally { s.db.close(); fs.rmSync(dir, { recursive: true, force: true }); }
});
