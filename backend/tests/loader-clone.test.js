import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import { registerHooks } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { openDatabase } from '../db/database.js';
import { InstanceRepository, AuditRepository, RuntimeRepository, JavaBindingRepository } from '../db/repositories.js';
import { InstanceService } from '../runtime/instance-service.js';
import { InstanceLocks } from '../runtime/instance-locks.js';
import { JavaService } from '../runtime/java-service.js';
import { nativeJavaArch } from '../runtime/java.js';
import { isPortAvailable, reserveLoopbackPort } from '../runtime/isolation.js';
import {
  MANAGED_LOADER_MANIFEST, content, digest, inventory, loaderLibraries, managedLoaderChoices, managedLoaderSpec, serverMappings,
} from './fixtures/loader-clone-pins.js';

// Run the actual clone, launch checks and SQLite transactions using small,
// non-executable inputs in place of the official binaries. No production
// injection option, test receipt or verifier bypass is involved.
const pins = new Set(['../runtime/managed-loader-spec.js', '../sources/loader-library-pins.mjs']
  .map(name => new URL(name, import.meta.url).href));
const hooks = registerHooks({
  resolve(name, context, next) {
    const resolved = next(name, context);
    if (!pins.has(resolved.url)) return resolved;
    return { ...resolved, url: new URL('./fixtures/loader-clone-pins.js', import.meta.url).href };
  },
});
const { CoreReceiptStore } = await import('../runtime/core-receipts.js');
const { OperationService } = await import('../runtime/operations.js');
const { startClone, managedLoaderCloneAvailable } = await import('../runtime/instance-clone.js');
const { buildStartupEligibility } = await import('../runtime/startup-eligibility.js');
const { verifyManagedLoaderLaunch } = await import('../runtime/managed-loader-launch.js');
await import('../runtime/loader-clone.js');
hooks.deregister();

const profiles = managedLoaderChoices().map(({ source, gameVersion }) => managedLoaderSpec(source, gameVersion));
const legacy = profiles.find(spec => spec.source === 'forge' && spec.bootstrap);
const mac = { skip: process.platform !== 'darwin' };
const invalid = { code: 'CLONE_SOURCE_INVALID' };
const write = (file, bytes) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, bytes);
};

async function fixture(t, spec = legacy) {
  const dataDir = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), '方屿 Clone '));
  const db = openDatabase(path.join(dataDir, 'db'), fileURLToPath(new URL('../db/migrations/', import.meta.url)));
  t.after(() => { db.close(); fs.rmSync(dataDir, { force: true, recursive: true }); });
  const instances = new InstanceRepository(db);
  const audit = new AuditRepository(db);
  const runtimes = new RuntimeRepository(db);
  const bindings = new JavaBindingRepository(db);
  const instanceLocks = new InstanceLocks({ db });
  const bus = { publish() {} };
  const instanceService = new InstanceService({ instances, audit, bindings, dataDir, bus });
  const javaService = new JavaService({ instances, audit, bindings, runtimes, dataDir, bus });
  const coreReceipts = new CoreReceiptStore({ db, locks: instanceLocks });
  const operations = new OperationService({ db, audit, bus });
  const services = { db, dataDir, instances, instanceService, instanceLocks, javaService, runtimes,
    audit, bindings, operations, coreReceipts };
  const { id } = await instanceService.createWithPort({ name: 'Source', core: spec.source, mcVersion: spec.gameVersion });
  const source = instances.get(id);
  const file = name => path.join(source.rootDir, name);
  const java = path.join(dataDir, 'test Java/bin/java');
  write(java, 'inert fixture only');
  fs.chmodSync(java, 0o700);
  const now = Date.now();
  runtimes.insert({ id: 'jdk', kind: 'managed', vendor: 'Fixture', version: spec.javaMajor + '.0.1',
    major: spec.javaMajor, arch: nativeJavaArch(), absPath: java, realPath: java, sha256: digest('runtime'),
    verifiedAtMs: now, createdAtMs: now, updatedAtMs: now });
  javaService.setBinding(id, { runtimeId: 'jdk', confirm: true });
  const rel = name => spec.shim ? name : 'server/loader/' + name;
  const files = inventory(spec);
  for (const item of files) write(file(rel(item.path)), content(spec, item.path));
  const seal = async () => {
    const bytes = JSON.stringify({ schemaVersion: 1, source: spec.source, gameVersion: spec.gameVersion,
      loaderVersion: spec.build, javaMajor: spec.javaMajor, argsFile: spec.argsFile, files }) + '\n';
    write(file(MANAGED_LOADER_MANIFEST), bytes);
    await instanceLocks.withLock(id, { purpose: 'core-write' }, ({ ownerToken }) =>
      coreReceipts.commitCoreInstall({ instanceId: id, lockToken: ownerToken, source: spec.source,
        instanceCore: spec.source, gameVersion: spec.gameVersion, loaderVersion: spec.build, artifactSize: Buffer.byteLength(bytes),
        artifactPathRelative: MANAGED_LOADER_MANIFEST, artifactSha256: digest(bytes), artifactSourceUrl: spec.installerUrl }));
  };
  await seal();
  const start = (input = {}, from = id) => startClone(services, from, { name: 'Clone', attemptId: randomUUID(), ...input },
    { actor: 'fixture', requestId: randomUUID() });
  const finish = async op => { await operations.whenSettled(op.id); return operations.get(op.id); };
  const clean = () => {
    assert.deepEqual(fs.readdirSync(path.dirname(source.rootDir)), [id]);
    assert.equal(instanceLocks.inspect(id), null);
    for (const table of ['instance', 'instance_core_receipt', 'instance_java_binding']) {
      assert.equal(db.prepare('SELECT count(*) AS n FROM ' + table).get().n, 1, table);
    }
    assert.equal(db.prepare('SELECT count(*) AS n FROM instance_clone WHERE pending=1').get().n, 0);
  };
  return { ...services, id, java, file, rel, files, seal, start, finish, clean, spec };
}

test('managed loader clone capability is a boolean and requires the runtime services', () => {
  assert.equal(managedLoaderCloneAvailable({}), false);
  assert.equal(profiles.length, 4);
});

for (const spec of profiles) {
  const title = spec.source + ' ' + spec.gameVersion;
  test(title + ' also clones a clean install before the first mod index is created', mac, async t => {
    const { start, finish, instances, coreReceipts, file } = await fixture(t, spec);
    assert.ok(!fs.existsSync(file('.mc-components')));
    for (const hasDirectory of [false, true]) {
      if (hasDirectory) fs.mkdirSync(file('.mc-components'), { mode: 0o700 });
      const done = await finish(start({ name: hasDirectory ? 'Empty index directory' : 'First clone' }));
      assert.equal(done.state, 'succeeded', JSON.stringify(done.error));
      const target = instances.get(done.result.instanceId);
      assert.ok(!fs.existsSync(path.join(target.rootDir, '.mc-components/index.json')));
      assert.equal(fs.existsSync(file('.mc-components')), hasDirectory);
      assert.equal(fs.existsSync(file('.mc-components/index.json')), false);
      const verified = await verifyManagedLoaderLaunch(target, coreReceipts.getActive(target.id));
      assert.equal(verified.javaMajor, spec.javaMajor);
    }
  });

  test(title + ' clones the sealed layout, rebinds Java, resets trust and keeps only managed settings and mods', mac, async t => {
    const ctx = await fixture(t, spec);
    const { id, db, instances, coreReceipts, bindings, file, rel, files, start, finish } = ctx;
    const source = instances.get(id);
    const attemptId = randomUUID();
    const prior = coreReceipts.getActive(id);
    assert.equal(managedLoaderCloneAvailable(ctx), true);
    assert.throws(() => start({ copyWorld: true }), { ...invalid, message: /新世界/ });
    assert.equal(db.prepare('SELECT count(*) AS n FROM instance_clone').get().n, 0);
    db.prepare('INSERT INTO instance_memory_settings VALUES (?,512,2048)').run(id);
    write(file('server.properties'), 'max-players=7\nlevel-seed=123\nrcon.password=SECRET\nonline-mode=false\n');
    write(file('eula.txt'), 'eula=true\n');
    write(file('.mc-core.json'), '{"token":"SECRET"}');
    const excluded = ['world/level.dat', 'mods/manual.jar', 'config/plugin.properties', 'user_jvm_args.txt',
      'logs/latest.log', 'run.sh', 'ops.json', 'whitelist.json', '.mc-import.json', 'backups/last.zip'];
    for (const name of excluded) write(file(name), 'SECRET');
    write(file('mods/One.jar'), 'mod');
    write(file('.mc-components/index.json'), JSON.stringify({ schemaVersion: 1, components: {
      'local:one': { id: 'local:one', kind: 'mod', file: 'One.jar', path: 'mods/One.jar',
        sha256: digest('mod'), size: 3, enabled: true, history: ['SECRET'] },
    } }));
    const op = start({ attemptId });
    assert.equal(start({ attemptId }).id, op.id);
    const done = await finish(op);
    assert.equal(done.state, 'succeeded', JSON.stringify(done.error));
    const target = instances.get(done.result.instanceId);
    const dest = name => path.join(target.rootDir, name);
    const read = name => fs.readFileSync(dest(name), 'utf8');
    assert.equal(target.state, 'stopped');
    assert.notEqual(target.port, source.port);
    assert.equal(target.loaderVersion, spec.build);
    assert.equal(target.coreVersion, spec.build);
    const receipt = coreReceipts.getActive(target.id);
    assert.notEqual(receipt.id, prior.id);
    assert.equal(receipt.instanceId, target.id);
    assert.equal(receipt.installOperationId, op.id);
    assert.equal(receipt.artifactSha256, prior.artifactSha256);
    assert.deepEqual(receipt.launchFlags, []);
    assert.equal(JSON.parse(read('.mc-core.json')).artifactSha256, receipt.artifactSha256);
    assert.deepEqual(coreReceipts.getActive(id), prior);
    const binding = bindings.activeForInstance(target.id);
    assert.equal(binding.id, target.javaBindingId);
    assert.notEqual(binding.id, source.javaBindingId);
    assert.equal(binding.runtimeId, 'jdk');
    assert.equal(JSON.parse(binding.launchPlanJson).cwd, target.rootDir);
    assert.equal(db.prepare('SELECT max_heap_mib FROM instance_memory_settings WHERE instance_id=?').get(target.id).max_heap_mib, 2048);
    assert.equal(read('eula.txt'), 'eula=false\n');
    const eligibility = await buildStartupEligibility({ ...ctx, instanceId: target.id });
    assert.deepEqual(eligibility.checks.filter(check => !check.ok).map(check => check.code), ['EULA_CONSENT_PRESENT']);
    assert.match(read('server.properties'), new RegExp('server-port=' + target.port));
    assert.match(read('server.properties'), /max-players=7/);
    assert.match(read('server.properties'), /online-mode=true/);
    assert.doesNotMatch(read('server.properties'), /level-seed/);
    assert.equal(read('mods/One.jar'), 'mod');
    for (const item of ['.mc-core.json', '.mc-components/index.json', 'server.properties']) assert.doesNotMatch(read(item), /SECRET/);
    for (const name of excluded) assert.equal(fs.existsSync(dest(name)), false, name);
    for (const name of [MANAGED_LOADER_MANIFEST, ...files.map(item => rel(item.path))]) {
      const st = fs.lstatSync(dest(name));
      assert.equal(st.nlink, 1);
      assert.equal(st.mode & 0o777, 0o400);
      assert.notEqual(st.ino, fs.statSync(file(name)).ino);
      assert.deepEqual(fs.readFileSync(dest(name)), fs.readFileSync(file(name)));
    }
    const proof = await verifyManagedLoaderLaunch(target, receipt);
    assert.ok(proof.argv.some(arg => arg.includes(target.rootDir)));
    assert.ok(!proof.argv.some(arg => arg.includes(source.rootDir)));
    write(file(rel(spec.argsFile)), 'changed');
    await verifyManagedLoaderLaunch(target, receipt);
    if (spec === legacy) {
      const again = await finish(start({ name: 'Next' }, target.id));
      assert.equal(again.state, 'succeeded', JSON.stringify(again.error));
    }
  });

  test(title + ' refuses altered launch files and independently pinned inputs even with a new manifest seal', mac, async t => {
    const { rel, files, file, seal, start, finish } = await fixture(t, spec);
    const names = [spec.argsFile, spec.serverJarPath, loaderLibraries(spec)[0].path];
    if (spec.shim) names.push(spec.shim.path);
    if (spec.bootstrap) names.push(serverMappings(spec).path);
    for (const name of names) {
      const item = files.find(item => item.path === name);
      const original = item.sha256;
      const forged = Buffer.alloc(item.size);
      write(file(rel(name)), forged);
      item.sha256 = digest(forged);
      await seal();
      assert.equal((await finish(start())).error?.code, invalid.code, name);
      write(file(rel(name)), content(spec, name));
      item.sha256 = original;
    }
  });
}

test('only stopped, installed, exact builds with a verified matching Java binding can enter the queue', mac, async t => {
  const { db, start, clean, java } = await fixture(t);
  for (const sql of [
    "UPDATE instance SET state='running'",
    "UPDATE instance SET core_version='latest'",
    "UPDATE instance SET loader_version='latest'",
    "UPDATE instance SET loader='neoforge'",
    "UPDATE instance SET mc_version='1.20.2'",
    "UPDATE instance_core_receipt SET artifact_source_url='https://example.invalid/private'",
    "UPDATE instance_core_receipt SET instance_core='neoforge'",
    "UPDATE instance_core_receipt SET artifact_path_relative='server/server.jar'",
    "UPDATE instance_core_receipt SET launch_flags_json='[\"@extra\"]'",
    "UPDATE instance_core_receipt SET launch_flags_json='{'",
    'DELETE FROM instance_core_receipt',
    'UPDATE instance SET java_binding_id=NULL',
    'UPDATE instance_java_binding SET retired_at_ms=1',
    "UPDATE instance_java_binding SET checksum='other'",
    'UPDATE runtime_java SET major=21',
    'UPDATE runtime_java SET verified_at_ms=0',
  ]) {
    db.exec('BEGIN');
    try {
      db.exec(sql);
      assert.throws(() => start(), invalid, sql);
    } finally { db.exec('ROLLBACK'); }
  }
  fs.unlinkSync(java);
  assert.throws(() => start(), { ...invalid, message: /Java 17/ });
  assert.equal(db.prepare('SELECT count(*) AS n FROM instance_clone').get().n, 0);
  clean();
});

test('missing, linked, extraneous or altered inputs fail without touching the original or disclosing paths', mac, async t => {
  const { file, rel, spec, start, finish, clean } = await fixture(t);
  const fail = async () => {
    const done = await finish(start());
    assert.equal(done.error?.code, invalid.code);
    assert.doesNotMatch(JSON.stringify(done.error), /PRIVATE|loader\/|\.jar/);
    clean();
  };
  const leaf = file(rel(spec.serverJarPath));
  const external = file('PRIVATE');
  fs.renameSync(leaf, external);
  await fail();
  fs.symlinkSync(external, leaf);
  await fail();
  fs.unlinkSync(leaf);
  fs.linkSync(external, leaf);
  await fail();
  fs.unlinkSync(leaf);
  write(leaf, Buffer.alloc(fs.statSync(external).size));
  await fail();
  assert.deepEqual(fs.readFileSync(external), content(spec, spec.serverJarPath));
  fs.renameSync(external, leaf);
  const dir = file(rel('libraries'));
  fs.renameSync(dir, external);
  fs.symlinkSync(external, dir);
  await fail();
  fs.unlinkSync(dir);
  fs.renameSync(external, dir);
  write(path.join(dir, 'PRIVATE.jar'), 'private');
  await fail();
  fs.unlinkSync(path.join(dir, 'PRIVATE.jar'));
  fs.appendFileSync(file(MANAGED_LOADER_MANIFEST), ' ');
  await fail();
});

test('cloning respects the operation lock, full inventory space estimate and cancellation during copy', mac, async t => {
  const { id, start, finish, clean, operations, instanceLocks } = await fixture(t);
  await instanceLocks.withLock(id, { purpose: 'core-write' }, async () => {
    assert.equal((await finish(start())).error.code, 'INSTANCE_BUSY');
  });
  const quota = t.mock.method(fs, 'statfsSync', stage => {
    assert.deepEqual(fs.readdirSync(stage), []);
    // Enough for an empty skeleton, but not the library directory tree.
    return { bavail: 256 * 1024 + 256, bsize: 1024 };
  });
  assert.equal((await finish(start())).error.code, 'STORAGE_INSUFFICIENT_SPACE');
  assert.equal(quota.mock.callCount(), 1);
  quota.mock.restore();
  clean();
  const reservation = await reserveLoopbackPort();
  await reservation.release();
  const progress = operations.progress.bind(operations);
  t.mock.method(operations, 'progress', (op, p) => {
    progress(op, p);
    if (p.phase === 'copy' && p.done > 0) operations.cancel(op.id);
  });
  assert.equal((await finish(start({ port: reservation.port }))).state, 'cancelled');
  assert.equal(await isPortAvailable(reservation.port), true);
  clean();
});

test('last-moment changes to source, Java or staged libraries roll back all registration and release the port', mac, async t => {
  const { spec, rel, file, java, start, finish, clean, operations, db } = await fixture(t, profiles.find(spec => spec.shim));
  const commit = operations.beginCommit.bind(operations);
  const reservation = await reserveLoopbackPort();
  await reservation.release();
  const replace = name => {
    const bytes = fs.readFileSync(name);
    fs.renameSync(name, name + '.old');
    fs.writeFileSync(name, bytes, { mode: 0o700 });
    fs.unlinkSync(name + '.old');
  };
  for (const change of [
    () => replace(file(rel(spec.argsFile))),
    () => replace(java),
    stage => replace(path.join(stage, spec.shim.path)),
    stage => replace(path.join(stage, rel(spec.serverJarPath))),
    stage => write(path.join(stage, 'eula.txt'), 'eula=true\n'),
    stage => write(path.join(stage, 'mods', 'extra.jar'), 'not in the inventory'),
  ]) {
    const hook = t.mock.method(operations, 'beginCommit', op => {
      const id = db.prepare('SELECT target_id FROM instance_clone WHERE operation_id=?').get(op.id).target_id;
      change(path.join(path.dirname(file('')), '.clone-' + id));
      return commit(op);
    });
    const result = await finish(start({ port: reservation.port }));
    assert.equal(hook.mock.callCount(), 1);
    hook.mock.restore();
    assert.equal(result.error?.code, invalid.code, JSON.stringify(result.error));
    assert.equal(await isPortAvailable(reservation.port), true);
    clean();
  }
  db.exec("CREATE TRIGGER fail_binding BEFORE INSERT ON instance_java_binding BEGIN SELECT RAISE(ABORT,'fail'); END");
  assert.equal((await finish(start())).error.code, 'CLONE_FAILED');
  clean();
});
