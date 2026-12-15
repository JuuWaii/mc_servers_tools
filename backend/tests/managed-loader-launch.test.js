import assert from 'node:assert/strict';
import child from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { openDatabase } from '../db/database.js';
import { AuditRepository, InstanceRepository, JavaBindingRepository, RuntimeRepository } from '../db/repositories.js';
import { EventBus } from '../server/events.js';
import { CoreReceiptStore } from '../runtime/core-receipts.js';
import { armConsent, recordConsent, CONSENT_PHRASE } from '../runtime/eula-consent.js';
import { collectGenerationTreeBaseline } from '../runtime/generation-tree-baseline.js';
import { InstanceService } from '../runtime/instance-service.js';
import { InstanceLocks } from '../runtime/instance-locks.js';
import { nativeJavaArch } from '../runtime/java.js';
import { JavaProvisioner } from '../runtime/java-provisioner.js';
import { requiredJavaMajor } from '../runtime/java-service.js';
import { ProcessManager } from '../runtime/process-manager.js';
import { buildStartupEligibility } from '../runtime/startup-eligibility.js';
import { saveFormatFor } from '../runtime/save-confirmation.js';
import { MANAGED_LOADER_MANIFEST, managedLoaderSpec, validCoreReceiptPath } from '../runtime/managed-loader-spec.js';
import { assertManagedLoaderJava, recheckManagedLoaderLaunch, verifyManagedLoaderLaunch } from '../runtime/managed-loader-launch.js';

const SHA = value => createHash('sha256').update(value).digest('hex');
const code = (error, reason) => error?.details?.code === 'CORE_LOADER_UNVERIFIED' && error.details.reason === reason;

function fixture(t) {
  const base = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'mc001-loader-launch-'));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  return base;
}

test('managed loader receipts use an exact version and a dedicated manifest path', () => {
  const forge = managedLoaderSpec('forge', '26.3');
  assert.equal(forge.build, '66.1.8');
  assert.equal(forge.javaMajor, 25);
  assert.equal(requiredJavaMajor('26.3'), forge.javaMajor);
  assert.equal(managedLoaderSpec('forge', '26.3', '66.1.7'), null);
  assert.equal(managedLoaderSpec('neoforge', '1.21.4'), null);
  assert.equal(managedLoaderSpec('toString', undefined, 'test'), null);
  assert.equal(validCoreReceiptPath('neoforge', MANAGED_LOADER_MANIFEST), true);
  assert.equal(validCoreReceiptPath('forge', 'server/server.jar'), false);
  assert.equal(validCoreReceiptPath('paper', MANAGED_LOADER_MANIFEST), false);
});

test('receipt-bound launch manifest rejects path escape, duplicates, and incomplete upstream proof', async t => {
  const root = fixture(t);
  const spec = managedLoaderSpec('forge', '26.3');
  const instance = { rootDir: root, loader: 'forge', loaderVersion: spec.build };
  const manifestPath = path.join(root, MANAGED_LOADER_MANIFEST);
  fs.mkdirSync(path.dirname(manifestPath), { recursive: true });
  const doc = {
    schemaVersion: 1, source: spec.source, gameVersion: spec.gameVersion, loaderVersion: spec.build,
    javaMajor: spec.javaMajor, argsFile: spec.argsFile, files: [],
  };
  async function verify(files, reason) {
    const bytes = Buffer.from(JSON.stringify({ ...doc, files }));
    fs.writeFileSync(manifestPath, bytes);
    const receipt = { provider: 'forge', gameVersion: '26.3', artifactPathRelative: MANAGED_LOADER_MANIFEST,
      artifactSize: bytes.length, artifactSha256: SHA(bytes) };
    await assert.rejects(verifyManagedLoaderLaunch(instance, receipt), error => code(error, reason));
  }
  const input = { path: spec.argsFile, size: 123, sha256: spec.argsSha256 };
  await verify([{ ...input, path: 'libraries/net/../escaped.jar' }], 'MANIFEST_FILES');
  await verify([input, input], 'MANIFEST_FILES');
  await verify([input], 'UPSTREAM_LAUNCHER_MISMATCH');
});

test('a verified loader tree changes when a hashed dependency is replaced', async t => {
  const root = fixture(t);
  const library = path.join(root, 'library.jar');
  fs.writeFileSync(library, 'verified file');
  const baseline = await collectGenerationTreeBaseline({ root });
  const proof = { trees: [{ root, rootIdentity: fs.lstatSync(root), entries: baseline.entries }] };
  assert.doesNotThrow(() => recheckManagedLoaderLaunch(proof));
  fs.writeFileSync(library, 'different file');
  assert.throws(() => recheckManagedLoaderLaunch(proof), error => code(error, 'INVENTORY_CHANGED'));
});

test('managed loader Java requires an active verified canonical executable and exact major', t => {
  const root = fixture(t);
  const java = path.join(root, 'java');
  fs.writeFileSync(java, 'fixture', { mode: 0o700 });
  const binding = { runtimeId: 'java-id', resolvedAbsPath: java, resolvedVersion: '25.0.5',
    resolvedVendor: 'Fixture', resolvedArch: 'arm64' };
  const facts = { major: 25, state: 'active', real_path: java, version_text: binding.resolvedVersion,
    vendor: binding.resolvedVendor, arch: binding.resolvedArch, verified_at_ms: 1 };
  const db = { prepare: () => ({ get: () => facts }) };
  assert.doesNotThrow(() => assertManagedLoaderJava(db, binding, 25));
  assert.throws(() => assertManagedLoaderJava(db, binding, 21), error => error.details?.code === 'JAVA_VERSION_MAJOR_MISMATCH');
  fs.renameSync(java, java + '.actual');
  fs.symlinkSync(java + '.actual', java);
  assert.throws(() => assertManagedLoaderJava(db, binding, 25), error => error.details?.code === 'JAVA_VERSION_MAJOR_MISMATCH');
});

const profiles = [
  ['forge', '1.20.1', '47.4.28', 17, '20230612.114412'],
  ['neoforge', '1.21.1', '21.1.268', 21, '20240808.144430'],
];

// Only the public data/unix_args.txt bytes are original. No JARs, class files,
// installer, JVM or external source are used by these tests.
function stage(root, spec, mapping) {
  const payload = path.join(root, 'server', 'loader');
  const put = (relative, bytes) => {
    const file = path.join(payload, relative);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, bytes);
    return { path: relative, size: bytes.length, sha256: SHA(bytes) };
  };
  const bytes = fs.readFileSync(new URL('./fixtures/' + spec.source + '-' + spec.gameVersion + '-unix-args.txt', import.meta.url));
  assert.equal(SHA(bytes), spec.argsSha256);
  const lines = bytes.toString().split('\n');
  const modules = lines[0].slice(3).split(':');
  const entries = lines.find(line => line.startsWith('-DlegacyClassPath=')).split('=')[1].split(':');
  const forge = spec.source === 'forge';
  const build = forge ? spec.gameVersion + '-' + spec.build : spec.build;
  const base = path.dirname(spec.argsFile) + '/' + spec.source + '-' + build;
  const mc = spec.gameVersion + '-' + mapping;
  const extra = 'libraries/net/minecraft/server/' + mc + '/server-' + mc + '-extra.jar';
  const paths = new Set([...modules, ...entries, base + '-universal.jar', base + '-server.jar', extra, spec.serverJarPath]);
  if (forge) {
    for (const id of ['mclanguage', 'lowcodelanguage', 'javafmllanguage', 'fmlcore']) {
      paths.add('libraries/net/minecraftforge/' + id + '/' + build + '/' + id + '-' + build + '.jar');
    }
  }
  const files = [put(spec.argsFile, bytes), ...[...paths].map(name => put(name, Buffer.from('fixture:' + name)))];
  files.sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
  const manifest = { schemaVersion: 1, source: spec.source, gameVersion: spec.gameVersion,
    loaderVersion: spec.build, javaMajor: spec.javaMajor, argsFile: spec.argsFile, files };
  const receipt = { instanceId: 'fixture', provider: spec.source, gameVersion: spec.gameVersion,
    artifactPathRelative: MANAGED_LOADER_MANIFEST, artifactSourceUrl: spec.installerUrl };
  function seal(changes = {}) {
    const file = put('launch.json', Buffer.from(JSON.stringify({ ...manifest, ...changes })));
    return { ...receipt, artifactSha256: file.sha256, artifactSize: file.size };
  }
  return { payload, lines, modules, entries, files, seal, put, server: base + '-server.jar' };
}

for (const [core, mcVersion, build, major, mapping] of profiles) {
  const spec = managedLoaderSpec(core, mcVersion);
  const info = { id: 'fixture', core, mcVersion, loader: core, loaderVersion: build };
  const title = core + ' ' + mcVersion;

  test(title + ' pins the release and maps only inventory-backed paths into individual JVM arguments', async t => {
    assert.equal(spec.build, build);
    assert.equal(spec.javaMajor, major);
    assert.equal(requiredJavaMajor(mcVersion), major);
    assert.equal(spec.bootstrap, 'modlauncher');
    assert.equal(spec.shim, null);
    assert.equal(spec.serverJarPath, 'libraries/net/minecraft/server/' + mcVersion + '/server-' + mcVersion + '.jar');
    assert.equal(managedLoaderSpec(core, mcVersion, 'latest'), spec);
    assert.equal(managedLoaderSpec(core, mcVersion, build), spec);
    assert.equal(managedLoaderSpec(core, mcVersion, null), null);
    assert.equal(managedLoaderSpec(core, mcVersion, build + '1'), null);
    assert.equal(managedLoaderSpec(core, '26.3', build), null);
    assert.equal(managedLoaderSpec(core === 'forge' ? 'neoforge' : 'forge', mcVersion), null);
    assert.ok(Object.isFrozen(spec) && Object.isFrozen(spec.vanilla));
    const rootDir = path.join(fixture(t), 'Application Support', '测试 1');
    const { payload, modules, entries, lines, seal } = stage(rootDir, spec, mapping);
    for (const file of ['user_jvm_args.txt', 'run.sh', 'unix_args.txt']) {
      fs.writeFileSync(path.join(rootDir, file), '-javaagent:/untrusted.jar');
    }
    const instance = { ...info, rootDir };
    const receipt = seal();
    const proof = await verifyManagedLoaderLaunch(instance, receipt);
    assert.equal(proof.javaMajor, major);
    assert.equal(proof.shim, null);
    assert.equal(saveFormatFor(instance, { loader: proof, receipt }), 'classic-loader');
    assert.equal(saveFormatFor(instance, { loader: proof, receipt: { ...receipt, instanceId: 'other' } }), null);
    const { argv } = proof;
    const mapped = paths => paths.map(p => path.join(payload, p)).join(':');
    assert.equal(argv[argv.indexOf('-p') + 1], mapped(modules));
    assert.equal(argv[argv.indexOf('-classpath') + 1], path.join(payload, modules[0]));
    assert.ok(argv.includes('-DlegacyClassPath=' + mapped(entries)));
    assert.ok(argv.includes('-DlibraryDirectory=' + path.join(payload, 'libraries')));
    assert.equal(argv.some(arg => /^@|^-javaagent:|\.sh$|\.txt$/.test(arg)), false);
    const main = 'cpw.mods.bootstraplauncher.BootstrapLauncher';
    assert.deepEqual(argv.slice(argv.indexOf(main)), [...lines.slice(lines.indexOf(main)).join(' ').split(' '), 'nogui']);
    assert.equal(argv.includes('-Dfml.pluginLayerLibraries='), core === 'neoforge');
    assert.equal(argv.includes('-Dfml.gameLayerLibraries='), core === 'neoforge');
    const library = path.join(payload, modules[0]);
    const original = fs.readFileSync(library);
    fs.renameSync(library, library + '.old');
    fs.writeFileSync(library, original);
    fs.unlinkSync(library + '.old');
    assert.throws(() => recheckManagedLoaderLaunch(proof), e => code(e, 'INVENTORY_CHANGED'));
    fs.writeFileSync(library, Buffer.alloc(original.length));
    await assert.rejects(verifyManagedLoaderLaunch(instance, receipt), e => code(e, 'INVENTORY_CHANGED'));
    fs.unlinkSync(library);
    fs.symlinkSync(path.join(payload, entries[0]), library);
    await assert.rejects(verifyManagedLoaderLaunch(instance, receipt), e => code(e, 'LOADER_FILES_UNAVAILABLE'));
  });

  test(title + ' rejects floating or cross-source proofs, forged arguments and omitted runtime inputs', async t => {
    const rootDir = fixture(t);
    const { files, payload, modules, entries, lines, seal, put, server } = stage(rootDir, spec, mapping);
    const verify = receipt => verifyManagedLoaderLaunch({ ...info, rootDir }, receipt);
    const receipt = seal();
    await assert.rejects(verify({ ...receipt, instanceId: 'other' }), e => code(e, 'INSTANCE_LOADER_CHANGED'));
    await assert.rejects(verify({ ...receipt, artifactSourceUrl: spec.installerUrl + '?other' }), e => code(e, 'INSTANCE_LOADER_CHANGED'));
    await assert.rejects(verify({ ...receipt, artifactSha256: '0'.repeat(64) }), e => code(e, 'INPUT_CHANGED'));
    await assert.rejects(verifyManagedLoaderLaunch({ ...info, rootDir, loaderVersion: 'latest' }, receipt),
      e => code(e, 'INSTANCE_LOADER_CHANGED'));
    await assert.rejects(verify(seal({ loaderVersion: 'latest' })), e => code(e, 'MANIFEST_VERSION'));
    await assert.rejects(verify(seal({ javaMajor: 25 })), e => code(e, 'MANIFEST_VERSION'));
    await assert.rejects(verify(seal({ argv: ['@user_jvm_args.txt'] })), e => code(e, 'MANIFEST_SCHEMA'));
    const mutated = put(spec.argsFile, Buffer.from(lines.join('\n') + '\n@user_jvm_args.txt'));
    await assert.rejects(verify(seal({ files: files.map(f => f.path === spec.argsFile ? mutated : f) })),
      e => code(e, 'UPSTREAM_LAUNCHER_MISMATCH'));
    put(spec.argsFile, Buffer.from(lines.join('\n')));
    for (const rel of [modules[0], entries.at(-1), server]) {
      const input = fs.readFileSync(path.join(payload, rel));
      fs.unlinkSync(path.join(payload, rel));
      await assert.rejects(verify(seal({ files: files.filter(f => f.path !== rel) })), e => code(e, 'CLASSPATH_UNVERIFIED'));
      put(rel, input);
    }
    const bad = path.join(rootDir, 'bad:path');
    const other = stage(bad, spec, mapping);
    await assert.rejects(verifyManagedLoaderLaunch({ ...info, rootDir: bad }, other.seal()), e => code(e, 'CLASSPATH_UNVERIFIED'));
  });

  test(title + ' receipt, readiness and process launch agree on Java, cwd, provenance and trusted arguments', async t => {
    // Capture the real ProcessManager spawn boundary without ever starting a JVM.
    const capture = t.mock.method(child, 'spawn', () => { throw new Error('test-stop-before-exec'); });
    syncBuiltinESMExports();
    t.after(() => { capture.mock.restore(); syncBuiltinESMExports(); });
    const dataDir = path.join(fixture(t), 'BlockIsle 合成数据');
    const db = openDatabase(path.join(dataDir, 'data/mc.sqlite'), fileURLToPath(new URL('../db/migrations/', import.meta.url)));
    t.after(() => db.close());
    const instances = new InstanceRepository(db);
    const bindings = new JavaBindingRepository(db);
    const locks = new InstanceLocks({ db });
    const coreReceipts = new CoreReceiptStore({ db, locks });
    const context = { db, instances, bindings, locks, coreReceipts, dataDir, audit: new AuditRepository(db), bus: new EventBus() };
    const { id } = await new InstanceService(context).createWithPort({ core, mcVersion, name: 'fixture', loaderVersion: 'latest' });
    const plan = new JavaProvisioner({ javaService: context, javaInstaller: { root: dataDir } }).plan(id);
    assert.equal(plan.requiredMajor, major);
    assert.equal(plan.loaderVersion, build);
    const { rootDir } = instances.get(id);
    const staged = stage(rootDir, spec, mapping);
    const receipt = staged.seal();
    const install = (overrides = {}) => locks.withLock(id, { purpose: 'core-write' }, ({ ownerToken }) =>
      coreReceipts.commitCoreInstall({ ...receipt, instanceId: id, source: core, instanceCore: core,
        loaderVersion: build, lockToken: ownerToken, ...overrides }));
    for (const overrides of [{ loaderVersion: 'latest' }, { artifactSourceUrl: spec.installerUrl + '?untrusted' }]) {
      await assert.rejects(install(overrides), e => e.details?.code === 'CORE_RECEIPT_PROVENANCE_UNTRUSTED');
    }
    const { receiptId } = await install();
    assert.equal(instances.get(id).loaderVersion, build);
    const arch = nativeJavaArch();
    const java = path.join(dataDir, 'Fixture JDK/bin/java');
    fs.mkdirSync(path.dirname(java), { recursive: true });
    fs.writeFileSync(java, 'synthetic file only', { mode: 0o700 });
    const now = Date.now(), version = major + '.0.1';
    new RuntimeRepository(db).insert({ id: 'runtime', kind: 'managed', vendor: 'Fixture', version, major, arch,
      absPath: java, realPath: java, verifiedAtMs: now, createdAtMs: now, updatedAtMs: now });
    bindings.insert({ id: 'binding', instanceId: id, runtimeId: 'runtime', resolvedAbsPath: java,
      resolvedVersion: version, resolvedVendor: 'Fixture', resolvedArch: arch, resolvedAtMs: now, activatedAtMs: now });
    instances.updateJavaBinding(id, 'binding', now);
    const memory = { reserve: () => ({ initialMiB: 512, maxMiB: 1024 }), release() {} };
    const manager = new ProcessManager({ ...context, memory });
    const input = { coreReceiptId: receiptId, trustJar: true };
    const eligibility = () => buildStartupEligibility({ ...context, instanceId: id });
    await assert.rejects(manager.start(id, { ...input, trustJar: false }), { code: 'JAR_TRUST_REQUIRED' });
    await assert.rejects(manager.start(id, input), { code: 'EULA_REQUIRED' });
    const eulaPath = path.join(rootDir, 'eula.txt');
    fs.writeFileSync(eulaPath, 'eula=true\n');
    const { nonce } = armConsent(db, id, { by: 'fixture' });
    recordConsent(db, id, { nonce, eulaPath, by: 'fixture', confirmation: CONSENT_PHRASE });
    db.prepare("UPDATE runtime_java SET major=25 WHERE id='runtime'").run();
    assert.equal((await eligibility()).checks.find(c => c.code === 'JAVA_LOADER_COMPATIBLE').ok, false);
    await assert.rejects(manager.start(id, input), e => e.details?.code === 'JAVA_VERSION_MAJOR_MISMATCH');
    db.prepare("UPDATE runtime_java SET major=? WHERE id='runtime'").run(major);
    db.prepare("UPDATE instance SET loader_version='latest' WHERE id=?").run(id);
    assert.equal((await eligibility()).receipt, null);
    db.prepare('UPDATE instance SET loader_version=? WHERE id=?').run(build, id);
    assert.equal((await eligibility()).eligibility, 'ready');
    assert.equal(capture.mock.callCount(), 0);
    await assert.rejects(manager.start(id, { ...input, argv: ['@untrusted'], jarRelative: 'other.jar' }),
      e => e.code === 'JAVA_PROBE_FAILED' && e.message.includes('test-stop-before-exec'));
    assert.equal(capture.mock.callCount(), 1);
    const [program, argv, options] = capture.mock.calls[0].arguments;
    assert.equal(program, java);
    assert.equal(options.cwd, rootDir);
    assert.equal(options.shell, undefined);
    assert.equal(argv.some(arg => arg.startsWith('@') || arg.includes('other.jar')), false);
    assert.equal(argv.at(-1), 'nogui');
    assert.ok(argv.includes('-DlibraryDirectory=' + path.join(staged.payload, 'libraries')));
    for (const key of ['CLASSPATH', 'JAVA_TOOL_OPTIONS', '_JAVA_OPTIONS', 'JDK_JAVA_OPTIONS']) assert.equal(options.env[key], undefined);
    assert.equal(manager.children.size, 0);
    assert.equal(db.prepare('SELECT 1 FROM instance_lock WHERE instance_id=?').get(id), undefined);
  });
}
