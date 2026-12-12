import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { openDatabase } from '../db/database.js';
import { InstanceRepository, AuditRepository, JavaBindingRepository } from '../db/repositories.js';
import { InstanceService } from '../runtime/instance-service.js';
import { InstanceLocks } from '../runtime/instance-locks.js';
import { CoreReceiptStore } from '../runtime/core-receipts.js';
import { OperationService } from '../runtime/operations.js';
import { startClone, recoverClones } from '../runtime/instance-clone.js';
import { reserveLoopbackPort, isPortAvailable } from '../runtime/isolation.js';

const hash = data => createHash('sha256').update(data).digest('hex');
async function fixture(t) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mc001-clone-'));
  const db = openDatabase(path.join(dataDir, 'db'), fileURLToPath(new URL('../db/migrations/', import.meta.url)));
  t.after(() => { db.close(); fs.rmSync(dataDir, { recursive: true, force: true }); });
  const bus = { publish() {} };
  const audit = new AuditRepository(db);
  const instances = new InstanceRepository(db);
  const bindings = new JavaBindingRepository(db);
  const instanceService = new InstanceService({ dataDir, instances, audit, bus, bindings });
  const instanceLocks = new InstanceLocks({ db, ownerPid: process.pid, bootId: 'test' });
  const coreReceipts = new CoreReceiptStore({ db, locks: instanceLocks, allowTestInsert: true });
  const operations = new OperationService({ db, audit, bus });
  const services = { instances, audit, bindings, instanceService, instanceLocks, coreReceipts, operations };
  const { id } = await instanceService.createWithPort({ name: 'Original', mcVersion: '1.20.4', core: 'paper' });
  const source = instances.get(id);
  const file = rel => path.join(source.rootDir, rel);
  const write = (rel, text) => { fs.mkdirSync(path.dirname(file(rel)), { recursive: true }); fs.writeFileSync(file(rel), text); };
  const launch = (extra = {}) => startClone(services, id, { name: 'Clone', attemptId: randomUUID(), ...extra }, { actor: 'test', requestId: randomUUID() });
  const finish = async op => { await operations.whenSettled(op.id); return operations.get(op.id); };
  const clean = () => {
    assert.deepEqual(fs.readdirSync(path.dirname(file(''))), [id]);
    assert.equal(instanceLocks.inspect(id), null);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM instance').get().n, 1);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM instance_clone WHERE pending=1').get().n, 0);
  };
  return { ...services, id, dataDir, db, source, file, write, launch, finish, clean };
}

test('one request, one isolated copy with fresh trust, settings, receipt, disabled mod/plugin inventory and no history', async t => {
  const { id, db, file, write, source, launch, finish, instances, coreReceipts } = await fixture(t);
  write('server/server.jar', 'verified');
  coreReceipts.recordFixture({ instanceId: id, source: 'paper', instanceCore: 'paper', gameVersion: source.mcVersion,
    artifactSourceUrl: 'https://fill-data.papermc.io/server.jar', artifactSize: 8, artifactSha256: hash('verified') });
  write('plugins/Test.jar.disabled', 'test');
  write('.mc-components/index.json', JSON.stringify({ schemaVersion: 1, components: { 'manual:Test': {
    id: 'manual:Test', kind: 'plugin', file: 'Test.jar', path: 'plugins/Test.jar.disabled', enabled: false,
    size: 4, sha256: hash('test'), artifact: { url: 'PRIVATE' }, history: [{ backupPath: 'PRIVATE' }],
  } } }));
  write('server.properties', 'online-mode=false\nrcon.password=PRIVATE\ncustom=PRIVATE\nmax-players=7\nlevel-seed=12\n');
  write('eula.txt', 'eula=true\n');
  for (const p of ['world/level.dat', 'ops.json', 'logs/latest.log', 'backups/foo', 'plugins/Test/config.yml']) write(p, 'PRIVATE');
  db.prepare('INSERT INTO instance_memory_settings VALUES (?,256,1024)').run(id);
  const attemptId = randomUUID();
  const op = launch({ attemptId });
  assert.equal(launch({ attemptId }).id, op.id);
  assert.throws(() => launch({ attemptId, copyWorld: true }), /参数/);
  assert.throws(() => launch(), /已有克隆/);
  const done = await finish(op);
  assert.equal(done.state, 'succeeded', JSON.stringify(done.error));
  const target = instances.get(done.result.instanceId);
  const read = rel => fs.readFileSync(path.join(target.rootDir, rel), 'utf8');
  assert.notEqual(source.port, target.port);
  assert.equal(read('eula.txt'), 'eula=false\n');
  assert.match(read('server.properties'), new RegExp('server-port=' + target.port));
  assert.match(read('server.properties'), /online-mode=true/);
  assert.match(read('server.properties'), /max-players=7/);
  assert.doesNotMatch(read('server.properties'), /PRIVATE|level-seed/);
  assert.doesNotMatch(read('.mc-components/index.json'), /PRIVATE/);
  assert.equal(read('plugins/Test.jar.disabled'), 'test');
  for (const p of ['world/level.dat', 'ops.json', 'logs/latest.log', 'backups/foo', 'plugins/Test/config.yml']) assert.equal(fs.existsSync(path.join(target.rootDir, p)), false);
  assert.equal(db.prepare('SELECT max_heap_mib FROM instance_memory_settings WHERE instance_id=?').get(target.id).max_heap_mib, 1024);
  assert.notEqual(coreReceipts.getActive(id).id, coreReceipts.getActive(target.id).id);
  assert.notEqual(fs.statSync(file('server/server.jar')).ino, fs.statSync(path.join(target.rootDir, 'server/server.jar')).ino);
  assert.deepEqual(new OperationService({ db }).get(op.id).result, done.result);
  assert.equal(launch({ attemptId }).id, op.id);
  write('server/server.jar', 'tampered');
  assert.equal((await finish(launch())).state, 'failed');
  assert.equal(read('server/server.jar'), 'verified');
});

test('explicit world, split dimensions and manual port, no session identity or arbitrary files', async t => {
  const { write, launch, finish, instances } = await fixture(t);
  const reservation = await reserveLoopbackPort();
  await reservation.release();
  const files = ['world/level.dat', 'world/region/r.0.-1.mca', 'world_nether/level.dat', 'world_nether/DIM-1/entities/r.0.1.mca'];
  for (const file of [...files, 'world/session.lock', 'world/uid.dat', 'world/data/token.dat']) write(file, file);
  const done = await finish(launch({ copyWorld: true, port: reservation.port }));
  assert.equal(done.state, 'succeeded', JSON.stringify(done.error));
  const copy = instances.get(done.result.instanceId);
  assert.equal(copy.port, reservation.port);
  for (const file of files) assert.equal(fs.readFileSync(path.join(copy.rootDir, file), 'utf8'), file);
  for (const file of ['world/session.lock', 'world/uid.dat', 'world/data/token.dat']) assert.equal(fs.existsSync(path.join(copy.rootDir, file)), false);
});

test('refuse unsafe world paths, missing worlds, active sources, invalid ports and locks; cancel releases reservation', async t => {
  const { source, file, write, launch, finish, clean, operations, instanceLocks, instances } = await fixture(t);
  assert.throws(() => launch({ port: source.port }), { code: 'INSTANCE_PORT_CONFLICT' });
  assert.throws(() => launch({ port: 65536 }), { code: 'BAD_REQUEST' });
  assert.throws(() => launch({ copyWorld: 'true' }), { code: 'BAD_REQUEST' });
  instances.setState(source.id, 'running', null, Date.now());
  assert.throws(() => launch(), /停服/);
  instances.setState(source.id, 'stopped', null, Date.now());
  await instanceLocks.withLock(source.id, { purpose: 'start' }, async () => {
    assert.equal((await finish(launch())).error.code, 'INSTANCE_BUSY');
  });
  const held = await reserveLoopbackPort();
  try { assert.equal((await finish(launch({ port: held.port }))).error.code, 'INSTANCE_PORT_BUSY'); }
  finally { await held.release(); }
  const op = launch({ port: held.port });
  operations.cancel(op.id);
  assert.equal((await finish(op)).state, 'cancelled');
  assert.equal(await isPortAvailable(held.port), true);
  assert.equal((await finish(launch({ copyWorld: true }))).state, 'failed');
  write('world/level.dat', 'ok');
  fs.symlinkSync(file('logs'), file('world/region'));
  assert.equal((await finish(launch({ copyWorld: true }))).state, 'failed');
  fs.unlinkSync(file('world/region'));
  fs.linkSync(file('world/level.dat'), file('logs/other'));
  assert.equal((await finish(launch({ copyWorld: true }))).state, 'failed');
  clean();
});

test('commit failure rolls back registration and restart removes only the recorded unpublished inode', async t => {
  const { db, id, dataDir, file, launch, finish, operations, clean } = await fixture(t);
  db.exec("CREATE TRIGGER fail_clone BEFORE UPDATE OF pending ON instance_clone WHEN EXISTS(SELECT 1 FROM instance WHERE id=NEW.target_id) BEGIN SELECT RAISE(ABORT,'fail'); END");
  assert.equal((await finish(launch())).state, 'failed');
  clean();
  db.exec('DROP TRIGGER fail_clone');
  for (const promoted of [false, true]) {
    const target = randomUUID();
    const dir = path.join(path.dirname(file('')), promoted ? target : '.clone-' + target);
    fs.mkdirSync(dir);
    const s = fs.statSync(dir, { bigint: true });
    const op = operations.create({ instanceId: id, kind: 'instance.clone', writeCompanion: opId =>
      db.prepare('INSERT INTO instance_clone VALUES (?,?,?,?,?,?,?,1)').run(opId, id, randomUUID(), 'digest', target, String(s.dev), String(s.ino)) });
    await recoverClones(db, dataDir);
    await recoverClones(db, dataDir);
    assert.equal(new OperationService({ db }).get(op.id).error.code, 'CLONE_INTERRUPTED');
    clean();
  }
});

test('preflights the sum of selected files before writing payloads, even if each file fits alone', async t => {
  const { write, launch, finish, clean } = await fixture(t);
  write('world/level.dat', 'world');
  for (const x of [1, 2]) write('world/region/r.' + x + '.0.mca', Buffer.alloc(1024 * 1024));
  const quota = t.mock.method(fs, 'statfsSync', dir => {
    assert.match(path.basename(dir), /^\.clone-/);
    assert.deepEqual(fs.readdirSync(dir), []);
    return { bavail: 256 * 1024 + 1536, bsize: 1024 };
  });
  assert.equal((await finish(launch({ copyWorld: true }))).error.code, 'STORAGE_INSUFFICIENT_SPACE');
  assert.equal(quota.mock.callCount(), 1);
  clean();
  assert.equal((await finish(launch())).state, 'succeeded');
});
