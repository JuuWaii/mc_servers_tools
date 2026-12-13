import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { Readable } from 'node:stream';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { readWorldDataVersion } from './round78-paper-upgrade-worlds.mjs';
import { seedVanillaWorld } from './round108-seed-vanilla-world.mjs';

const local = relative => fileURLToPath(new URL(relative, import.meta.url));
const packagedInput = process.env.MC001_MANAGED_MIGRATION_TEST_APP;
const packagedApp = packagedInput ? fs.realpathSync(packagedInput) : null;
if (packagedApp) {
  assert.ok(['BlockIsle.app', 'MC-001.app'].includes(path.basename(packagedApp)));
  assert.equal(fs.realpathSync(process.execPath), path.join(packagedApp, 'Contents/Resources/runtime/node'));
}
const backend = packagedApp ? path.join(packagedApp, 'Contents/Resources/backend') : local('../../backend');
const migrations = path.join(backend, 'db/migrations');
const nativeSource = local('../../desktop/shell/native/generation-rename.c');
const load = file => import(pathToFileURL(path.join(backend, file)));
const [
  { openDatabase }, { AuditRepository, InstanceRepository, JavaBindingRepository, RuntimeRepository },
  { createApp }, { EventBus }, { InstanceLocks }, { OperationService }, { MigrationService }, { ProcessManager },
  { CoreReceiptStore }, { createManagedMigrationOperations }, { armConsent, recordConsent },
  { isPortAvailable }, { collectGenerationTreeBaseline }, { fingerprintManagedSource }, { evaluateGenerationStartupGate },
  { resolveComponent }, { downloadArtifact },
  { JavaService },
] = await Promise.all([
  'db/database.js', 'db/repositories.js', 'server/app.js', 'server/events.js',
  'runtime/instance-locks.js', 'runtime/operations.js', 'runtime/migration-service.js', 'runtime/process-manager.js',
  'runtime/core-receipts.js', 'runtime/managed-migration-operations.js', 'runtime/eula-consent.js',
  'runtime/isolation.js', 'runtime/generation-tree-baseline.js', 'runtime/managed-generation-candidate.js',
  'runtime/generation-startup-gate.js', 'sources/index.mjs', 'sources/download.mjs',
  'runtime/java-service.js',
].map(load));
const javaPath = local('../../.local/managed-jdks/temurin-21/Contents/Home/bin/java');
const vanillaSource = local('../../.local/acceptance/artifacts/vanilla-1.21.3/server.jar');
const vanillaTarget = local('../../.local/acceptance/artifacts/vanilla-1.21.4/server.jar');
const purpurTarget = local('../../.local/acceptance/artifacts/purpur-1.21.4-2416/server.jar');
const SHA = (file, algorithm = 'sha256') => createHash(algorithm).update(fs.readFileSync(file)).digest('hex');
const uuid = n => `01a00000-0000-7000-8000-${String(n).padStart(12, '0')}`;
const SOURCE_URL = 'https://piston-data.mojang.com/v1/objects/45810d238246d90e811d896f87b14695b7fb6839/server.jar';
const TARGET = { targetCore: 'purpur', targetMcVersion: '1.21.4', build: '2416', trustJar: true };
const versionOf = root => readWorldDataVersion(fs.readFileSync(path.join(root, 'world', 'level.dat')));

function fixtureProvider() {
  assert.equal(SHA(purpurTarget), '5d5e7fbac52581f468768260a6ca3fa5879dcb7839ecf2bfbba342a1c639793d');
  assert.equal(SHA(vanillaTarget), '1066970b09e9c671844572291c4a871cc1ac2b85838bf7004fa0e778e10f1358');
  const project = 'https://api.purpurmc.org/v2/purpur';
  const versionUrl = 'https://piston-meta.mojang.com/v1/packages/fixture/1.21.4.json';
  const vanillaUrl = `https://piston-data.mojang.com/v1/objects/${SHA(vanillaTarget, 'sha1')}/server.jar`;
  const snapshots = new Map([
    [project, { versions: ['1.21.4'] }],
    [`${project}/1.21.4/2416`, { md5: SHA(purpurTarget, 'md5') }],
    ['https://launchermeta.mojang.com/mc/game/version_manifest_v2.json', { versions: [{ id: '1.21.4', url: versionUrl }] }],
    [versionUrl, { id: '1.21.4', javaVersion: { majorVersion: 21 },
      downloads: { server: { url: vanillaUrl, size: fs.statSync(vanillaTarget).size, sha1: SHA(vanillaTarget, 'sha1') } } }],
  ]);
  const binaries = new Map([[vanillaUrl, vanillaTarget], [`${project}/1.21.4/2416/download`, purpurTarget]]);
  const requestImpl = async url => {
    const location = String(url);
    if (snapshots.has(location)) {
      return { status: 200, headers: {}, stream: Readable.from([Buffer.from(JSON.stringify(snapshots.get(location)))]) };
    }
    const file = binaries.get(location);
    assert.ok(file, `unexpected provider URL ${location}`);
    return { status: 200, headers: { 'content-length': String(fs.statSync(file).size) }, stream: fs.createReadStream(file) };
  };
  const resolver = async () => [{ address: '93.184.216.34', family: 4 }];
  let downloads = 0;
  return {
    downloadCount: () => downloads,
    resolve: options => resolveComponent({ ...options, opts: { ...options.opts, requestImpl, resolver } }),
    download: options => {
      downloads++;
      return downloadArtifact({ ...options, requestImpl, resolver });
    },
  };
}

for (const scenario of ['rollback after graceful stop', 'stopped rollback commit failure', 'stopped rollback rejects drift',
  'rollback before first start', 'rollback commit failure', 'rollback native uncertainty']) {
test(`scoped HTTP managed generation: ${scenario}`, {
  timeout: 180_000,
  skip: process.platform !== 'darwin' || process.arch !== 'arm64' ||
    ![javaPath, vanillaSource, vanillaTarget, purpurTarget].every(file => fs.existsSync(file)),
}, async t => {
  const dataDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'mc001-managed-http-')));
  const db = openDatabase(path.join(dataDir, 'data', 'mc001.sqlite'), migrations);
  let app, processManager;
  t.after(async () => {
    try {
      if (processManager?.status(uuid(11)).running) await processManager.stop(uuid(11));
      if (app?.server.listening) await new Promise(resolve => { app.server.close(resolve); app.server.closeAllConnections(); });
    } finally {
      db.close();
      const cache = path.join(dataDir, 'cache', 'artifacts');
      if (fs.existsSync(cache)) for (const name of fs.readdirSync(cache)) {
        if (/^[a-f0-9]{64}$/.test(name)) fs.chmodSync(path.join(cache, name), 0o700);
      }
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
  });
  const usePackagedMover = packagedApp && scenario !== 'rollback native uncertainty';
  const bin = usePackagedMover ? undefined : path.join(dataDir, 'generation-rename');
  if (bin) execFileSync('/usr/bin/clang', ['-std=c11', '-Wall', '-Wextra', '-Werror', '-o', bin, nativeSource]);
  assert.equal(SHA(vanillaSource, 'sha1'), '45810d238246d90e811d896f87b14695b7fb6839');
  const java = fs.realpathSync(javaPath);
  let port;
  for (let candidate = 39200; candidate < 39220; candidate++) {
    if (await isPortAvailable(candidate)) { port = candidate; break; }
  }
  assert.ok(port);
  const instanceId = uuid(11), peerId = uuid(12), receiptId = uuid(13);
  const root = path.join(dataDir, 'instances', instanceId);
  fs.mkdirSync(path.join(root, 'server'), { recursive: true });
  fs.mkdirSync(path.join(root, 'tmp'), { mode: 0o700 });
  fs.copyFileSync(vanillaSource, path.join(root, 'server/server.jar'));
  await seedVanillaWorld(root, java, port);
  assert.equal(versionOf(root), 4082);
  const peer = path.join(dataDir, 'instances', peerId);
  fs.mkdirSync(peer);
  fs.writeFileSync(path.join(peer, 'sentinel'), 'protected instance');
  const now = Date.now();
  const instanceInsert = db.prepare(`INSERT INTO instance(id,name,mc_version,core,root_dir,state,server_port,created_at_ms,updated_at_ms)
    VALUES (?,?,'1.21.3','vanilla',?,'stopped',?,?,?)`);
  instanceInsert.run(instanceId, 'source', root, port, now, now);
  instanceInsert.run(peerId, 'peer', peer, port+20, now, now);
  db.prepare(`INSERT INTO instance_core_receipt(id,instance_id,receipt_version,provider,instance_core,game_version,artifact_sha256,
    artifact_size,artifact_path_relative,artifact_source_url,installer_version,status,created_at_ms)
    VALUES (?,?,1,'mojang','vanilla','1.21.3',?,?,'server/server.jar',?,'http-fixture','active',?)`)
    .run(receiptId,instanceId,SHA(vanillaSource),fs.statSync(vanillaSource).size,SOURCE_URL,now);
  const { nonce, phrase } = armConsent(db, instanceId);
  recordConsent(db, instanceId, { nonce, confirmation: phrase, eulaPath: path.join(root, 'eula.txt') });

  const bus = new EventBus({ bufferSize: 256 });
  const audit = new AuditRepository(db);
  const instances = new InstanceRepository(db);
  const bindings = new JavaBindingRepository(db);
  const runtimes = new RuntimeRepository(db);
  const javaService = new JavaService({ runtimes, bindings, instances, audit, bus, dataDir,
    javaRoots: [path.dirname(path.dirname(java))] });
  const registered = javaService.importRuntime({ absPath: java, consentToProbeJava: true }, { actor: 'owner' }).runtime;
  javaService.setBinding(instanceId, { runtimeId: registered.id, confirm: true }, { actor: 'owner' });
  assert.equal(registered.kind, 'user');
  assert.equal(runtimes.get(registered.id).sha256, null);
  const instanceLocks = new InstanceLocks({ db });
  const operations = new OperationService({ db, bus, audit });
  const coreReceipts = new CoreReceiptStore({ db, locks: instanceLocks });
  const migrationService = new MigrationService({ db, instances, bindings, audit, bus, dataDir,
    locks: instanceLocks, legacyDirectoryConfirm: false });
  const upstream = fixtureProvider();
  const managedMigrations = createManagedMigrationOperations({ db, instances, bindings, runtimes, coreReceipts, instanceLocks,
    operations, audit, dataDir, migrationService, ...upstream, nativeExecutable: bin });
  processManager = new ProcessManager({ db, instances, bindings, audit, bus, dataDir, locks: instanceLocks, coreReceipts });
  const limits = { maxBodyBytes: 8192, authFailuresPerMinute: 10, requestTimeoutMs: 10000, headersTimeoutMs: 10000, keepAliveTimeoutMs: 1000 };
  const tokenStore = {
    verify(header) {
      const subject = {
        'Bearer owner': { actor: 'owner', scopes: ['read', 'operate'], instanceIds: [instanceId] },
        'Bearer peer': { actor: 'peer', scopes: ['read', 'operate'], instanceIds: [peerId] },
        'Bearer reader': { actor: 'reader', scopes: ['read'], instanceIds: [instanceId] },
      }[header];
      return subject ?? null;
    },
    hasScope(session, scope) { return session.scopes.includes(scope); },
  };
  const scopedEvents = [];
  const ready = new Set();
  bus.subscribe(event => {
    if (event.topic === 'operation.progress') scopedEvents.push(event);
    if (event.topic === 'process.ready') ready.add(event.instanceId);
  });

  app = createApp({ config: { host: '127.0.0.1', port: 0, dataDir, limits }, bus, tokenStore,
    services: { instances, audit, coreReceipts, operations, migrationService, managedMigrations, processManager } });
  await new Promise(resolve => app.server.listen(0, '127.0.0.1', resolve));


  const base = `http://127.0.0.1:${app.server.address().port}/api/v1`;
  const request = async (route, { actor = 'owner', body } = {}) => {
    const response = await fetch(base + route, {
      method: body === undefined ? 'GET' : 'POST',
      headers: { authorization: `Bearer ${actor}`, 'content-type': 'application/json', 'x-request-id': 'r11-http-test' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: response.status, body: await response.json() };
  };
  const endpoint = `/instances/${instanceId}/migrations/publish`;
  assert.equal((await request(endpoint, { actor: 'peer', body: TARGET })).status, 403);
  assert.equal((await request(endpoint, { actor: 'reader', body: TARGET })).status, 403);
  assert.equal((await request(endpoint, { body: { ...TARGET, url: SOURCE_URL } })).status, 400);
  const capabilities = (await request('/meta')).body.capabilities.migrations.managedPublish;
  assert.deepEqual(capabilities, { available: true, targetCore: 'purpur', targetVersions: ['1.21.4', '1.21.5'], requiresExactBuild: true });

  db.prepare("UPDATE runtime_java SET state='deprecated' WHERE id=?").run(registered.id);
  const unavailableJava = await request(endpoint, { body: TARGET });
  assert.equal(unavailableJava.status, 409);
  assert.equal(unavailableJava.body.error.details.code, 'RUNTIME_NOT_ACTIVE');
  assert.equal(upstream.downloadCount(), 0);
  db.prepare("UPDATE runtime_java SET state='active' WHERE id=?").run(registered.id);

  assert.equal((await request(endpoint, { body: { ...TARGET, expectedMd5:'invalid' } })).status, 400);
  const wrongHash = await request(endpoint, { body: { ...TARGET, expectedMd5:'0'.repeat(32) } });
  assert.equal(wrongHash.status, 202);
  await operations.whenSettled(wrongHash.body.operation.id);
  const failedHash = (await request(`/operations/${wrongHash.body.operation.id}`)).body.operation;
  assert.equal(failedHash.error.code, 'MANAGED_MIGRATION_ARTIFACT_CHANGED');
  assert.equal(upstream.downloadCount(), 0);
  assert.equal(migrationService.list(instanceId).length, 0);
  assert.equal(fs.existsSync(path.join(dataDir, 'generation-staging')), false);

  // Simulate a previous daemon stopping after durable preparation, before trial.
  const interrupted = new OperationService({ db, bus, audit }).create({ kind: 'migration.publish', instanceId });
  const priorId = uuid(16), priorNonce = uuid(17);
  const priorDir = path.join(dataDir, 'generation-staging', instanceId, priorNonce);
  fs.mkdirSync(priorDir, { recursive: true });
  fs.writeFileSync(path.join(priorDir, 'forensic-fixture'), 'original interrupted candidate');
  const baseline = await collectGenerationTreeBaseline({ root });
  db.prepare(`INSERT INTO instance_migration(id,instance_id,from_mc_version,from_core,to_mc_version,to_core,state,candidate_dir,created_at_ms,updated_at_ms)
    VALUES (?,?,'1.21.3','vanilla','1.21.4','purpur','prepared',?,?,?)`).run(priorId,instanceId,priorDir,now,now);
  db.prepare(`INSERT INTO instance_migration_txn(migration_id,phase,old_receipt_id,operation_id,backup_manifest_json,created_at_ms,updated_at_ms)
    VALUES (?,'candidate_ready',?,?,?,?,?)`).run(priorId,receiptId,interrupted.id,
    JSON.stringify({ kind:'managed-candidate-v1',scratchId:priorNonce,sourceDigest:fingerprintManagedSource(baseline) }),now,now);
  operations.reconcileInterruptedMigrations();
  const priorOp = await request(`/operations/${interrupted.id}`);
  assert.equal(priorOp.body.operation.state, 'failed');
  assert.equal(priorOp.body.operation.error.code, 'MANAGED_MIGRATION_INTERRUPTED');
  const statusUrl = `/instances/${instanceId}/migrations/${priorId}/publication-status`;
  const recovery = `/instances/${instanceId}/migrations/${priorId}/rollback`;
  assert.equal((await request(statusUrl)).body.managed.action, 'try-rollback-unstarted-candidate');
  assert.equal((await request(recovery, { actor:'peer',body:{} })).status, 403);
  db.prepare("UPDATE instance_migration_txn SET java_snapshot_json='{}' WHERE migration_id=?").run(priorId);
  assert.equal((await request(recovery, { body:{} })).body.error.details.code, 'MANAGED_GENERATION_RECOVERY_REQUIRED');
  db.prepare("UPDATE instance_migration_txn SET java_snapshot_json=NULL WHERE migration_id=?").run(priorId);
  const drift = path.join(root, 'unexpected-fixture-drift');
  fs.writeFileSync(drift, 'changed source after staging');
  assert.equal((await request(recovery, { body:{} })).body.error.details.code, 'MANAGED_GENERATION_SOURCE_CHANGED');
  fs.unlinkSync(drift);
  assert.equal((await request(recovery, { body:{} })).body.migration.state, 'rolled_back');
  assert.equal(fs.readFileSync(path.join(priorDir, 'forensic-fixture'), 'utf8'), 'original interrupted candidate');
  assert.equal((await evaluateGenerationStartupGate({ db, instanceId, journalRoot:path.join(dataDir,'generation-journal') })).status, 'allow');

  const accepted = await request(endpoint, { body: { ...TARGET, expectedMd5:SHA(purpurTarget,'md5') } });
  assert.equal(accepted.status, 202, JSON.stringify(accepted.body));
  const opUrl = `/operations/${accepted.body.operation.id}`;
  assert.equal((await request(opUrl, { actor: 'peer' })).status, 403);
  let op;
  for (let i = 0; i < 600; i++) {
    op = (await request(opUrl)).body.operation;
    if (['succeeded', 'failed', 'cancelled'].includes(op.state)) break;
    await delay(100);
  }
  const failedTrial = op.progress?.migrationId && op.state !== 'succeeded'
    ? migrationService.get(op.progress.migrationId).trialEvidence : null;
  assert.equal(op.state, 'succeeded', JSON.stringify({ operation:op, trial:failedTrial?.slice(-1200) }));
  assert.equal(upstream.downloadCount(), 2);
  assert.equal(op.result.instanceId, instanceId);
  assert.equal(new OperationService({ db, bus, audit }).get(op.id).result.receiptId, op.result.receiptId);
  assert.ok(scopedEvents.every(event => event.instanceId === instanceId));
  assert.ok(scopedEvents.some(event => event.data.progress?.phase === 'publish-generation'));
  assert.equal(db.prepare("SELECT count(*) AS n FROM audit_log WHERE instance_id=? AND actor='owner' AND action='instance.migration.published'").get(instanceId).n, 1);
  assert.equal(versionOf(root), 4189);
  const publishedNonce = db.prepare('SELECT commit_nonce FROM instance_migration_txn WHERE migration_id=?').get(op.result.migrationId).commit_nonce;
  const retained = path.join(dataDir, 'generations', instanceId, `old-${publishedNonce}`);
  const archived = path.join(dataDir, 'generations', instanceId, `new-${publishedNonce}`);
  assert.equal(versionOf(retained), 4082);
  assert.equal(fs.readFileSync(path.join(peer, 'sentinel'), 'utf8'), 'protected instance');

  const rollbackEndpoint = `/instances/${instanceId}/migrations/${op.result.migrationId}/rollback-published`;
  const confirmation = { confirm: 'rollback-published-generation', expectedReceiptId: op.result.receiptId };
  const rollback = async (body = confirmation) => {
    const queued = await request(rollbackEndpoint, { body });
    assert.equal(queued.status, 202, JSON.stringify(queued.body));
    const id = queued.body.operation.id;
    await operations.whenSettled(id);
    return (await request(`/operations/${id}`)).body.operation;
  };
  const gate = () => evaluateGenerationStartupGate({ db, instanceId, journalRoot: path.join(dataDir, 'generation-journal') });
  const publishedStatusUrl = `/instances/${instanceId}/migrations/${op.result.migrationId}/publication-status`;
  const rollbackStatus = async () => (await request(publishedStatusUrl)).body.managed.postpublishRollback;
  assert.deepEqual(await rollbackStatus(), { state:'candidate', expectedReceiptId:op.result.receiptId });
  const afterLaunch = ['rollback after graceful stop', 'stopped rollback commit failure', 'stopped rollback rejects drift'].includes(scenario);
  const peerTree = await collectGenerationTreeBaseline({ root:peer });
  const peerRow = instances.get(peerId);
  const assertPeer = async () => {
    assert.deepEqual(instances.get(peerId), peerRow);
    assert.equal((await collectGenerationTreeBaseline({ root:peer })).digest, peerTree.digest);
    assert.equal(db.prepare('SELECT 1 FROM instance_process WHERE instance_id=?').get(peerId), undefined);
  };
  if (afterLaunch) {
    const started = await request(`/instances/${instanceId}/actions`, { body:{ action:'start',trustJar:true,coreReceiptId:op.result.receiptId } });
    assert.equal(started.status, 200, JSON.stringify(started.body));
    const run = () => db.prepare('SELECT ready FROM instance_generation_launch WHERE instance_id=?').get(instanceId);
    for (let i = 0; i < 600 && run()?.ready !== 1; i++) await delay(100);
    assert.equal(run()?.ready, 1);
    assert.equal((await rollback()).error.code, 'ROLLBACK_PUBLISHED_NOT_ELIGIBLE');
    const console = await request(`/instances/${instanceId}/console`, { body:{ command:'scoreboard objectives add rollback_proof dummy' } });
    assert.equal(console.status, 200, JSON.stringify(console.body));
    const savedScoreboard = () => processManager.logBuffer(instanceId).since().some(line => line.line.includes('Created new objective'));
    for (let i = 0; i < 100 && !savedScoreboard(); i++) await delay(100);
    assert.ok(savedScoreboard());
    assert.equal((await request(`/instances/${instanceId}/actions`, { body:{ action:'stop' } })).status, 200);
    const cleanStop = db.prepare('SELECT * FROM instance_generation_clean_stop WHERE instance_id=?').get(instanceId);
    assert.ok(cleanStop, 'graceful-stop witness was not recorded');
    assert.equal(await isPortAvailable(port), true);
    assert.deepEqual(await rollbackStatus(), { state:'candidate', expectedReceiptId:op.result.receiptId });
    assert.equal(fs.existsSync(path.join(root,'world','data','scoreboard.dat')), true);
    if (scenario === 'rollback after graceful stop') {
      // A crash/recovery-style row cannot consume a historical stop witness.
      db.prepare("UPDATE instance_generation_launch SET state='uncertain' WHERE instance_id=?").run(instanceId);
      assert.equal((await rollbackStatus()).state, 'unavailable');
      assert.equal((await rollback()).error.code, 'ROLLBACK_PUBLISHED_STOP_UNPROVEN');
      assert.equal(fs.existsSync(archived), false);
      db.prepare("UPDATE instance_generation_launch SET state='restartable' WHERE instance_id=?").run(instanceId);
    }
    if (scenario === 'stopped rollback rejects drift') {
      const drift = path.join(root, 'world', 'after-stop-edit.txt');
      fs.writeFileSync(drift, 'post-stop write');
      assert.equal((await rollback()).error.code, 'ROLLBACK_PUBLISHED_UNPROVEN');
      assert.equal(coreReceipts.getActive(instanceId).id, op.result.receiptId);
      assert.equal(fs.existsSync(archived), false);
      assert.equal(fs.existsSync(retained), true);
      await assertPeer();
      return;
    }
  }
  {
    assert.equal((await request(rollbackEndpoint, { actor: 'peer', body: confirmation })).status, 403);
    assert.equal((await request(rollbackEndpoint, { body: { expectedReceiptId: op.result.receiptId } })).status, 400);
    assert.equal((await rollback({ ...confirmation, expectedReceiptId: receiptId })).error.code, 'ROLLBACK_PUBLISHED_NOT_ELIGIBLE');
    const oldProperties = fs.readFileSync(path.join(retained, 'server.properties'));
    const oldTree = await collectGenerationTreeBaseline({ root:retained });
    const newTree = await collectGenerationTreeBaseline({ root });
    const newProperties = fs.readFileSync(path.join(root, 'server.properties'));
    if (scenario === 'rollback native uncertainty') {
      execFileSync('/usr/bin/clang', ['-std=c11', '-Wall', '-Wextra', '-Werror',
        '-DMC001_R94_TEST_FSYNC_FAIL', '-o', bin, nativeSource]);
      assert.equal((await rollback()).error.code, 'ROLLBACK_PUBLISHED_RECOVERY_REQUIRED');
      assert.equal((await gate()).reason, 'POSTPUBLISH_ROLLBACK_PENDING');
      assert.equal((await rollbackStatus()).state, 'recovery_required');
      assert.equal(fs.existsSync(root), false);
      assert.equal((await collectGenerationTreeBaseline({ root:retained })).digest, oldTree.digest);
      assert.equal((await collectGenerationTreeBaseline({ root:archived })).digest, newTree.digest);
      assert.equal(coreReceipts.getActive(instanceId).id, op.result.receiptId);
      assert.equal((await rollback()).error.code, 'ROLLBACK_PUBLISHED_RECOVERY_REQUIRED');
      await assertPeer();
      return;
    }
    if (scenario === 'rollback commit failure' || scenario === 'stopped rollback commit failure') {
      db.exec(`CREATE TEMP TRIGGER fail_rollback_metadata BEFORE UPDATE ON main.instance_core_receipt
        WHEN OLD.status='superseded' AND NEW.status='active'
        BEGIN SELECT RAISE(ABORT, 'forced restore receipt failure'); END`);
      const failed = await rollback();
      assert.equal(failed.error.code, 'ROLLBACK_PUBLISHED_RECOVERY_REQUIRED', JSON.stringify(failed));
      assert.equal((await gate()).reason, 'POSTPUBLISH_ROLLBACK_PENDING');
      assert.equal((await rollbackStatus()).state, 'recovery_required');
      assert.equal(coreReceipts.getActive(instanceId).id, op.result.receiptId);
      assert.equal(migrationService.get(op.result.migrationId).state, 'switched');
      assert.equal((await rollback()).error.code, 'ROLLBACK_PUBLISHED_RECOVERY_REQUIRED');
      const refused = await request(`/instances/${instanceId}/actions`, { body:{ action:'start',trustJar:true,coreReceiptId:op.result.receiptId } });
      assert.equal(refused.status, 409);
    } else {
      for (const tree of afterLaunch ? [] : [root, retained]) {
        const drift = path.join(tree, 'unexpected-after-publication');
        fs.writeFileSync(drift, 'external modification');
        assert.equal((await rollback()).error.code, 'ROLLBACK_PUBLISHED_UNPROVEN');
        assert.equal(fs.existsSync(archived), false);
        fs.unlinkSync(drift);
      }
      db.prepare('INSERT INTO instance_lock(instance_id,owner_pid,acquired_at_ms) VALUES (?,?,?)').run(instanceId,process.pid,now);
      assert.equal((await rollback()).error.code, 'ROLLBACK_PUBLISHED_NOT_ELIGIBLE');
      db.prepare('DELETE FROM instance_lock WHERE instance_id=?').run(instanceId);
      const done = await rollback();
      assert.equal(done.state, 'succeeded', JSON.stringify(done));
      assert.deepEqual(done.result, { instanceId, migrationId:op.result.migrationId,receiptId });
      assert.deepEqual(new OperationService({ db,bus,audit }).get(done.id).result,done.result);
      assert.equal(coreReceipts.getActive(instanceId).id, receiptId);
      assert.equal(migrationService.get(op.result.migrationId).state, 'rolled_back');
      assert.equal((await rollbackStatus()).state, 'complete');
      assert.equal((await gate()).reason, 'POSTPUBLISH_ROLLBACK_VERIFIED');
      if (afterLaunch) {
        const completed = db.prepare('SELECT operation_id FROM instance_generation_postpublish_rollback WHERE instance_id=?').get(instanceId);
        assert.deepEqual((await rollback()).result, done.result);
        assert.deepEqual(db.prepare('SELECT operation_id FROM instance_generation_postpublish_rollback WHERE instance_id=?').get(instanceId), completed);
      }
      const coldDb = openDatabase(path.join(dataDir,'data','mc001.sqlite'), migrations);
      try {
        assert.equal((await evaluateGenerationStartupGate({ db:coldDb, instanceId,
          journalRoot:path.join(dataDir,'generation-journal') })).reason, 'POSTPUBLISH_ROLLBACK_VERIFIED');
      } finally { coldDb.close(); }
    }
    assert.equal(versionOf(root), 4082);
    assert.equal(versionOf(archived), 4189);
    assert.deepEqual(fs.readFileSync(path.join(root, 'server.properties')), oldProperties);
    assert.deepEqual(fs.readFileSync(path.join(archived, 'server.properties')), newProperties);
    assert.equal((await collectGenerationTreeBaseline({ root })).digest, oldTree.digest);
    assert.equal((await collectGenerationTreeBaseline({ root:archived })).digest, newTree.digest);
    assert.equal(fs.existsSync(retained), false);
    if (afterLaunch) assert.equal(fs.existsSync(path.join(archived,'world','data','scoreboard.dat')), true);
    if (['rollback before first start', 'rollback after graceful stop'].includes(scenario)) {
      ready.delete(instanceId);
      const restored = await request(`/instances/${instanceId}/actions`, { body:{ action:'start',trustJar:true,coreReceiptId:receiptId } });
      assert.equal(restored.status, 200, JSON.stringify(restored.body));
      for (let i = 0; i < 600 && !ready.has(instanceId); i++) await delay(100);
      assert.ok(ready.has(instanceId));
      assert.equal((await request(`/instances/${instanceId}/actions`, { body:{ action:'stop' } })).status, 200);
      assert.equal((await gate()).reason, 'POSTPUBLISH_ROLLBACK_VERIFIED');
    }
    assert.equal(await isPortAvailable(port), true);
    await assertPeer();
  }
});
}
