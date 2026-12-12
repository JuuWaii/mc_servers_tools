import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { openDatabase } from '../db/database.js';
import { InstanceRepository } from '../db/repositories.js';
import { EventBus } from '../server/events.js';
import { createApp } from '../server/app.js';
import { CoreReceiptStore } from '../runtime/core-receipts.js';
import { buildStartupEligibility } from '../runtime/startup-eligibility.js';
import { InstanceLocks } from '../runtime/instance-locks.js';
import { armConsent, recordConsent, CONSENT_PHRASE } from '../runtime/eula-consent.js';
import { writeJournal } from '../components/crash-journal.mjs';
import { persistGenerationIntent, appendGenerationPhase } from '../runtime/new-instance-generation-journal.js';

const MIGRATIONS = fileURLToPath(new URL('../db/migrations/', import.meta.url));
const ADMIN = 'aa'.repeat(32);
const AUTH = { authorization: `Bearer ${ADMIN}`, 'content-type': 'application/json' };
let ctx;

before(async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mc001-elig-'));
  const db = openDatabase(path.join(dir, 'data', 'mc001.sqlite'), MIGRATIONS);
  const instances = new InstanceRepository(db);
  const locks = new InstanceLocks({ db });
  const coreReceipts = new CoreReceiptStore({ db, locks, allowTestInsert: true });
  const bus = new EventBus({ bufferSize: 100 });
  const instanceId = '01a00000-0000-7000-8000-0000000000e1';
  const otherId = '01a00000-0000-7000-8000-0000000000e2';
  for (const id of [instanceId, otherId]) {
    const root = path.join(dir, 'instances', id);
    fs.mkdirSync(root, { recursive: true });
    fs.writeFileSync(path.join(root, 'eula.txt'), 'eula=true\n');
    instances.insert({ id, name: id, mcVersion: '1.25.0', core: 'vanilla', rootDir: root, state: 'stopped', port: 32000 + Number(id.slice(-1)), createdAtMs: Date.now(), updatedAtMs: Date.now() });
  }
  const root = path.join(dir, 'instances', instanceId);
  const armed = armConsent(db, instanceId, { by: 'test-user' });
  recordConsent(db, instanceId, { nonce: armed.nonce, confirmation: CONSENT_PHRASE, by: 'test-user', eulaPath: path.join(root, 'eula.txt') });
  coreReceipts.recordFixture({
    instanceId, source: 'mojang', instanceCore: 'vanilla', gameVersion: '1.25.0',
    artifactSha256: 'a'.repeat(64), artifactSize: 1234,
    artifactSourceUrl: 'https://piston-data.mojang.com/v1/objects/8dd1a28015f51b1803213892b50b7b4fc76e594d/server.jar',
  });
  const config = { version: 'test', dataDir: dir, limits: { maxBodyBytes: 8192, eventBufferSize: 100, heartbeatMs: 60000, requestTimeoutMs: 10000, sseMaxPerSession: 2, sseMaxGlobal: 8, sseMaxPending: 10, authFailuresPerMinute: 100 } };
  const tokenStore = {
    verify(h) {
      if (h === `Bearer ${ADMIN}`) return { actor: 'admin', scopes: ['read', 'operate', 'admin'], instanceIds: null };
      if (h === `Bearer ${'bb'.repeat(32)}`) return { actor: 'scoped', scopes: ['read'], instanceIds: [otherId] };
      return null;
    },
    hasScope(s, scope) { return s.scopes.includes(scope); },
  };
  const app = createApp({
    config, bus,
    services: { instances, bindings: { activeForInstance: (id) => (id === instanceId ? { id: 'b1', resolvedAbsPath: '/x/java' } : null) }, coreReceipts, locks },
    tokenStore, logger: { error() {} },
  });
  await new Promise((resolve) => app.server.listen(0, '127.0.0.1', resolve));
  ctx = { dir, db, app, instanceId, otherId, coreReceipts, instances, bindings: { activeForInstance: (id) => (id === instanceId ? { id: 'b1', resolvedAbsPath: '/x/java' } : null) }, base: `http://127.0.0.1:${app.server.address().port}` };
});
after(async () => {
  await new Promise((resolve) => ctx.app.server.close(resolve));
  ctx.db.close();
  fs.rmSync(ctx.dir, { recursive: true, force: true });
});

async function getJson(url, headers = AUTH) {
  const res = await fetch(url, { headers });
  return { status: res.status, body: await res.json() };
}

test('eligibility ready is cheap candidate; no paths/EULA text; receipt id/fingerprint bound', async () => {
  const { status, body } = await getJson(`${ctx.base}/api/v1/instances/${ctx.instanceId}/startup-eligibility`);
  assert.equal(status, 200);
  assert.equal(body.schemaVersion, 1);
  assert.equal(body.eligibility, 'ready');
  assert.equal(body.notGuarantee, true);
  assert.equal(body.artifactBytesVerified, false);
  assert.equal(body.limits.bytesChecked, 0);
  assert.match(body.receipt.id, /^[0-9a-f-]{36}$/);
  assert.match(body.receipt.fingerprint, /^sha256:[0-9a-f]{64}$/);
  const serialized = JSON.stringify(body);
  assert.equal(serialized.includes(ctx.dir), false, 'no absolute instance root');
  assert.equal(serialized.includes('eula=true'), false, 'no EULA text');
  assert.equal(serialized.includes('/x/java'), false, 'no Java path');
  for (const c of body.checks) assert.ok(c.code && typeof c.ok === 'boolean');
});

test('eligibility blocked without active receipt; no guessed ready', async () => {
  const { status, body } = await getJson(`${ctx.base}/api/v1/instances/${ctx.otherId}/startup-eligibility`);
  assert.equal(status, 200);
  assert.equal(body.eligibility, 'blocked');
  const receipt = body.checks.find((c) => c.code === 'CORE_RECEIPT_PRESENT');
  assert.equal(receipt.ok, false);
  assert.equal(receipt.reasonCode, 'CORE_RECEIPT_REQUIRED');
  assert.equal(body.receipt, null);
});

test('eligibility enforces instance ACL; capability feature gate is exposed', async () => {
  // scoped token only knows otherId, so reading instanceId must be 403.
  const denied = await getJson(`${ctx.base}/api/v1/instances/${ctx.instanceId}/startup-eligibility`, { authorization: `Bearer ${'bb'.repeat(32)}` });
  assert.equal(denied.status, 403);
  const meta = await getJson(`${ctx.base}/api/v1/meta`);
  assert.equal(meta.status, 200);
  assert.equal(meta.body.capabilities.startupEligibility, true);
});


test('component journal incomplete/corrupt blocks eligibility with safe reason, old no-journal stays ready', async () => {
  const txnId = '11111111-1111-4111-8111-111111111111';
  await writeJournal({
    dataDir: ctx.dir,
    journal: {
      schemaVersion: 1, txnId, instanceId: ctx.instanceId,
      componentId: 'test:plugin', kind: 'plugin', operationId: 'op-test', phase: 'intent',
    },
  });
  let res = await getJson(`${ctx.base}/api/v1/instances/${ctx.instanceId}/startup-eligibility`);
  assert.equal(res.status, 200);
  assert.equal(res.body.eligibility, 'blocked');
  const check = res.body.checks.find((c) => c.code === 'COMPONENT_JOURNAL_CLEAR');
  assert.equal(check.ok, false);
  assert.equal(check.reasonCode, 'COMPONENT_JOURNAL_INCOMPLETE');
  assert.equal(JSON.stringify(res.body).includes(ctx.dir), false, 'eligibility must not leak dataDir');
  assert.equal(JSON.stringify(res.body).includes('components-journal'), false);

  const idir = path.join(ctx.dir, 'components-journal', ctx.instanceId);
  fs.writeFileSync(path.join(idir, `${txnId}.json`), '{not-json');
  res = await getJson(`${ctx.base}/api/v1/instances/${ctx.instanceId}/startup-eligibility`);
  assert.equal(res.status, 200);
  assert.equal(res.body.checks.find((c) => c.code === 'COMPONENT_JOURNAL_CLEAR').reasonCode, 'COMPONENT_JOURNAL_UNSAFE');
  assert.equal(JSON.stringify(res.body).includes(ctx.dir), false);
  fs.rmSync(path.join(ctx.dir, 'components-journal'), { recursive: true, force: true });
  res = await getJson(`${ctx.base}/api/v1/instances/${ctx.instanceId}/startup-eligibility`);
  assert.equal(res.body.eligibility, 'ready', 'old no-journal path must stay ready');
});


test('custom instance root uses manager dataDir for component journal gate', async () => {
  const id = '33333333-3333-4333-8333-333333333333';
  const customRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'mc001-custom-root-'));
  const now = Date.now();
  ctx.db.prepare(`INSERT INTO instance (id,name,mc_version,core,root_dir,state,created_at_ms,updated_at_ms)
    VALUES (?,?,?,?,?,?,?,?)`).run(id, 'custom-root', '1.25.0', 'vanilla', customRoot, 'stopped', now, now);
  try {
    await writeJournal({ dataDir: ctx.dir, journal: { schemaVersion: 1, txnId: '44444444-4444-4444-8444-444444444444', instanceId: id, componentId: 'test:plugin', kind: 'plugin', operationId: 'op-custom', phase: 'intent' } });
    const res = await getJson(`${ctx.base}/api/v1/instances/${id}/startup-eligibility`);
    assert.equal(res.status, 200);
    assert.equal(res.body.checks.find((c) => c.code === 'COMPONENT_JOURNAL_CLEAR').reasonCode, 'COMPONENT_JOURNAL_INCOMPLETE');
    assert.equal(JSON.stringify(res.body).includes(customRoot), false);
    assert.equal(JSON.stringify(res.body).includes(ctx.dir), false);
  } finally {
    fs.rmSync(path.join(ctx.dir, 'components-journal', id), { recursive: true, force: true });
    fs.rmSync(customRoot, { recursive: true, force: true });
  }
});


test('missing manager dataDir is explicit SOURCE_UNAVAILABLE, never guessed from instance root', async () => {
  const direct = await buildStartupEligibility({
    db: ctx.db, instances: ctx.instances, bindings: ctx.bindings,
    coreReceipts: ctx.coreReceipts, instanceId: ctx.instanceId,
  });
  const check = direct.checks.find((c) => c.code === 'COMPONENT_JOURNAL_CLEAR');
  assert.equal(check.ok, false);
  assert.equal(check.reasonCode, 'COMPONENT_JOURNAL_SOURCE_UNAVAILABLE');
});


test('managed generation pending is surfaced read-only in authenticated startup-eligibility; B unaffected', async () => {
  const journalRoot = path.join(fs.realpathSync(ctx.dir), 'generation-journal');
  fs.mkdirSync(journalRoot, { recursive: true });
  const oldReceipt = ctx.coreReceipts.getActive(ctx.instanceId);
  const nonce = '01a00000-0000-7000-8000-0000000000f1';
  try {
    await persistGenerationIntent({ journalParent: journalRoot, intent: {
      schemaVersion: 1, instanceId: ctx.instanceId, nonce,
      oldGenerationId: '01a00000-0000-7000-8000-0000000000f2',
      newGenerationId: '01a00000-0000-7000-8000-0000000000f3',
      oldReceiptId: oldReceipt.id, newReceiptId: '01a00000-0000-7000-8000-0000000000f4', phase: 'prepared',
    } });
    const res = await getJson(`${ctx.base}/api/v1/instances/${ctx.instanceId}/startup-eligibility`);
    assert.equal(res.status, 200);
    assert.equal(res.body.eligibility, 'blocked');
    const check = res.body.checks.find((c) => c.code === 'GENERATION_NOT_PENDING');
    assert.equal(check.ok, false);
    assert.equal(check.reasonCode, 'PENDING_NO_DB_MIGRATION');
    assert.equal(res.body.generation.classification, 'pending_generation');
    assert.equal(res.body.generation.gate.status, 'blocked');
    assert.equal(res.body.generation.gate.reason, 'PENDING_NO_DB_MIGRATION');
    assert.equal(res.body.generation.gate.phase, 'prepared');
    assert.equal(res.body.generation.startAuthorized, false);
    assert.equal(res.body.generation.automaticRecovery, false);
    assert.equal(res.body.generation.pathDisclosure, false);
    assert.equal(JSON.stringify(res.body).includes(ctx.dir), false, 'no absolute paths');
    const evidence = path.join(journalRoot, ctx.instanceId, '01a00000-0000-7000-8000-0000000000f9.pre-first-write.json');
    fs.writeFileSync(evidence, '{}', {flag: 'wx', mode: 0o444});
    const mismatch=await getJson(`${ctx.base}/api/v1/instances/${ctx.instanceId}/startup-eligibility`);
    assert.equal(mismatch.status,200);
    assert.equal(mismatch.body.generation.classification,'blocked_generation');
    assert.equal(mismatch.body.generation.gate.reason,'EVIDENCE_INTENT_MISMATCH');
    assert.equal(mismatch.body.generation.startAuthorized,false);
    assert.ok(!JSON.stringify(mismatch.body.generation).includes(nonce));
    const other = await getJson(`${ctx.base}/api/v1/instances/${ctx.otherId}/startup-eligibility`);
    assert.equal(other.status, 200);
    assert.equal(other.body.checks.find((c) => c.code === 'GENERATION_NOT_PENDING').ok, true, 'B has no generation intent');
    assert.equal(other.body.generation.classification, 'clear');
    assert.equal(other.body.generation.startAuthorized, false);
    assert.equal(JSON.stringify(other.body).includes(ctx.dir), false);
  } finally { fs.rmSync(path.join(journalRoot, ctx.instanceId), { recursive: true, force: true }); }
});


test('Round89 finalized startup-eligibility via HTTP: owner read, scoped denied, no writes, no authority', async () => {
  const journalRoot = path.join(fs.realpathSync(ctx.dir), 'generation-journal');
  fs.mkdirSync(journalRoot, { recursive: true });
  const oldReceipt = ctx.coreReceipts.getActive(ctx.instanceId);
  const nonce = '01a00000-0000-7000-8000-0000000000a1';
  const newReceiptId = '01a00000-0000-7000-8000-0000000000a2';
  const migrationId = '01a00000-0000-7000-8000-0000000000a3';
  const now = Date.now();
  const outcomes = [];
  try {
    ctx.db.prepare(`INSERT INTO instance_migration
      (id,instance_id,from_mc_version,from_core,from_core_version,to_mc_version,to_core,to_core_version,state,candidate_dir,backup_dir,compatibility_json,created_at_ms,updated_at_ms)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(migrationId, ctx.instanceId, '1.25.0', 'vanilla', '1.25.0', '1.25.0', 'paper', '1.25.0', 'prepared', path.join(ctx.dir, 'cand-r89'), null, '{}', now, now);
    ctx.db.prepare(`INSERT INTO instance_migration_txn
      (migration_id,phase,provider,target_core,target_version,artifact_sha256,artifact_size,artifact_source_url,candidate_jar_sha256,old_receipt_id,new_receipt_id,operation_id,commit_nonce,created_at_ms,updated_at_ms)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(migrationId, 'promoted', 'paper', 'paper', '1.25.0', 'b'.repeat(64), 1234, 'https://fill-data.papermc.io/v1/objects/new/server.jar', 'b'.repeat(64), oldReceipt.id, newReceiptId, 'r89-op', null, now, now);
    const p = await persistGenerationIntent({ journalParent: journalRoot, intent: { schemaVersion: 1, instanceId: ctx.instanceId, nonce, oldGenerationId: '01a00000-0000-7000-8000-0000000000a4', newGenerationId: '01a00000-0000-7000-8000-0000000000a5', oldReceiptId: oldReceipt.id, newReceiptId, phase: 'prepared' } });
    for (const phase of ['old_moved', 'new_installed', 'db_committed']) await appendGenerationPhase({ journalParent: journalRoot, instanceId: ctx.instanceId, nonce, phase, authority: p.authority });
    // Finalize DB: new active receipt + switched migration/txn.
    ctx.db.prepare("UPDATE instance_core_receipt SET status='superseded', superseded_at_ms=? WHERE id=?").run(now, oldReceipt.id);
    ctx.db.prepare(`INSERT INTO instance_core_receipt
      (id,instance_id,receipt_version,provider,instance_core,game_version,artifact_sha256,artifact_size,artifact_path_relative,artifact_source_url,installer_version,status,migration_id,created_at_ms,superseded_at_ms)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,NULL)`).run(newReceiptId, ctx.instanceId, 1, 'paper', 'paper', '1.25.0', 'b'.repeat(64), 1234, 'server/server.jar', 'https://fill-data.papermc.io/v1/objects/new/server.jar', 'r89-fixture', 'active', migrationId, now);
    ctx.db.prepare("UPDATE instance_migration SET state='switched' WHERE id=?").run(migrationId);
    ctx.db.prepare("UPDATE instance_migration_txn SET phase='receipt_committed', commit_nonce=? WHERE migration_id=?").run(nonce, migrationId);
    ctx.db.prepare("UPDATE instance SET core='paper', core_version='1.25.0' WHERE id=?").run(ctx.instanceId);
    const journalFiles = fs.readdirSync(path.join(journalRoot, ctx.instanceId)).sort();
    const beforeFs = journalFiles.map((n) => { const pth = path.join(journalRoot, ctx.instanceId, n); const st = fs.lstatSync(pth); return { n, size: st.size, mtime: st.mtimeMs }; });
    const beforeDb = ['instance_core_receipt', 'instance_migration', 'instance_migration_txn'].map((t) => [t, ctx.db.prepare(`SELECT count(*) c FROM ${t}`).get().c]);
    const res = await getJson(`${ctx.base}/api/v1/instances/${ctx.instanceId}/startup-eligibility`);
    assert.equal(res.status, 200);
    assert.equal(res.body.generation.classification, 'completed_but_unproven');
    assert.equal(res.body.generation.gate.reason, 'FINALIZED_UNPROVEN');
    assert.equal(res.body.generation.gate.phase, 'db_committed');
    assert.equal(res.body.generation.gate.db, 'new_committed');
    assert.equal(res.body.generation.startAuthorized, false);
    assert.equal(res.body.generation.publicationAuthorized, false);
    assert.equal(res.body.generation.automaticRecovery, false);
    assert.equal(res.body.generation.pathDisclosure, false);
    assert.equal(JSON.stringify(res.body).includes(ctx.dir), false, 'no absolute path');
    assert.deepEqual(journalFiles.map((n) => { const pth = path.join(journalRoot, ctx.instanceId, n); const st = fs.lstatSync(pth); return { n, size: st.size, mtime: st.mtimeMs }; }), beforeFs, 'no journal writes');
    assert.deepEqual(['instance_core_receipt', 'instance_migration', 'instance_migration_txn'].map((t) => [t, ctx.db.prepare(`SELECT count(*) c FROM ${t}`).get().c]), beforeDb, 'no DB row writes');
    const denied = await getJson(`${ctx.base}/api/v1/instances/${ctx.instanceId}/startup-eligibility`, { authorization: `Bearer ${'bb'.repeat(32)}` });
    assert.equal(denied.status, 403, 'scoped token denied');
    // Rename the controlled fixture journal out of the discovery directory,
    // keeping all its bytes for the remainder of teardown.
    const hidden=path.join(ctx.dir,'r91-hidden-journal');
    fs.renameSync(path.join(journalRoot,ctx.instanceId),hidden);
    try {
      const missing=await getJson(`${ctx.base}/api/v1/instances/${ctx.instanceId}/startup-eligibility`);
      assert.equal(missing.status,200);
      assert.equal(missing.body.eligibility,'blocked');
      assert.equal(missing.body.generation.classification,'blocked_generation');
      assert.equal(missing.body.generation.gate.reason,'JOURNAL_MISSING_UNPROVEN');
      assert.equal(missing.body.generation.startAuthorized,false);
    } finally { fs.renameSync(hidden,path.join(journalRoot,ctx.instanceId)); }
    outcomes.push('owner_read', 'scoped_403', 'no_writes', 'completed_but_unproven','missing_journal_blocks');
    console.log('ROUND89-FINALIZED ' + JSON.stringify({ outcomes }));
  } finally {
    // Restore fixture for any later test.
    ctx.db.prepare('UPDATE instance_migration_txn SET phase=\'promoted\', commit_nonce=NULL WHERE migration_id=?').run(migrationId);
    ctx.db.prepare('UPDATE instance_migration SET state=\'prepared\' WHERE id=?').run(migrationId);
    ctx.db.prepare('DELETE FROM instance_core_receipt WHERE id=?').run(newReceiptId);
    ctx.db.prepare('UPDATE instance_core_receipt SET status=\'active\', superseded_at_ms=NULL WHERE id=?').run(oldReceipt.id);
    ctx.db.prepare("UPDATE instance SET core='vanilla', core_version=NULL WHERE id=?").run(ctx.instanceId);
    ctx.db.prepare('DELETE FROM instance_migration_txn WHERE migration_id=?').run(migrationId);
    ctx.db.prepare('DELETE FROM instance_migration WHERE id=?').run(migrationId);
    fs.rmSync(path.join(journalRoot, ctx.instanceId), { recursive: true, force: true });
  }
});

test('manually selected game ports below the automatic pool pass the configuration check', async () => {
  const { instances, instanceId } = ctx;
  for (const port of [1, 25444, 29999, 65535, null, 65536, 0]) {
    const state = await buildStartupEligibility({ ...ctx, dataDir: ctx.dir, instanceId,
      instances: { get: id => ({ ...instances.get(id), port }) } });
    assert.equal(state.checks.find(c => c.code === 'PORT_CONFIGURED').ok, port >= 1 && port <= 65535);
  }
});
