import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { openDatabase } from '../db/database.js';
import { InstanceRepository, AuditRepository } from '../db/repositories.js';
import { EventBus } from '../server/events.js';
import { InstanceService } from '../runtime/instance-service.js';
import { CoreReceiptStore } from '../runtime/core-receipts.js';
import { InstanceLocks } from '../runtime/instance-locks.js';
import { MigrationCandidatePrepare } from '../runtime/migration-candidate-prepare.js';

const MIGRATIONS = fileURLToPath(new URL('../db/migrations/', import.meta.url));
const sha = (b) => createHash('sha256').update(b).digest('hex');
const bytes = Buffer.from('pinned-single-jar');

async function seed({ resolver = true, cacheBytes = bytes } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mc001-r54-prep-'));
  const db = openDatabase(path.join(dir, 'data', 'mc001.sqlite'), MIGRATIONS);
  const bus = new EventBus({ bufferSize: 20 });
  const instances = new InstanceRepository(db);
  const audit = new AuditRepository(db);
  const instanceService = new InstanceService({ instances, audit, bus, dataDir: dir });
  const instance = instanceService.create({ name: 'prepare', mcVersion: '1.21.4', core: 'paper', port: 36401 });
  const locks = new InstanceLocks({ db, bootId: 'prepare-boot' });
  const lock = await locks.acquire(instance.id, { purpose: 'core-write', operationId: 'op-prep' });
  const receipts = new CoreReceiptStore({ db, locks, allowTestInsert: true });
  const old = receipts.recordFixture({
    instanceId: instance.id, source: 'paper', instanceCore: 'paper', gameVersion: '1.21.4',
    artifactSha256: sha('old'), artifactSize: 3,
    artifactSourceUrl: 'https://fill-data.papermc.io/v1/objects/5ee4f542f628a14c644410b08c94ea42e772ef4d29fe92973636b6813d4eaffc/paper-1.21.4-232.jar',
  });
  const root = path.join(dir, 'cache', 'artifacts');
  const shaNew = sha(cacheBytes);
  fs.mkdirSync(path.join(root, shaNew), { recursive: true });
  fs.writeFileSync(path.join(root, shaNew, 'blob'), cacheBytes, { mode: 0o444 });
  const record = {
    catalogRecordId: 'catalog-1', source: 'paper', gameVersion: '1.21.5',
    sha256: shaNew, size: cacheBytes.length,
    url: 'https://fill-data.papermc.io/v1/objects/' + shaNew + '/paper-1.21.5-1.jar',
    verifiedAt: Date.now(),
  };
  const resolveVerifiedProof = resolver
    ? async (id) => (id === record.catalogRecordId ? record : null)
    : null;
  const service = new MigrationCandidatePrepare({ db, instances, receipts, locks, dataDir: dir, resolveVerifiedProof });
  return { dir, db, instance, instanceService, locks, lockToken: lock.ownerToken, old, root, shaNew, record, service };
}

test('prepare stages one trusted cache JAR into fresh owned scratch with candidate_ready journal', async () => {
  const s = await seed();
  try {
    const before = {
      instance: s.db.prepare('SELECT state,mc_version,core,core_version FROM instance WHERE id=?').get(s.instance.id),
      receipt: s.db.prepare('SELECT id,status,artifact_sha256 FROM instance_core_receipt WHERE instance_id=?').all(s.instance.id),
      rootFiles: fs.readdirSync(s.instance.isolation.rootDir).sort(),
    };
    const out = await s.service.prepare({ instanceId: s.instance.id, targetMcVersion: '1.21.5', targetCore: 'paper', catalogRecordId: 'catalog-1', lockToken: s.lockToken });
    assert.equal(out.status, 'candidate_ready');
    assert.equal(out.artifactSha256, s.shaNew);
    assert.equal(out.oldReceiptId, s.old.receiptId);
    assert.equal(Object.values(out).some((v) => typeof v === 'string' && path.isAbsolute(v)), false, 'public result has no absolute paths');
    const scratch = path.join(s.dir, 'migration-staging', out.scratchId);
    assert.deepEqual(fs.readdirSync(scratch).sort(), ['owner.json', 'server']);
    assert.deepEqual(fs.readdirSync(path.join(scratch, 'server')), ['server.jar']);
    assert.equal(fs.existsSync(path.join(scratch, 'world')), false);
    assert.equal(fs.existsSync(path.join(scratch, 'eula.txt')), false);
    assert.equal(sha(fs.readFileSync(path.join(scratch, 'server', 'server.jar'))), s.shaNew);
    const txn = s.db.prepare('SELECT phase,artifact_sha256,old_receipt_id,operation_id FROM instance_migration_txn WHERE migration_id=?').get(out.migrationId);
    assert.deepEqual({ ...txn }, { phase: 'candidate_ready', artifact_sha256: s.shaNew, old_receipt_id: s.old.receiptId, operation_id: 'op-prep' });
    assert.deepEqual({
      instance: s.db.prepare('SELECT state,mc_version,core,core_version FROM instance WHERE id=?').get(s.instance.id),
      receipt: s.db.prepare('SELECT id,status,artifact_sha256 FROM instance_core_receipt WHERE instance_id=?').all(s.instance.id),
      rootFiles: fs.readdirSync(s.instance.isolation.rootDir).sort(),
    }, before);
    fs.rmSync(scratch, { recursive: true, force: true });
  } finally { s.db.close(); fs.rmSync(s.dir, { recursive: true, force: true }); }
});

test('without injected resolver only refuses; raw caller fields are not proof', async () => {
  const s = await seed({ resolver: false });
  try {
    await assert.rejects(() => s.service.prepare({ instanceId: s.instance.id, targetMcVersion: '1.21.5', targetCore: 'paper', catalogRecordId: 'catalog-1', lockToken: s.lockToken }), (e) => e.details?.code === 'PROVENANCE_RESOLVER_REQUIRED');
    assert.equal(s.db.prepare('SELECT count(*) c FROM instance_migration WHERE instance_id=?').get(s.instance.id).c, 0);
  } finally { s.db.close(); fs.rmSync(s.dir, { recursive: true, force: true }); }
});

test('reject matrix: stale/url/core/size/sha/cache object/live lock failures no journal', async () => {
  const cases = [
    [(r) => ({ ...r, verifiedAt: 1 }), 'PROVENANCE_STALE'],
    [(r) => ({ ...r, url: 'https://fill-data.papermc.io/x#frag' }), 'PROVENANCE_PROOF_UNTRUSTED'],
    [(r) => ({ ...r, source: 'mojang' }), 'PROVENANCE_PROOF_CORE_MISMATCH'],
    [(r) => ({ ...r, size: r.size + 1 }), 'PROVENANCE_SIZE_MISMATCH'],
  ];
  for (const [mutate, code] of cases) {
    const s = await seed();
    try {
      const record = mutate(s.record);
      s.service.resolveVerifiedProof = async () => record;
      let caught = null;
      try { await s.service.prepare({ instanceId: s.instance.id, targetMcVersion: '1.21.5', targetCore: 'paper', catalogRecordId: 'catalog-1', lockToken: s.lockToken }); } catch (e) { caught = e; }
      assert.equal(caught?.details?.code, code, `expected ${code}, got ${caught?.details?.code ?? caught?.message}`);
      assert.equal(s.db.prepare('SELECT count(*) c FROM instance_migration WHERE instance_id=?').get(s.instance.id).c, 0);
    } finally { s.db.close(); fs.rmSync(s.dir, { recursive: true, force: true }); }
  }
  // SHA mismatch: wrong bytes at the content-addressed leaf for the approved record.
  const s = await seed();
  try {
    const blob = path.join(s.root, s.shaNew, 'blob');
    fs.chmodSync(blob, 0o644);
    fs.writeFileSync(blob, Buffer.alloc(s.record.size, 0x78));
    await assert.rejects(() => s.service.prepare({ instanceId: s.instance.id, targetMcVersion: '1.21.5', targetCore: 'paper', catalogRecordId: 'catalog-1', lockToken: s.lockToken }), (e) => e.details?.code === 'PROVENANCE_SHA_MISMATCH');
    assert.equal(s.db.prepare('SELECT count(*) c FROM instance_migration WHERE instance_id=?').get(s.instance.id).c, 0);
  } finally { s.db.close(); fs.rmSync(s.dir, { recursive: true, force: true }); }
});

test('cache object symlink/hardlink rejected; pre-DB fault cleans owned scratch', async () => {
  const s = await seed();
  try {
    const blob = path.join(s.root, s.shaNew, 'blob');
    const hard = path.join(s.root, s.shaNew, 'hard');
    fs.linkSync(blob, hard);
    await assert.rejects(() => s.service.prepare({ instanceId: s.instance.id, targetMcVersion: '1.21.5', targetCore: 'paper', catalogRecordId: 'catalog-1', lockToken: s.lockToken }), (e) => e.details?.code === 'CACHE_OBJECT_INVALID');
    fs.unlinkSync(hard);
    const real = path.join(s.root, 'realblob');
    fs.renameSync(blob, real);
    fs.symlinkSync(real, blob);
    await assert.rejects(() => s.service.prepare({ instanceId: s.instance.id, targetMcVersion: '1.21.5', targetCore: 'paper', catalogRecordId: 'catalog-1', lockToken: s.lockToken }), (e) => e.details?.code === 'CACHE_OBJECT_INVALID');
    fs.unlinkSync(blob);
    fs.renameSync(real, blob);
    const faultSvc = new MigrationCandidatePrepare({ db: s.db, instances: s.instanceService.instances, receipts: new CoreReceiptStore({ db: s.db, locks: s.locks, allowTestInsert: true }), locks: s.locks, dataDir: s.dir, resolveVerifiedProof: async () => s.record, faultAfter: 'candidate_copied' });
    await assert.rejects(() => faultSvc.prepare({ instanceId: s.instance.id, targetMcVersion: '1.21.5', targetCore: 'paper', catalogRecordId: 'catalog-1', lockToken: s.lockToken }), (e) => e.code === 'TEST_FAULT');
    assert.equal(s.db.prepare('SELECT count(*) c FROM instance_migration WHERE instance_id=?').get(s.instance.id).c, 0);
    const leftovers = fs.existsSync(path.join(s.dir, 'migration-staging')) ? fs.readdirSync(path.join(s.dir, 'migration-staging')) : [];
    assert.deepEqual(leftovers, []);
  } finally { s.db.close(); fs.rmSync(s.dir, { recursive: true, force: true }); }
});

test('EEXIST never cleans preexisting scratch; cache/artifacts symlink outside dataDir rejected', async () => {
  const s = await seed();
  try {
    s.service.nextMigrationId = 'fixed-scratch-id';
    const pre = path.join(s.dir, 'migration-staging', 'fixed-scratch-id');
    fs.mkdirSync(path.join(pre, 'server'), { recursive: true });
    fs.writeFileSync(path.join(pre, 'owner.json'), JSON.stringify({ owner: 'migration-candidate-prepare/2', migrationId: 'fixed-scratch-id', instanceId: s.instance.id }), { mode: 0o600 });
    fs.writeFileSync(path.join(pre, 'server', 'keep.txt'), 'preexisting');
    await assert.rejects(() => s.service.prepare({ instanceId: s.instance.id, targetMcVersion: '1.21.5', targetCore: 'paper', catalogRecordId: 'catalog-1', lockToken: s.lockToken }), (e) => e.details?.code === 'STAGING_EXISTS');
    assert.equal(fs.existsSync(path.join(pre, 'server', 'keep.txt')), true, 'preexisting scratch must not be removed');
    assert.equal(fs.existsSync(path.join(pre, 'owner.json')), true);
  } finally { s.db.close(); fs.rmSync(s.dir, { recursive: true, force: true }); }

  const t = await seed();
  try {
    const artifacts = path.join(t.dir, 'cache', 'artifacts');
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'mc001-cache-outside-'));
    fs.renameSync(artifacts, path.join(outside, 'real-artifacts'));
    fs.symlinkSync(path.join(outside, 'real-artifacts'), artifacts);
    await assert.rejects(() => t.service.prepare({ instanceId: t.instance.id, targetMcVersion: '1.21.5', targetCore: 'paper', catalogRecordId: 'catalog-1', lockToken: t.lockToken }), (e) => e.details?.code === 'CACHE_ROOT_INVALID');
    fs.rmSync(outside, { recursive: true, force: true });
  } finally { t.db.close(); fs.rmSync(t.dir, { recursive: true, force: true }); }
});
