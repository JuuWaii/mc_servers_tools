import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { openDatabase } from '../../backend/db/database.js';
import { InstanceRepository, AuditRepository, RuntimeRepository, JavaBindingRepository } from '../../backend/db/repositories.js';
import { EventBus } from '../../backend/server/events.js';
import { InstanceService } from '../../backend/runtime/instance-service.js';
import { JavaService } from '../../backend/runtime/java-service.js';
import { MigrationService } from '../../backend/runtime/migration-service.js';
import { CoreReceiptStore } from '../../backend/runtime/core-receipts.js';
import { InstanceLocks } from '../../backend/runtime/instance-locks.js';
import { classifyMigrationIntegrity } from '../../backend/runtime/migration-integrity.js';

const MIGRATIONS = fileURLToPath(new URL('../../backend/db/migrations/', import.meta.url));
const JDK_ROOT = fileURLToPath(new URL('../../.local/managed-jdks', import.meta.url));
const J21 = path.join(JDK_ROOT, 'temurin-21', 'Contents', 'Home', 'bin', 'java');
const sha = (b) => createHash('sha256').update(b).digest('hex');
let ctx;

before(() => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mc001-r11-mig-'));
  const db = openDatabase(path.join(dir, 'data', 'mc001.sqlite'), MIGRATIONS);
  const bus = new EventBus({ bufferSize: 50 });
  const instances = new InstanceRepository(db);
  const audit = new AuditRepository(db);
  const runtimes = new RuntimeRepository(db);
  const bindings = new JavaBindingRepository(db);
  const instanceService = new InstanceService({ instances, audit, bus, dataDir: dir, bindings });
  const javaService = new JavaService({ runtimes, bindings, instances, audit, bus, dataDir: dir, javaRoots: [JDK_ROOT] });
  const migrationService = new MigrationService({ db, instances, bindings, audit, bus, dataDir: dir });
  const locks = new InstanceLocks({ db });
  const coreReceipts = new CoreReceiptStore({ db, locks, allowTestInsert: true });
  const instance = instanceService.create({ name: 'r11-migration', mcVersion: '1.21.4', core: 'paper', port: 36201 });
  const runtime = javaService.importRuntime({ absPath: J21, consentToProbeJava: true }).runtime;
  javaService.setBinding(instance.id, { runtimeId: runtime.id, confirm: true });
  const oldJar = Buffer.from('old-server-jar');
  const root = instance.isolation.rootDir;
  fs.rmSync(path.join(root, 'world'), { recursive: true, force: true }); // real no-world fixture
  fs.mkdirSync(path.join(root, 'server'), { recursive: true });
  fs.writeFileSync(path.join(root, 'server', 'server.jar'), oldJar);
  // No world fixture: no world/ dir at all.
  coreReceipts.recordFixture({
    instanceId: instance.id, source: 'paper', instanceCore: 'paper', gameVersion: '1.21.4',
    artifactSha256: sha(oldJar), artifactSize: oldJar.length,
    artifactSourceUrl: 'https://fill-data.papermc.io/v1/objects/5ee4f542f628a14c644410b08c94ea42e772ef4d29fe92973636b6813d4eaffc/paper-1.21.4-232.jar',
  });
  ctx = { dir, db, instanceService, migrationService, coreReceipts, instance, root, oldJar, newJar: Buffer.from('new-server-jar') };
});
after(() => { ctx.db.close(); fs.rmSync(ctx.dir, { recursive: true, force: true }); });

test('migration prepared/switched does not manage active core receipt; rollback restores old pair but receipt integration remains a gap', () => {
  const mig = ctx.migrationService.begin(ctx.instance.id, {
    targetMcVersion: '1.21.5', targetCore: 'paper', targetArtifactSha256: sha(ctx.newJar),
  });
  let integrity = classifyMigrationIntegrity(ctx.db, ctx.instance.id);
  assert.equal(integrity.startAllowed, false);
  assert.equal(integrity.reasonCode, 'MIGRATION_RECOVERY_REQUIRED', 'prepared without 0018 journal is legacy recovery');
  ctx.db.prepare(`INSERT INTO instance_migration_txn (migration_id, phase, target_core, target_version, created_at_ms, updated_at_ms)
    VALUES (?,?,?,?,?,?)`).run(mig.id, 'candidate_ready', 'paper', '1.21.5', Date.now(), Date.now());
  integrity = classifyMigrationIntegrity(ctx.db, ctx.instance.id);
  assert.equal(integrity.status, 'in_progress');
  assert.equal(integrity.reasonCode, 'MIGRATION_IN_PROGRESS');
  const preparedReceipt = ctx.coreReceipts.getActive(ctx.instance.id);
  const preparedJar = fs.readFileSync(path.join(ctx.root, 'server', 'server.jar'));
  assert.equal(preparedReceipt.artifactSha256, sha(preparedJar), 'prepared: old receipt still matches old jar');
  assert.equal(preparedReceipt.status, 'active');

  // Seed a passed fixture trial (no Java/MC process started); this is the
  // adoption API path used by confirm, not a launch.
  ctx.db.prepare("UPDATE instance_migration SET trial_state='passed', trial_quality='mc-ready', trial_pid=NULL WHERE id=?").run(mig.id);
  fs.writeFileSync(path.join(mig.candidateDir, 'server', 'server.jar'), ctx.newJar);
  const confirmed = ctx.migrationService.confirm(ctx.instance.id, mig.id);
  assert.equal(confirmed.state, 'switched');
  const switchedJar = fs.readFileSync(path.join(ctx.root, 'server', 'server.jar'));
  assert.equal(sha(switchedJar), sha(ctx.newJar));
  const switchedReceipt = ctx.coreReceipts.getActive(ctx.instance.id);
  integrity = classifyMigrationIntegrity(ctx.db, ctx.instance.id);
  assert.equal(integrity.status, 'legacy_switched');
  assert.equal(integrity.reasonCode, 'MIGRATION_RECOVERY_REQUIRED', 'switched without committed receipt journal is not startable');
  assert.equal(switchedReceipt.id, preparedReceipt.id, 'old receipt not superseded on confirm');
  assert.notEqual(switchedReceipt.artifactSha256, sha(switchedJar), 'switched: active receipt no longer matches installed jar');
  assert.equal(ctx.instanceService.getOrThrow(ctx.instance.id).mcVersion, '1.21.5');

  const rolled = ctx.migrationService.rollback(ctx.instance.id, mig.id);
  assert.equal(rolled.state, 'rolled_back');
  const restoredJar = fs.readFileSync(path.join(ctx.root, 'server', 'server.jar'));
  assert.equal(sha(restoredJar), sha(ctx.oldJar));
  assert.equal(ctx.coreReceipts.getActive(ctx.instance.id).id, preparedReceipt.id);
  assert.equal(ctx.coreReceipts.getActive(ctx.instance.id).artifactSha256, sha(restoredJar), 'rollback: old receipt/jar pair restored');
  assert.equal(ctx.instanceService.getOrThrow(ctx.instance.id).mcVersion, '1.21.4');
  integrity = classifyMigrationIntegrity(ctx.db, ctx.instance.id);
  assert.equal(integrity.status, 'recovery_required');
  assert.equal(integrity.startAllowed, false);
  assert.equal(integrity.reason, 'rolled_back_with_active_journal', 'rollback leaves stale journal until producer reconciles');
  assert.equal(fs.existsSync(path.join(ctx.root, 'world')), false, 'no-world fixture preserved');
});
