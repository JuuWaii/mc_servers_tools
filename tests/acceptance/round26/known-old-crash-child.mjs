// Test-only crash child. It runs the publication executor through its
// after_precommit phase, performs the candidate→live rename, then SIGKILLs
// itself. Parent test owns the temp fixture and cleanup.
import fs from 'node:fs';
import os from 'node:os';
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { openDatabase } from '../../../backend/db/database.js';
import { InstanceRepository, AuditRepository } from '../../../backend/db/repositories.js';
import { EventBus } from '../../../backend/server/events.js';
import { InstanceService } from '../../../backend/runtime/instance-service.js';
import { CoreReceiptStore } from '../../../backend/runtime/core-receipts.js';
import { InstanceLocks } from '../../../backend/runtime/instance-locks.js';
import { MigrationPublicationExecutor } from '../../../backend/runtime/migration-publication-executor.js';

const MIGRATIONS = fileURLToPath(new URL('../../../backend/db/migrations/', import.meta.url));
const [requestedDir, migrationId, fixtureNonce] = process.argv.slice(2);
assert.match(migrationId ?? '', /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/);
assert.match(fixtureNonce ?? '', /^[0-9a-f]{64}$/);
const dataDir = fs.realpathSync(requestedDir);
assert.equal(path.dirname(dataDir), fs.realpathSync(os.tmpdir()));
assert.match(path.basename(dataDir), /^mc001-r26-crash-[A-Za-z0-9]+$/);
const marker = path.join(dataDir, '.round26-fixture');
assert.ok(fs.lstatSync(marker).isFile());
assert.equal(fs.readFileSync(marker, 'utf8'), fixtureNonce);
const db = openDatabase(path.join(dataDir, 'data', 'mc001.sqlite'), MIGRATIONS);
const bus = new EventBus({ bufferSize: 10 });
const instances = new InstanceRepository(db);
const audit = new AuditRepository(db);
const service = new InstanceService({ instances, audit, bus, dataDir });
const instanceId = db.prepare('SELECT instance_id FROM instance_migration WHERE id=?').get(migrationId).instance_id;
const receiptLocks = new InstanceLocks({ db, ownerPid: process.pid, bootId: `crash-${process.pid}` });
const receipts = new CoreReceiptStore({ db, locks: receiptLocks, installerVersion: 'round26-crash' });
const lock = await receiptLocks.acquire(instanceId, { purpose: 'core-write', operationId: `crash-${process.pid}` });
const executor = new MigrationPublicationExecutor({ db, instances, receipts, locks: receiptLocks, dataDir, faultAfter: 'after_precommit' });
await assert.rejects(executor.execute({ migrationId, lockToken: lock.ownerToken }), (error) => error.code === 'TEST_FAULT' && error.message.endsWith('after_precommit'));
const journal = db.prepare('SELECT phase, commit_nonce FROM instance_migration_txn WHERE migration_id=?').get(migrationId);
assert.equal(journal.phase, 'promoted');
assert.ok(journal.commit_nonce);
const migration = db.prepare('SELECT candidate_dir FROM instance_migration WHERE id=?').get(migrationId);
const instance = instances.get(instanceId);
const candidateRoot = path.join(dataDir, 'migration-staging', migrationId);
const instanceRoot = path.join(dataDir, 'instances', instanceId);
assert.equal(fs.realpathSync(migration.candidate_dir), candidateRoot);
assert.equal(fs.realpathSync(instance.rootDir), instanceRoot);
const candidate = path.join(candidateRoot, 'server', 'server.jar');
const live = path.join(instanceRoot, 'server', 'server.jar');
for (const file of [candidate, live]) {
  assert.equal(fs.realpathSync(file), file);
  assert.ok(fs.lstatSync(file).isFile());
}
fs.renameSync(candidate, live);
process.kill(process.pid, 'SIGKILL');
