import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { openDatabase } from '../db/database.js';
import { InstanceRepository } from '../db/repositories.js';
import { EventBus } from '../server/events.js';
import { createApp } from '../server/app.js';
import { CoreReceiptStore } from '../runtime/core-receipts.js';
import { InstanceLocks } from '../runtime/instance-locks.js';

const MIGRATIONS = fileURLToPath(new URL('../db/migrations/', import.meta.url));
const sha = (s) => createHash('sha256').update(s).digest('hex');
const ADMIN = 'aa'.repeat(32);
const SCOPED_A = 'ab'.repeat(32);
const SCOPED_B = 'ac'.repeat(32);
const AUTH_A = { authorization: `Bearer ${SCOPED_A}`, 'content-type': 'application/json' };
const AUTH_B = { authorization: `Bearer ${SCOPED_B}`, 'content-type': 'application/json' };
let ctx;

before(async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mc001-pubstatus-'));
  const db = openDatabase(path.join(dir, 'data', 'mc001.sqlite'), MIGRATIONS);
  const instances = new InstanceRepository(db);
  const bus = new EventBus({ bufferSize: 20 });
  const locks = new InstanceLocks({ db });
  const coreReceipts = new CoreReceiptStore({ db, locks, allowTestInsert: true });
  const now = Date.now();
  const aId = '01a00000-0000-7000-8000-0000000000a1';
  const bId = '01a00000-0000-7000-8000-0000000000b1';
  const mid = '01a00000-0000-7000-8000-0000000000c1';
  for (const [id, name] of [[aId, 'a'], [bId, 'b']]) {
    const root = path.join(dir, 'instances', id);
    fs.mkdirSync(root, { recursive: true });
    instances.insert({ id, name, mcVersion: '1.21.4', core: 'paper', rootDir: root, state: 'stopped', port: 37000 + (id.endsWith('b1') ? 1 : 0), createdAtMs: now, updatedAtMs: now });
  }
  const old = coreReceipts.recordFixture({
    instanceId: aId, source: 'paper', instanceCore: 'paper', gameVersion: '1.21.4',
    artifactSha256: sha('old'), artifactSize: 3,
    artifactSourceUrl: 'https://fill-data.papermc.io/v1/objects/5ee4f542f628a14c644410b08c94ea42e772ef4d29fe92973636b6813d4eaffc/paper-1.21.4-232.jar',
  });
  db.prepare(`INSERT INTO instance_migration
    (id,instance_id,from_mc_version,from_core,from_core_version,to_mc_version,to_core,to_core_version,state,candidate_dir,backup_dir,compatibility_json,created_at_ms,updated_at_ms)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(mid, aId, '1.21.4', 'paper', '1.21.4', '1.21.5', 'paper', '1.21.5', 'prepared', path.join(dir, 'candidate'), null, null, now, now);
  db.prepare(`INSERT INTO instance_migration_txn
    (migration_id,phase,provider,target_core,target_version,artifact_sha256,artifact_size,artifact_source_url,candidate_jar_sha256,old_receipt_id,operation_id,trial_attestation_id,java_runtime_id,java_snapshot_json,backup_manifest_json,created_at_ms,updated_at_ms)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
    mid, 'backup_ready', 'paper', 'paper', '1.21.5', sha('candidate'), 9, 'https://fill-data.papermc.io/x', sha('candidate'), old.receiptId, 'op-status', 'att-status', 'rt21', '{"id":"rt21"}',
    JSON.stringify({ backupId: mid, migrationId: mid, oldReceiptId: old.receiptId, oldJarSha256: sha('old'), oldJarSize: 3, candidateSha256: sha('candidate'), candidateSize: 9, manifestSha256: sha('manifest') }),
    now, now,
  );
  db.prepare(`INSERT INTO instance_migration_trial_attestation
    (id,migration_id,artifact_sha256,candidate_jar_sha256,runtime_id,runtime_snapshot_json,port,loopback,ready_kind,evidence_sha256,attested_at_ms)
    VALUES (?,?,?,?,?,?,?,?,?,?,?)`).run('att-status', mid, sha('candidate'), sha('candidate'), 'rt21', '{"id":"rt21"}', 40000, 1, 'mc-ready', sha('ev'), now - 1000);
  const config = { version: 'test', dataDir: dir, limits: { maxBodyBytes: 8192, eventBufferSize: 100, heartbeatMs: 60000, requestTimeoutMs: 10000, sseMaxPerSession: 2, sseMaxGlobal: 8, sseMaxPending: 10, authFailuresPerMinute: 100 } };
  const tokenStore = {
    verify(h) {
      if (h === `Bearer ${ADMIN}`) return { actor: 'admin', scopes: ['read', 'operate', 'admin'], instanceIds: null };
      if (h === `Bearer ${SCOPED_A}`) return { actor: 'a', scopes: ['read'], instanceIds: [aId] };
      if (h === `Bearer ${SCOPED_B}`) return { actor: 'b', scopes: ['read'], instanceIds: [bId] };
      return null;
    },
    hasScope(s, scope) { return s.scopes.includes(scope); },
  };
  const app = createApp({ config, bus, services: { instances, coreReceipts, locks }, tokenStore, logger: { error() {} } });
  await new Promise((resolve) => app.server.listen(0, '127.0.0.1', resolve));
  ctx = { dir, db, aId, bId, mid, app, base: `http://127.0.0.1:${app.server.address().port}` };
});

after(async () => {
  await new Promise((resolve) => ctx.app.server.close(resolve));
  ctx.db.close();
  fs.rmSync(ctx.dir, { recursive: true, force: true });
});

const get = async (id, mid, headers) => {
  const res = await fetch(`${ctx.base}/api/v1/instances/${id}/migrations/${mid}/publication-status`, { headers });
  return { status: res.status, body: await res.json() };
};

test('GET publication-status is read-only, sanitized, and B-token denied', async () => {
  const beforeTx = ctx.db.prepare('SELECT * FROM instance_migration_txn WHERE migration_id=?').get(ctx.mid);
  const ok = await get(ctx.aId, ctx.mid, AUTH_A);
  assert.equal(ok.status, 200);
  assert.equal(ok.body.status, 'db_checks_passed', JSON.stringify(ok.body.checks));
  assert.equal(ok.body.summary.readOnly, true);
  assert.equal(ok.body.summary.coreHashed, false);
  assert.equal(ok.body.summary.pathsExposed, false);
  assert.equal(JSON.stringify(ok.body).includes(ctx.dir), false);
  assert.deepEqual(ctx.db.prepare('SELECT * FROM instance_migration_txn WHERE migration_id=?').get(ctx.mid), beforeTx);
  const noauth = await fetch(`${ctx.base}/api/v1/instances/${ctx.aId}/migrations/${ctx.mid}/publication-status`);
  assert.equal(noauth.status, 401);
  const denied = await get(ctx.aId, ctx.mid, AUTH_B);
  assert.equal(denied.status, 403);
  const method = await fetch(`${ctx.base}/api/v1/instances/${ctx.aId}/migrations/${ctx.mid}/publication-status`, { method: 'POST', headers: AUTH_A });
  assert.equal(method.status, 405);
});

test('stale/no-readiness and unknown/recovery phases are sanitized status only', async () => {
  const original = ctx.db.prepare('SELECT * FROM instance_migration_trial_attestation WHERE id=?').get('att-status');
  try {
    ctx.db.prepare('UPDATE instance_migration_trial_attestation SET ready_kind=?, attested_at_ms=? WHERE id=?').run('process-ready', Date.now() - 1000, 'att-status');
    const notReady = await get(ctx.aId, ctx.mid, AUTH_A);
    assert.equal(notReady.body.status, 'not_ready');
    assert.equal(notReady.body.reasonCode, 'TRIAL_NOT_READY');
    ctx.db.prepare('UPDATE instance_migration_trial_attestation SET ready_kind=?, attested_at_ms=? WHERE id=?').run('mc-ready', Date.now() - 60 * 60_000, 'att-status');
    const stale = await get(ctx.aId, ctx.mid, AUTH_A);
    assert.equal(stale.body.status, 'stale');
    assert.equal(stale.body.reasonCode, 'TRIAL_EVIDENCE_STALE');
    assert.equal(stale.body.summary.trialReady, true);
    assert.equal(stale.body.summary.trialFresh, false);

    ctx.db.prepare("UPDATE instance_migration_txn SET phase='promoted' WHERE migration_id=?").run(ctx.mid);
    const rec = await get(ctx.aId, ctx.mid, AUTH_A);
    assert.equal(rec.body.status, 'recovery_required');
    assert.equal(rec.body.reasonCode, 'CRASH_RECONCILIATION_REQUIRED');
    assert.equal(rec.body.summary.actionRequired, 'manual_recovery');

    ctx.db.prepare("UPDATE instance_migration_txn SET phase='failed' WHERE migration_id=?").run(ctx.mid);
    const failed = await get(ctx.aId, ctx.mid, AUTH_A);
    assert.equal(failed.body.status, 'recovery_required');
  } finally {
    ctx.db.prepare('UPDATE instance_migration_trial_attestation SET ready_kind=?, attested_at_ms=? WHERE id=?').run(original.ready_kind, original.attested_at_ms, 'att-status');
    ctx.db.prepare("UPDATE instance_migration_txn SET phase='backup_ready' WHERE migration_id=?").run(ctx.mid);
  }
});

test('wrong attestation/runtime, committed receipt mismatch, rolled_back conflict are sanitized recovery statuses', async () => {
  try {
    ctx.db.prepare('UPDATE instance_migration_trial_attestation SET migration_id=? WHERE id=?').run('01a00000-0000-7000-8000-0000000000ff', 'att-status');
    let r = await get(ctx.aId, ctx.mid, AUTH_A);
    assert.equal(r.body.status, 'recovery_required');
    assert.equal(r.body.reasonCode, 'TRIAL_BINDING_MISSING');
    ctx.db.prepare('UPDATE instance_migration_trial_attestation SET migration_id=? WHERE id=?').run(ctx.mid, 'att-status');

    ctx.db.prepare('UPDATE instance_migration_trial_attestation SET runtime_id=? WHERE id=?').run('rt-other', 'att-status');
    r = await get(ctx.aId, ctx.mid, AUTH_A);
    assert.equal(r.body.status, 'recovery_required');
    assert.equal(r.body.reasonCode, 'TRIAL_BINDING_MISSING');
    ctx.db.prepare('UPDATE instance_migration_trial_attestation SET runtime_id=? WHERE id=?').run('rt21', 'att-status');

    ctx.db.prepare("UPDATE instance_migration_txn SET phase='receipt_committed' WHERE migration_id=?").run(ctx.mid);
    ctx.db.prepare("UPDATE instance_migration SET state='switched' WHERE id=?").run(ctx.mid);
    r = await get(ctx.aId, ctx.mid, AUTH_A);
    assert.equal(r.body.status, 'recovery_required');
    assert.equal(r.body.reasonCode, 'COMMITTED_METADATA_INCOMPLETE');
    ctx.db.prepare("UPDATE instance_migration SET state='prepared' WHERE id=?").run(ctx.mid);
    ctx.db.prepare("UPDATE instance_migration_txn SET phase='backup_ready' WHERE migration_id=?").run(ctx.mid);

    ctx.db.prepare("UPDATE instance_migration SET state='rolled_back' WHERE id=?").run(ctx.mid);
    r = await get(ctx.aId, ctx.mid, AUTH_A);
    assert.equal(r.body.status, 'recovery_required');
    assert.equal(r.body.reasonCode, 'ROLLED_BACK_CONFLICT');
    ctx.db.prepare("UPDATE instance_migration SET state='prepared' WHERE id=?").run(ctx.mid);
  } finally {
    ctx.db.prepare("UPDATE instance_migration SET state='prepared' WHERE id=?").run(ctx.mid);
    ctx.db.prepare("UPDATE instance_migration_txn SET phase='backup_ready' WHERE migration_id=?").run(ctx.mid);
    ctx.db.prepare('UPDATE instance_migration_trial_attestation SET migration_id=?, runtime_id=? WHERE id=?').run(ctx.mid, 'rt21', 'att-status');
  }
});

test('attestation snapshot/evidence and manifest identity are fully bound', async () => {
  try {
    ctx.db.prepare('UPDATE instance_migration_trial_attestation SET runtime_snapshot_json=? WHERE id=?').run('{"id":"rt-other"}', 'att-status');
    let r = await get(ctx.aId, ctx.mid, AUTH_A);
    assert.equal(r.body.status, 'recovery_required');
    assert.equal(r.body.reasonCode, 'TRIAL_BINDING_MISSING');
    // Same JSON semantics but different bytes must not pass the exact snapshot binding.
    ctx.db.prepare('UPDATE instance_migration_trial_attestation SET runtime_snapshot_json=? WHERE id=?').run('{ "id" : "rt21" }', 'att-status');
    r = await get(ctx.aId, ctx.mid, AUTH_A);
    assert.equal(r.body.status, 'recovery_required');
    assert.equal(r.body.reasonCode, 'TRIAL_BINDING_MISSING');
    ctx.db.prepare('UPDATE instance_migration_trial_attestation SET runtime_snapshot_json=? WHERE id=?').run('{"id":"rt21"}', 'att-status');

    ctx.db.prepare('UPDATE instance_migration_trial_attestation SET evidence_sha256=? WHERE id=?').run('bad', 'att-status');
    r = await get(ctx.aId, ctx.mid, AUTH_A);
    assert.equal(r.body.status, 'recovery_required');
    assert.equal(r.body.reasonCode, 'TRIAL_BINDING_MISSING');
    ctx.db.prepare('UPDATE instance_migration_trial_attestation SET evidence_sha256=? WHERE id=?').run(sha('ev'), 'att-status');

    ctx.db.prepare("UPDATE instance_migration_txn SET backup_manifest_json=json_set(backup_manifest_json,'$.backupId','foreign') WHERE migration_id=?").run(ctx.mid);
    r = await get(ctx.aId, ctx.mid, AUTH_A);
    assert.equal(r.body.status, 'recovery_required');
    assert.equal(r.body.reasonCode, 'BACKUP_MANIFEST_INVALID');
  } finally {
    ctx.db.prepare("UPDATE instance_migration_txn SET backup_manifest_json=json_set(backup_manifest_json,'$.backupId',?) WHERE migration_id=?").run(ctx.mid, ctx.mid);
    ctx.db.prepare('UPDATE instance_migration_trial_attestation SET runtime_snapshot_json=?, evidence_sha256=? WHERE id=?').run('{"id":"rt21"}', sha('ev'), 'att-status');
  }
});
