import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { openDatabase } from '../db/database.js';
import { InstanceRepository, JavaBindingRepository, AuditRepository } from '../db/repositories.js';
import { EventBus } from '../server/events.js';
import { MigrationService } from '../runtime/migration-service.js';

const MIGRATIONS = fileURLToPath(new URL('../db/migrations/', import.meta.url));
test('R104 MigrationService exposes only same-process trial evidence observer; caller DTO cannot mint', () => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'mc001-r104-observer-')));
  const db = openDatabase(path.join(dir, 'data/mc001.sqlite'), MIGRATIONS);
  try {
    const svc = new MigrationService({ db, instances: new InstanceRepository(db), bindings: new JavaBindingRepository(db), audit: new AuditRepository(db), bus: new EventBus({ bufferSize: 10 }), dataDir: dir });
    const observer = svc.getTrialEvidenceObserver();
    assert.equal(observer.service, svc);
    assert.equal(typeof observer.readSameProcessEvidence, 'function');
    assert.equal(observer.readSameProcessEvidence({ migrationId: 'not-a-trial' }), null);
    assert.equal(svc.resolveTrialEvidence('not-a-trial'), null);
    // Caller-supplied evidence/readiness is not an argument and cannot mint.
    assert.equal(observer.readSameProcessEvidence({ migrationId: 'x', readiness: { kind: 'mc-ready', source: 'caller' }, evidence: {} }), null);
    assert.equal(svc.resolveTrialEvidence('not-a-trial'), null);
    console.log('ROUND104-OBSERVER ' + JSON.stringify({ sameProcess: true, callerDtoMinted: false, evidenceCount: 0 }));
  } finally { db.close(); fs.rmSync(dir, { recursive: true, force: true }); }
});


test('R106 generation-staging trial requires expected nonce exact path before spawn', async () => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'mc001-r106-gen-')));
  const dataDir = path.join(dir, 'data'); fs.mkdirSync(dataDir);
  const db = openDatabase(path.join(dataDir, 'mc001.sqlite'), MIGRATIONS);
  try {
    const instanceId = '01a00000-0000-7000-8000-000000001001'; const mid = '01a00000-0000-7000-8000-000000001002'; const nonce = '01a00000-0000-7000-8000-000000001003';
    const root = path.join(dataDir, 'instances', instanceId); const candidate = path.join(dataDir, 'generation-staging', instanceId, nonce); fs.mkdirSync(root, { recursive: true }); fs.mkdirSync(candidate, { recursive: true }); fs.mkdirSync(path.join(candidate, 'server'), { recursive: true }); fs.writeFileSync(path.join(candidate, 'server', 'server.jar'), 'jar');
    const instances = new InstanceRepository(db); instances.insert({ id: instanceId, name: 'r106', mcVersion: '1.21.4', core: 'paper', rootDir: root, state: 'stopped', port: 25590, createdAtMs: Date.now(), updatedAtMs: Date.now() });
    const now = Date.now(); db.prepare(`INSERT INTO instance_migration (id,instance_id,from_mc_version,from_core,from_core_version,to_mc_version,to_core,to_core_version,state,candidate_dir,backup_dir,compatibility_json,created_at_ms,updated_at_ms) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(mid, instanceId, '1.21.4', 'purpur', '1.21.4', '1.21.4', 'purpur', '1.21.4', 'prepared', candidate, null, '{}', now, now);
    const svc = new MigrationService({ db, instances, bindings: new JavaBindingRepository(db), audit: new AuditRepository(db), bus: new EventBus({ bufferSize: 10 }), dataDir, locks: { assertOwned() { throw new Error('must not spawn'); } } });
    await assert.rejects(() => svc.trialWithEvidence({ instanceId, migrationId: mid, lockToken: 'x', input: {} }), (e) => e.details?.code === 'TRIAL_GENERATION_NONCE_REQUIRED');
    await assert.rejects(() => svc.trialWithEvidence({ instanceId, migrationId: mid, lockToken: 'x', generationNonce: '01a00000-0000-7000-8000-000000001999', input: {} }), (e) => e.details?.code === 'TRIAL_CWD_NOT_OWNED');
    assert.equal(svc.readSameProcessEvidence({ migrationId: mid }), null);
    console.log('ROUND106-GEN-TRIAL ' + JSON.stringify({ requiresNonce: true, exactPath: true, noSpawn: true }));
  } finally { db.close(); fs.rmSync(dir, { recursive: true, force: true }); }
});
