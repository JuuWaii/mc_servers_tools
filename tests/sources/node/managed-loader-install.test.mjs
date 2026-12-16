import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { chmod, lstat, mkdir, mkdtemp, readFile, readdir, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { Readable } from 'node:stream';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';

import { MANAGED_LOADER_MANIFEST, managedLoaderSpec } from '../../../backend/runtime/managed-loader-spec.js';
import { zip } from '../../../backend/tests/fixtures/component-audit.js';
import { loaderLibraries, serverMappings } from '../../../backend/sources/loader-library-pins.mjs';
import { prepareLoaderLibraries } from '../../../backend/sources/loader-libraries.mjs';
import { InstallerDiagnostics } from '../../../backend/sources/installer-diagnostics.mjs';
import { executeManagedInstaller, installManagedLoader, publicInstallerError, preferredLoaderBuild, registeredLoaderJava } from '../../../backend/sources/managed-loader.mjs';
import { artifactPath, removeCached } from '../../../backend/sources/cache.mjs';
import { downloadCoreArtifact } from '../../../backend/sources/core-library.mjs';
import { fixture as transferFixture, data, MiB, resolver, waitFor } from '../transfer-fixture.mjs';
import { handle } from '../../../backend/sources/routes.mjs';

const sha = (bytes) => createHash('sha256').update(bytes).digest('hex');
const instanceId = '001-test-instance';
const argfile = 'test argfile, never executed\n';
const shim = 'test shim, never executed\n';
const installerBytes = 'test installer, never executed\n';

const serverBytes = Buffer.from('synthetic vanilla server, never executed');
const sha1 = bytes => createHash('sha1').update(bytes).digest('hex');

async function fixture(t, source, server = serverBytes) {
  const dataDir = await mkdtemp(join(await realpath(tmpdir()), 'mc001-managed-loader-source-'));
  t.after(async () => {
    await removeCached(join(dataDir, 'cache', 'artifacts'), sha(server));
    await rm(dataDir, { recursive: true, force: true });
  });
  const root = join(dataDir, 'instance');
  const java = join(dataDir, 'jdk', 'bin', 'java');
  await mkdir(root);
  await mkdir(dirname(java), { recursive: true });
  await writeFile(java, 'This is a Java path fixture.');
  await chmod(java, 0o700);
  const cachePath = join(dataDir, 'cached-installer');
  await writeFile(cachePath, installerBytes);
  const official = managedLoaderSpec(source, '26.3');
  const spec = {
    ...official,
    vanilla: { size: server.length, sha1: sha1(server), sha256: sha(server) },
    installerSize: Buffer.byteLength(installerBytes),
    installerSha256: sha(installerBytes),
    argsSha256: sha(argfile),
    shim: official.shim ? { ...official.shim, sha256: sha(shim) } : null,
  };
  const artifact = { source, url: spec.installerUrl, hashes: { sha1: spec.installerSha1 }, fileName: 'installer.jar' };
  const instance = { core: { type: source }, mcVersion: spec.gameVersion, state: 'stopped', isolation: { rootDir: root } };
  const runtime = { id: 'runtime-one', major: 25, realPath: java, version: '25.0.5', vendor: 'test vendor', arch: 'arm64', state: 'active', verifiedAtMs: 1 };
  const binding = { id: 'bound-one', runtimeId: runtime.id, resolvedAbsPath: java, resolvedVersion: runtime.version, resolvedVendor: runtime.vendor, resolvedArch: runtime.arch };
  const calls = [];
  const receipts = [];
  const services = {
    instanceService: { getOrThrow: () => instance },
    runtimes: { get: () => runtime },
    bindings: { activeForInstance: () => binding },
    coreReceipts: {
      getActive: () => receipts.at(-1),
      commitCoreInstall: (receipt) => { calls.push('receipt'); receipts.push(receipt); },
    },
    instanceLocks: { withLock: async (id, opts, run) => {
      assert.equal(id, instanceId);
      assert.equal(opts.purpose, 'core-write');
      calls.push('lock');
      return run({ ownerToken: 'test-lock' });
    } },
  };
  const cacheRoot = join(dataDir, 'cache', 'artifacts');
  const blob = artifactPath(cacheRoot, sha(server));
  const options = {
    prepareLibraries: async () => [],
    services, dataDir, instanceId, root, spec, artifact, operationId: 'operation-one',
    reviewedJava: registeredLoaderJava(services, instanceId, spec.javaMajor),
    beginCommit: () => calls.push('commit'),
    downloadImpl: async ({ artifact: download, onProgress }) => {
      if (download.source === 'mojang') {
        calls.push('server');
        assert.deepEqual(download.hashes, { sha1: sha1(server), sha256: sha(server) });
        assert.equal(download.size, server.length);
        assert.equal(download.url, 'https://piston-data.mojang.com/v1/objects/' + sha1(server) + '/server.jar');
        await mkdir(dirname(blob), { recursive: true });
        await writeFile(blob, server, { mode: 0o444, flag: 'wx' });
        onProgress(server.length, server.length, 3);
        return { cachePath: blob, size: server.length, hashes: download.hashes, sha256: sha(server), finalUrl: download.url, verified: true };
      }
      onProgress(spec.installerSize, spec.installerSize, 2);
      assert.deepEqual(download.hashes, { sha1: spec.installerSha1, sha256: spec.installerSha256 });
      assert.equal(download.size, spec.installerSize);
      calls.push('download');
      return { cachePath, size: spec.installerSize, sha256: spec.installerSha256, finalUrl: spec.installerUrl, verified: true };
    },
    probeImpl: (path) => { calls.push('probe'); return { realPath: path, major: 25, arch: 'arm64', version: runtime.version, vendor: runtime.vendor }; },
    runInstaller: async ({ work, java: launcher, installer }) => {
      calls.push('execute');
      assert.equal(launcher, java);
      assert.equal(await readFile(installer, 'utf8'), installerBytes);
      const input = join(work, spec.serverJarPath);
      assert.deepEqual(await readFile(input), server);
      assert.notEqual((await lstat(input)).ino, (await lstat(blob)).ino);
      assert.equal((await lstat(input)).mode & 0o222, 0);
      const args = join(work, spec.argsFile);
      await mkdir(dirname(args), { recursive: true });
      await writeFile(args, argfile);
      await mkdir(join(work, 'libraries', 'example'));
      await writeFile(join(work, 'libraries', 'example', 'sample.jar'), 'example runtime closure file');
      if (spec.shim) await writeFile(join(work, spec.shim.path), shim);
      await writeFile(join(work, 'run.sh'), 'arbitrary installer output');
      await writeFile(join(work, 'eula.txt'), 'eula=true');
    },
  };
  const target = join(root, dirname(MANAGED_LOADER_MANIFEST));
  const stageEmpty = async () => assert.deepEqual(await readdir(join(dataDir, 'loader-staging')), []);
  const destEmpty = async () => {
    await assert.rejects(readFile(join(root, MANAGED_LOADER_MANIFEST)), { code: 'ENOENT' });
    await assert.rejects(readFile(join(root, '.mc-core.json')), { code: 'ENOENT' });
    await stageEmpty();
  };
  return { root, target, options, calls, blob, cacheRoot, receipts, stageEmpty, destEmpty, binding, instance };
}

for (const source of ['forge', 'neoforge']) {
  test(`${source} publishes only the validated closure and binds an independent manifest receipt`, async (t) => {
    const { options, root, target, calls, receipts, stageEmpty } = await fixture(t, source);
    const { spec } = options;
    const updates = [];
    assert.deepEqual(await installManagedLoader({ ...options, progress: p => updates.push(p) }), { status: 'installed' });
    assert.deepEqual(updates.map(p => p.phase), ['download', 'download', 'verifying-installer', 'downloading', 'downloading', 'checking-libraries', 'installing', 'checking-libraries', 'publishing', 'installed']);
    assert.equal(updates[1].bytes, spec.installerSize);
    assert.equal(updates[1].attempt, 2);
    assert.equal(updates[3].total, serverBytes.length);
    assert.equal(updates[4].bytes, serverBytes.length);
    assert.equal(updates[4].attempt, 3);
    for (const update of updates.slice(2, -1).filter(p => p.phase !== 'downloading')) {
      assert.deepEqual([update.done, update.total, update.bytes, update.attempt], [0, 0, 0, 0]);
    }
    assert.deepEqual(calls, ['download', 'server', 'probe', 'execute', 'lock', 'commit', 'receipt']);
    const manifestBytes = await readFile(join(root, MANAGED_LOADER_MANIFEST));
    const manifest = JSON.parse(manifestBytes);
    assert.deepEqual(Object.keys(manifest), ['schemaVersion', 'source', 'gameVersion', 'loaderVersion', 'javaMajor', 'argsFile', 'files']);
    const expected = [spec.argsFile, spec.serverJarPath, 'libraries/example/sample.jar', ...(spec.shim ? [spec.shim.path] : [])].sort();
    assert.deepEqual(manifest.files.map(file => file.path), expected);
    for (const file of manifest.files) {
      const data = await readFile(join(spec.shim ? root : target, file.path));
      assert.equal(file.sha256, sha(data));
      assert.equal(file.size, data.length);
    }
    assert.equal(receipts[0].artifactSha256, sha(manifestBytes));
    assert.equal(receipts[0].artifactSize, manifestBytes.byteLength);
    assert.equal(receipts[0].artifactSha1, null);
    assert.equal(receipts[0].artifactSourceUrl, spec.installerUrl);
    assert.equal(receipts[0].artifactPathRelative, MANAGED_LOADER_MANIFEST);
    assert.equal(receipts[0].loaderVersion, spec.build);
    assert.equal(receipts[0].lockToken, 'test-lock');
    const metadata = JSON.parse(await readFile(join(root, '.mc-core.json'), 'utf8'));
    assert.equal(metadata.artifact.sha256, spec.installerSha256);
    assert.equal(metadata.artifactSha256, receipts[0].artifactSha256);
    await assert.rejects(readFile(join(target, 'run.sh')), { code: 'ENOENT' });
    await assert.rejects(readFile(join(root, 'run.sh')), { code: 'ENOENT' });
    if (spec.shim) assert.deepEqual(await readdir(target), ['launch.json']);
    await assert.rejects(readFile(join(root, 'eula.txt')), { code: 'ENOENT' });
    await stageEmpty();
    await assert.rejects(installManagedLoader(options), { code: 'INSTALLER_TARGET_OCCUPIED' });
  });
}

test('both reviewed installers share Mojang bytes but require distinct profile paths', () => {
  for (const [provider, name] of [['forge', 'server-26.3-bundled.jar'], ['neoforge', 'server-26.3.jar']]) {
    const spec = managedLoaderSpec(provider, '26.3');
    assert.deepEqual(spec.vanilla, {
      size: 62294556, sha1: '33680f5f2ac32864d6d7cf5e56a705fdb3e05f4c',
      sha256: 'd052f14d7a173734fba553711e5b570162e2f2a313267ee31a21b975a679be64',
    });
    assert.equal(spec.serverJarPath, 'libraries/net/minecraft/server/26.3/' + name);
    assert.ok(Object.isFrozen(spec.vanilla));
  }
});

test('managed installation uses real range requests, resumes a cut and reuses the cached server after installer failure', async t => {
  const network = await transferFixture(t, { size: data.length, delay: 2, policy: n => n === 0 ? { cut: MiB } : {} });
  await network.center.configure({ parallelism: 4 });
  const { options, blob, destEmpty, receipts } = await fixture(t, 'neoforge', data);
  const task = network.task(network.center, 'core.installer.install', instanceId);
  const reports = [];
  let serverRequests = 0;
  const downloadImpl = request => {
    if (request.artifact.source !== 'mojang') return options.downloadImpl(request);
    serverRequests++;
    assert.equal(request.signal, task.options.signal);
    assert.deepEqual(request.allowedHosts, ['piston-data.mojang.com']);
    assert.equal(request.artifact.fileName, 'minecraft-server-26.3.jar');
    assert.equal(request.artifact.sha256, network.sha256);
    return downloadCoreArtifact({ ...request, resolver, requestImpl: network.requestImpl, retryDelayMs: 1 });
  };
  await assert.rejects(installManagedLoader({ ...options, downloadImpl, signal: task.options.signal,
    progress: p => { task.op.progress = p; reports.push(p); },
    runInstaller: async args => {
      await options.runInstaller(args);
      throw new Error('simulated later dependency failure');
    },
  }), /simulated later dependency failure/);
  await destEmpty();
  assert.equal(receipts.length, 0);
  assert.equal(network.peak(), 4);
  assert.ok(network.requests.some(req => req.start > 0 && req.start <= MiB && req.guard === '"release1"'));
  // The loopback server counts queued writes too. A cut may discard its
  // last chunk before the client receives it, but must not replay the prefix.
  assert.ok(network.sent() >= network.size && network.sent() < network.size + MiB);
  assert.equal(task.view().label, 'minecraft-server-26.3.jar');
  assert.ok(reports.some(p => p.phase === 'downloading' && p.bytes > 0 && p.total === network.size));
  assert.doesNotMatch(JSON.stringify(reports), /https|private|cache|loader-staging/);
  assert.equal((await lstat(blob)).mode & 0o222, 0);
  const count = network.requests.length;
  await installManagedLoader({ ...options, downloadImpl });
  assert.equal(serverRequests, 1);
  assert.equal(network.requests.length, count);
  assert.equal(receipts.length, 1);
  assert.equal(sha(await readFile(blob)), network.sha256);
  t.diagnostic(JSON.stringify({ lanes: network.peak(), requests: count, size: network.size, sent: network.sent(), retryBytes: 0 }));
});

test('cancelling the actual server transfer discards partial data and never starts the installer', async t => {
  const network = await transferFixture(t, { size: data.length, delay: 4 });
  const { options, calls, destEmpty, blob } = await fixture(t, 'forge', data);
  const task = network.task(network.center, 'core.installer.install', instanceId);
  const result = assert.rejects(installManagedLoader({ ...options, signal: task.options.signal,
    downloadImpl: request => request.artifact.source !== 'mojang' ? options.downloadImpl(request)
      : downloadCoreArtifact({ ...request, resolver, requestImpl: network.requestImpl }),
  }), e => publicInstallerError(e).code === 'CANCELLED');
  await waitFor(() => task.view().bytes > 65536);
  assert.equal(task.view().resumable, true);
  assert.equal(task.view().pausable, true);
  task.op.controller.abort();
  await result;
  assert.deepEqual(await network.leftovers(), []);
  await assert.rejects(lstat(blob), { code: 'ENOENT' });
  assert.deepEqual(calls, ['download']);
  await destEmpty();
});

test('existing vanilla library blob is verified without redownloading or trusting the cache name', async t => {
  const { options, blob, calls, destEmpty } = await fixture(t, 'forge');
  await mkdir(dirname(blob), { recursive: true });
  await writeFile(blob, Buffer.alloc(serverBytes.length, 'x'), { mode: 0o444 });
  await assert.rejects(installManagedLoader(options), { code: 'INSTALLER_INTEGRITY_FAILED' });
  await destEmpty();
  await rm(blob);
  await symlink(join(options.dataDir, 'cached-installer'), blob);
  await assert.rejects(installManagedLoader(options), { code: 'HASH_MISMATCH' });
  await destEmpty();
  await rm(blob);
  await writeFile(blob, serverBytes, { mode: 0o444 });
  const wrongPin = { ...options.spec, vanilla: { ...options.spec.vanilla, sha1: '0'.repeat(40) } };
  await assert.rejects(installManagedLoader({ ...options, spec: wrongPin }), { code: 'INSTALLER_INTEGRITY_FAILED' });
  await destEmpty();
  assert.ok(!calls.includes('execute'));
  assert.deepEqual(await installManagedLoader(options), { status: 'installed' });
  assert.ok(!calls.includes('server'));
  assert.equal(sha(await readFile(blob)), options.spec.vanilla.sha256);
});

test('a manipulated server JAR or missing input after the installer never enters the sealed launch tree', async t => {
  const { options, blob, destEmpty, receipts } = await fixture(t, 'neoforge');
  for (const remove of [false, true]) {
    await assert.rejects(installManagedLoader({ ...options, runInstaller: async args => {
      await options.runInstaller(args);
      const path = join(args.work, options.spec.serverJarPath);
      await rm(path);
      if (!remove) await writeFile(path, Buffer.alloc(serverBytes.length, 'y'));
    } }), { code: 'INSTALLER_INTEGRITY_FAILED' });
    assert.deepEqual(await readFile(blob), serverBytes);
    await destEmpty();
    assert.equal(receipts.length, 0);
  }
});

test('rejected server download and stale Java binding never start a second downloader or leak diagnostics', async t => {
  const { options, binding, calls, destEmpty } = await fixture(t, 'forge');
  const run = server => installManagedLoader({ ...options, downloadImpl: req =>
    req.artifact.source === 'mojang' ? server(req) : options.downloadImpl(req) });
  await assert.rejects(run(() => {
    throw Object.assign(new Error('https://example.invalid/?private=token'), { code: 'NETWORK_ERROR' });
  }), e => {
    const failure = publicInstallerError(e);
    assert.equal(failure.code, 'INSTALLER_DEPENDENCY_DOWNLOAD_FAILED');
    assert.doesNotMatch(failure.message, /private|token|https/);
    return true;
  });
  await destEmpty();
  await assert.rejects(run(async req => {
    binding.id = 'rebound';
    return options.downloadImpl(req);
  }), { code: 'INSTALLER_JAVA_REQUIRED' });
  assert.ok(!calls.includes('execute'));
  await destEmpty();
});

test('refuses modified argfiles and output links before publishing', async (t) => {
  const { options, receipts, destEmpty } = await fixture(t, 'neoforge');
  const runInstaller = options.runInstaller;
  await assert.rejects(installManagedLoader({ ...options, runInstaller: async (args) => {
    await runInstaller(args);
    await writeFile(join(args.work, options.spec.argsFile), '-javaagent:unexpected.jar');
  } }), { code: 'INSTALLER_LAYOUT_INVALID' });
  await destEmpty();
  await assert.rejects(installManagedLoader({ ...options, runInstaller: async (args) => {
    await runInstaller(args);
    await symlink(args.installer, join(args.work, 'libraries', 'unexpected.jar'));
  } }), { code: 'INSTALLER_LAYOUT_INVALID' });
  await destEmpty();
  assert.equal(receipts.length, 0);
});

test('refuses a changed Java binding or launch probe before publication', async (t) => {
  const { options, binding, calls, receipts, destEmpty } = await fixture(t, 'forge');
  await assert.rejects(installManagedLoader({ ...options, probeImpl: () => ({ major: 21, arch: 'arm64' }) }),
    { code: 'INSTALLER_JAVA_REQUIRED' });
  assert.equal(calls.includes('execute'), false);
  await destEmpty();
  const runInstaller = options.runInstaller;
  await assert.rejects(installManagedLoader({ ...options, runInstaller: async (args) => {
    await runInstaller(args);
    binding.id = 'bound-two';
  } }), { code: 'INSTALLER_JAVA_REQUIRED' });
  assert.equal(calls.includes('receipt'), false);
  assert.equal(receipts.length, 0);
  await destEmpty();
});

test('refuses an instance root redirected into another directory', async (t) => {
  const { options, root, calls, receipts } = await fixture(t, 'forge');
  const peer = join(options.dataDir, 'peer');
  await mkdir(peer);
  await rm(root, { recursive: true });
  await symlink(peer, root);
  await assert.rejects(installManagedLoader(options), { code: 'INSTALLER_TARGET_UNSAFE' });
  assert.deepEqual(await readdir(peer), []);
  assert.deepEqual(calls, []);
  assert.deepEqual(receipts, []);
});

for (const source of ['forge', 'neoforge']) {
  test(`${source} preserves unrelated instance files and rolls back if the receipt fails after publish`, async (t) => {
    const { options, root, calls, destEmpty } = await fixture(t, source);
    await writeFile(join(root, 'server.properties'), 'server-ip=127.0.0.1');
    options.services.coreReceipts.commitCoreInstall = async () => { throw new Error('database failure'); };
    await assert.rejects(installManagedLoader(options), /database failure/);
    assert.deepEqual(calls, ['download', 'server', 'probe', 'execute', 'lock', 'commit']);
    await destEmpty();
    assert.equal(await readFile(join(root, 'server.properties'), 'utf8'), 'server-ip=127.0.0.1');
    await assert.rejects(readdir(join(root, 'libraries')), { code: 'ENOENT' });
    if (options.spec.shim) await assert.rejects(readFile(join(root, options.spec.shim.path)), { code: 'ENOENT' });
  });
}

test('Forge refuses preexisting instance-root libraries without executing the installer', async (t) => {
  const { options, root, calls } = await fixture(t, 'forge');
  await mkdir(join(root, 'libraries'));
  await writeFile(join(root, 'libraries', 'existing.txt'), 'preserve');
  await assert.rejects(installManagedLoader(options), { code: 'INSTALLER_TARGET_OCCUPIED' });
  assert.deepEqual(calls, []);
  assert.equal(await readFile(join(root, 'libraries', 'existing.txt'), 'utf8'), 'preserve');
});

test('cancelled install leaves no receipt or instance artifact', async (t) => {
  const { options, calls, receipts, destEmpty } = await fixture(t, 'forge');
  const controller = new AbortController();
  const runInstaller = options.runInstaller;
  await assert.rejects(installManagedLoader({ ...options, signal: controller.signal, runInstaller: async (args) => {
    await runInstaller(args);
    controller.abort();
  } }), { name: 'AbortError' });
  assert.deepEqual(calls, ['download', 'server', 'probe', 'execute']);
  assert.equal(receipts.length, 0);
  await destEmpty();
});

test('only documented representative builds are selected automatically', () => {
  assert.equal(preferredLoaderBuild('forge', '26.3'), '66.1.8');
  assert.equal(preferredLoaderBuild('neoforge', '26.3', 'latest'), '26.3.0.109');
  assert.equal(preferredLoaderBuild('forge', '26.3', '66.1.7'), '66.1.7');
  assert.equal(preferredLoaderBuild('forge', '1.21.4'), 'latest');
  assert.equal(preferredLoaderBuild('paper', '26.3'), 'latest');
});

async function rejectedInstall(body) {
  const parts = ['api', 'v1', 'instances', instanceId, 'core'];
  const url = new URL('http://127.0.0.1/' + parts.join('/'));
  const req = Readable.from([Buffer.from(JSON.stringify(body))]);
  req.method = 'POST';
  const res = { writeHead(status) { this.status = status; }, end(text) { this.body = JSON.parse(text); } };
  const services = {
    instanceService: { getOrThrow: () => ({ core: { type: 'forge' }, state: 'stopped', mcVersion: '26.3', isolation: { rootDir: '/unused' } }) },
    instanceLocks: { inspect: () => null, acquire() {}, withLock() {} },
    operations: { create() { assert.fail('must reject before a job is queued'); } },
  };
  await handle({ req, res, url, parts, services, config: {}, session: { scopes: ['operate'] } });
  return [res.status, res.body.error.code];
}

test('installer execution requires the reviewed build, opt-in, checksum and compatible registered Java', { skip: process.platform !== 'darwin' }, async () => {
  const selected = { source: 'forge', gameVersion: '26.3', build: '66.1.8', downloadOnly: false };
  const pin = managedLoaderSpec(selected.source, selected.gameVersion, selected.build);
  assert.deepEqual(await rejectedInstall(selected), [428, 'INSTALLER_TRUST_REQUIRED']);
  const trusted = { ...selected, installerTrusted: true };
  assert.deepEqual(await rejectedInstall(trusted), [428, 'INSTALLER_CONFIRM_REQUIRED']);
  assert.deepEqual(await rejectedInstall({ ...trusted, downloadOnly: undefined }), [409, 'INSTALLER_EXECUTION_UNSUPPORTED']);
  assert.deepEqual(await rejectedInstall({ ...trusted, build: '66.1.7' }), [409, 'INSTALLER_EXECUTION_UNSUPPORTED']);
  assert.deepEqual(await rejectedInstall({ ...trusted, confirm: true, expectedSha1: '0'.repeat(40) }), [409, 'INSTALLER_PLAN_STALE']);
  assert.deepEqual(await rejectedInstall({ ...trusted, confirm: true, expectedSha1: pin.installerSha1 }), [409, 'INSTALLER_JAVA_REQUIRED']);
});

test('installer seatbelt permits writes in its job and denies writes outside', { skip: process.platform !== 'darwin' }, async (t) => {
  const directory = await mkdtemp(join(await realpath(tmpdir()), 'mc001-managed-loader-seatbelt-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const job = join(directory, 'job');
  const work = join(job, 'work');
  const outside = join(directory, 'outside');
  const launcher = join(directory, 'fake-launcher');
  await mkdir(work, { recursive: true });
  // This script substitutes for Java and only attempts synthetic filesystem writes.
  await writeFile(launcher, '#!/bin/sh\n' +
    'printf allowed > inside || exit 17\n' +
    'if (printf denied > ../../outside) 2>/dev/null; then exit 18; fi\n' +
    'exit 0\n', { mode: 0o700 });
  await executeManagedInstaller({ job, work, java: launcher, installer: join(job, 'unused.jar') });
  assert.equal(await readFile(join(work, 'inside'), 'utf8'), 'allowed');
  await assert.rejects(readFile(outside), { code: 'ENOENT' });
});

test('cancelling the isolated installer reaps its substitute process', { skip: process.platform !== 'darwin' }, async (t) => {
  const directory = await mkdtemp(join(await realpath(tmpdir()), 'mc001-managed-loader-cancel-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const job = join(directory, 'job');
  const work = join(job, 'work');
  const launcher = join(directory, 'fake-launcher');
  await mkdir(work, { recursive: true });
  await writeFile(launcher, '#!/bin/sh\nprintf "%s" "$$" > owned-pid\nwhile :; do sleep 1; done\n', { mode: 0o700 });
  const controller = new AbortController();
  const result = assert.rejects(executeManagedInstaller({ job, work, java: launcher, installer: 'unused.jar', signal: controller.signal }),
    { code: 'CANCELLED' });
  t.after(() => controller.abort());
  const deadline = Date.now() + 5000;
  let pid;
  while (Date.now() < deadline && !pid) {
    pid = Number(await readFile(join(work, 'owned-pid'), 'utf8').catch(() => ''));
    if (!pid) await delay(25);
  }
  controller.abort();
  await result;
  assert.ok(pid > 1);
  assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' });
});

test('installer classification keeps bounded evidence from separate streams and prioritizes specific causes', () => {
  for (const [cause, expected] of [
    ['Download failed', 'INSTALLER_DEPENDENCY_DOWNLOAD_FAILED'],
    ['java.net.UnknownHostException', 'INSTALLER_NETWORK_FAILED'],
    ['Connection reset by peer', 'INSTALLER_NETWORK_FAILED'],
    ['SocketTimeoutException: Read timed out', 'INSTALLER_NETWORK_FAILED'],
    ['Failed to download\nSSLHandshakeException: PKIX path', 'INSTALLER_TLS_FAILED'],
    ['Connection reset\nNo space left on device', 'INSTALLER_DISK_FULL'],
    ['java.nio.file.AccessDeniedException', 'INSTALLER_PERMISSION_DENIED'],
    ['Failed to download\nChecksum mismatch', 'INSTALLER_INTEGRITY_FAILED'],
    ['Permission denied\nsandbox-exec: denied', 'INSTALLER_SANDBOX_UNAVAILABLE'],
    ['exit code 1, no further evidence', 'INSTALLER_EXECUTION_FAILED'],
  ]) {
    const output = new InstallerDiagnostics();
    output.observe('stdout', Buffer.from('UnknownHost'));
    output.observe('stderr', Buffer.from('Exception\n'));
    for (const byte of Buffer.from(cause)) output.observe('stderr', Buffer.from([byte]));
    output.observe('stderr', Buffer.alloc(192 * 1024, 120));
    assert.equal(output.code, expected);
    assert.equal(JSON.stringify(output), '{}');
  }
});

test('filesystem and download failures do not expose paths, URLs or arbitrary codes in operation records', () => {
  for (const [input, code] of [
    ['ENOSPC', 'INSTALLER_DISK_FULL'], ['EPERM', 'INSTALLER_PERMISSION_DENIED'],
    ['TIMEOUT', 'TIMEOUT'], ['HASH_MISMATCH', 'HASH_MISMATCH'], ['CANCELED', 'CANCELLED'],
    ['arbitrary/secret', 'INSTALLER_PREPARATION_FAILED'],
  ]) {
    const failure = publicInstallerError(Object.assign(Error('/tmp/private https://example.invalid/?key=secret'), { code: input }));
    assert.equal(failure.code, code);
    assert.doesNotMatch(failure.message, /private|https|secret|tmp/);
  }
});

test('installer failure does not execute twice, publish files or keep staging', async t => {
  const { options, calls, destEmpty, receipts } = await fixture(t, 'neoforge');
  await assert.rejects(installManagedLoader({ ...options, runInstaller: async () => {
    calls.push('execute');
    throw new Error('synthetic');
  } }), /synthetic/);
  assert.deepEqual(calls, ['download', 'server', 'probe', 'execute']);
  assert.equal(receipts.length, 0);
  await destEmpty();
});

for (const [scenario, script, code, hint] of [
  ['early dependency error', 'echo "Failed to download https://example.invalid/?key=secret" >&2\nprintf "%20000s" "noise" >&2', 'INSTALLER_DEPENDENCY_DOWNLOAD_FAILED', /下载所需依赖/],
  ['unknown error', 'echo "unexpected failure /tmp/private" >&2', 'INSTALLER_EXECUTION_FAILED', /原因未确定/],
  ['timeout', 'sleep 2', 'INSTALLER_TIMEOUT', /超过 10 分钟/],
]) {
  test('isolated launcher reports a safe ' + scenario, { skip: process.platform !== 'darwin' }, async t => {
    const job = await mkdtemp(join(await realpath(tmpdir()), 'mc001-installer-diagnostic-'));
    t.after(() => rm(job, { recursive: true, force: true }));
    const work = join(job, 'work');
    await mkdir(work);
    const java = join(job, 'fake-launcher');
    await writeFile(java, '#!/bin/sh\n' + script + '\nexit 1\n', { mode: 0o700 });
    if (scenario === 'timeout') {
      const original = globalThis.setTimeout;
      t.mock.method(globalThis, 'setTimeout', (fn, ms, ...args) => original(fn, ms === 600_000 ? 50 : ms, ...args));
    }
    await assert.rejects(executeManagedInstaller({ job, work, java, installer: 'unused.jar' }), e => {
      assert.equal(e.code, code);
      assert.match(e.message, hint);
      assert.doesNotMatch(e.message, /private|secret|https|noise|退出码/);
      return true;
    });
  });
}

const planFor = (source, rows) => loaderLibraries(managedLoaderSpec(source, '26.3'), rows);
const pin = (id, bytes) => ['maven', 'dev.synthetic:' + id + ':1', bytes.length, sha1(bytes), sha(bytes)];
const syntheticLibraries = (rows, requestImpl) => args => prepareLoaderLibraries({
  ...args, spec: managedLoaderSpec(args.spec.source, '26.3'), resolver, requestImpl,
}, rows);
const response = body => ({ status: 200, headers: { 'content-length': String(body.length) }, stream: Readable.from([body]) });
const dependency = (options, bytes) => join(options.dataDir, 'cache', 'loader-libraries', sha(bytes), 'blob');

test('reviewed installer plans pin only unique server inputs and prioritize the exact NeoForge universal', () => {
  for (const [source, count, bytes, signature] of [
    ['forge', 49, 5395491, 'd24d193c89eed63bff231a7b8cce4a33e881f726c6671b0611b9e6d197b31c0e'],
    ['neoforge', 30, 13390439, 'fae68e83c203c38e5106feed89b8d39c6d21c359d51b7bfcb0cd43a448b3b121'],
  ]) {
    const spec = managedLoaderSpec(source, '26.3');
    const entries = planFor(source);
    assert.equal(entries.length, count);
    assert.equal(sha(JSON.stringify(entries)), signature);
    assert.equal(entries.filter(e => !e.bundled).reduce((n, e) => n + e.size, 0), bytes);
    assert.ok(entries.every(e => !e.path.includes('-client.jar') && !e.path.includes('-shim.jar')));
    assert.equal(entries.filter(e => e.bundled).length, source === 'forge' ? 2 : 0);
    for (const bad of [{ installerSha256: '0'.repeat(64) }, { build: 'latest' }, { gameVersion: '26.2' }]) {
      assert.throws(() => loaderLibraries({ ...spec, ...bad }), { code: 'HASH_MISMATCH' });
    }
  }
  const universal = planFor('neoforge')[0];
  assert.equal(universal.url, 'https://maven.neoforged.net/releases/net/neoforged/neoforge/26.3.0.109/neoforge-26.3.0.109-universal.jar');
  assert.equal(universal.size, 7181613);
  assert.equal(universal.sha1, 'aa48a2a5215dac3bf26b2f7808d0f301ebc1323a');
  assert.equal(universal.sha256, 'f686cc384737aa29df9441fe79d18eb2df31ac2381f022221ee2d7b4f8aab7e3');
  const valid = pin('input', serverBytes);
  for (const invalid of [
    [valid, valid], [['https://invalid.test/', ...valid.slice(1)]],
    ...['g:../other:1', 'g:leaf:1?token', 'g:leaf:ver%2f', 'g:leaf:1:client:more'].map(name =>
      [['minecraft', name, ...valid.slice(2)]]),
  ]) assert.throws(() => planFor('forge', invalid), { code: 'HASH_MISMATCH' });
});

test('pinned ModLauncher profiles select the right Java, archives, mappings and Maven servers', () => {
  for (const [source, game, build, java, count, embedded, vanilla, downloadBytes, mapBytes, archive] of [
    ['forge', '1.20.1', '47.4.28', 17, 63, 7, 1, 12427057, 6154195, 'mcp_config-1.20.1-20230612.114412.zip'],
    ['neoforge', '1.21.1', '21.1.268', 21, 70, 0, 11, 19734809, 7456063, 'neoform-1.21.1-20240808.144430.zip'],
  ]) {
    const spec = managedLoaderSpec(source, game);
    assert.equal(preferredLoaderBuild(source, game), build);
    assert.equal(preferredLoaderBuild(source, game, 'older'), 'older');
    assert.equal(spec.javaMajor, java);
    assert.equal(spec.bootstrap, 'modlauncher');
    assert.equal(spec.shim, null);
    assert.equal(managedLoaderSpec(source, game, 'older'), null);
    const libs = loaderLibraries(spec);
    assert.equal(libs.length, count);
    assert.equal(libs.filter(l => l.fromInstaller).length, embedded);
    assert.equal(libs.filter(l => l.bundled && !l.fromInstaller).length, vanilla);
    assert.equal(new Set(libs.map(l => l.path.toLowerCase())).size, count);
    assert.ok(libs.filter(l => l.bundled).every(l => l.url === null));
    const external = libs.filter(l => !l.bundled);
    assert.equal(external.reduce((sum, l) => sum + l.size, 0), downloadBytes);
    assert.deepEqual(external.filter(l => l.path.endsWith('.zip')).map(l => l.path.split('/').at(-1)), [archive]);
    const origin = new URL(spec.installerUrl).origin;
    for (const row of external) {
      assert.ok(['https://libraries.minecraft.net', origin].includes(new URL(row.url).origin));
      assert.ok(row.url.endsWith('/' + row.path.slice('libraries/'.length)));
    }
    const mapping = serverMappings(spec);
    assert.equal(mapping.size, mapBytes);
    assert.ok(mapping.path.includes('/server-' + game + '-') && mapping.path.endsWith('-mappings.txt'));
    assert.match(mapping.sha256, /^[0-9a-f]{64}$/);
    mapping.size = 0;
    assert.equal(serverMappings(spec).size, mapBytes);
    assert.equal(serverMappings(managedLoaderSpec(source, '26.3')), null);
    for (const changes of [{ source: 'minecraft' }, { gameVersion: [game] }, { gameVersion: '26.3' },
      { build: 'latest' }, { installerSha256: '0'.repeat(64) }]) {
      for (const lookup of [loaderLibraries, serverMappings]) {
        assert.throws(() => lookup({ ...spec, ...changes }), { code: 'HASH_MISMATCH' });
      }
    }
  }
});

test('embedded libraries and zipped profiles are limited to the reviewed packaging', () => {
  const forge = managedLoaderSpec('forge', '1.20.1');
  const neo = managedLoaderSpec('neoforge', '1.21.1');
  const hash = [1, sha1('x'), sha('x')];
  for (const [spec, repo, name] of [
    [neo, 'installer', 'net.minecraftforge:test:1'],
    [forge, 'installer', 'foreign:test:1'],
    [forge, 'installer', 'net.minecraftforge:test:1@zip'],
    [forge, 'maven', 'de.oceanlabs.mcp:mcp_config:1.21.1-1@zip'],
    [forge, 'maven', 'de.oceanlabs.mcp:mcp_config:1.20.1-123:client@zip'],
    [forge, 'maven', 'de.oceanlabs.mcp:mcp_config:1.20.1-../config@zip'],
    [neo, 'minecraft', 'net.neoforged:neoform:1.21.1-123@zip'],
    [neo, 'maven', 'net.neoforged:neoform:1.21.1-123@tar'],
    [neo, 'maven', 'net.neoforged:neoform:1.21.1-123@zip@zip'],
    [neo, 'maven', 'foreign:other:1.21.1-123@zip'],
    [neo, 'maven', null],
  ]) assert.throws(() => loaderLibraries(spec, [[repo, name, ...hash]]), { code: 'HASH_MISMATCH' });
});

test('Forge extracts only the expected Maven member from the installer and rechecks both digests', async t => {
  const job = await mkdtemp(join(await realpath(tmpdir()), 'mc001-maven-fixture-'));
  t.after(() => rm(job, { recursive: true, force: true }));
  const spec = managedLoaderSpec('forge', '1.20.1');
  const installer = join(job, 'installer.jar');
  const content = 'official fixture content';
  const fake = 'x'.repeat(content.length);
  const rows = [['installer', 'net.minecraftforge:sample:1', content.length, sha1(content), sha(content)]];
  const [entry] = loaderLibraries(spec, rows);
  const member = 'maven/net/minecraftforge/sample/1/sample-1.jar';
  for (const [index, [bytes, altered]] of [[fake, null], [content, 3], [content, 4], [content, null]].entries()) {
    const work = join(job, 'work' + index);
    await mkdir(work);
    await mkdir(dirname(join(work, spec.serverJarPath)), { recursive: true });
    await writeFile(join(work, spec.serverJarPath), zip([['META-INF/' + entry.path, content]]));
    await writeFile(installer, zip([[member, bytes], ['META-INF/' + entry.path, content]]));
    const pins = rows.map(row => [...row]);
    if (altered !== null) pins[0][altered] = '0'.repeat(pins[0][altered].length);
    const prepared = prepareLoaderLibraries({ managerRoot: job, work, job, installer, spec,
      requestImpl: () => assert.fail('archive members must not be downloaded') }, pins);
    const dest = join(work, entry.path);
    if (bytes === fake || altered !== null) {
      await assert.rejects(prepared, { code: 'HASH_MISMATCH' });
      await assert.rejects(lstat(dest), { code: 'ENOENT' });
    } else {
      await prepared;
      assert.equal(await readFile(dest, 'utf8'), content);
      assert.ok((await lstat(dest)).isFile());
    }
  }
});

test('wrong length for the actual universal pin rejects the response and a truncated cache before Java', async t => {
  const { options, calls, destEmpty } = await fixture(t, 'neoforge');
  const spec = managedLoaderSpec('neoforge', '26.3');
  const entry = loaderLibraries(spec)[0];
  let requests = 0;
  options.prepareLibraries = args => prepareLoaderLibraries({ ...args, spec, resolver, requestImpl: async url => {
    assert.equal(url, entry.url);
    requests++;
    return response(Buffer.from('short'));
  } });
  const blob = join(options.dataDir, 'cache', 'loader-libraries', entry.sha256, 'blob');
  for (const cached of [false, true]) {
    if (cached) {
      await mkdir(dirname(blob));
      await writeFile(blob, 'short', { mode: 0o400 });
    }
    await assert.rejects(installManagedLoader(options), error =>
      error.code === 'INSTALLER_INTEGRITY_FAILED' && /长度/.test(error.message));
    await destEmpty();
    assert.equal(requests, 1);
    assert.ok(!calls.includes('probe'));
  }
  assert.equal(await readFile(blob, 'utf8'), 'short');
});

test('a later failure retains verified libraries across confirmation and never replays the installer', async t => {
  const { options, target, calls, receipts, destEmpty } = await fixture(t, 'neoforge');
  const a = Buffer.from('first library'), b = Buffer.from('second library');
  const rows = [pin('a', a), pin('b', b)];
  const [first, second] = planFor('neoforge', rows);
  const requests = [];
  options.prepareLibraries = syntheticLibraries(rows, async url => {
    requests.push(url);
    if (url === first.url) return response(a);
    if (requests.length === 2) return { status: 429, headers: { 'retry-after': '180' }, stream: Readable.from([]) };
    return response(b);
  });
  await assert.rejects(installManagedLoader(options), { code: 'INSTALLER_DEPENDENCY_DOWNLOAD_FAILED' });
  await destEmpty();
  assert.deepEqual(await readFile(dependency(options, a)), a);
  assert.equal(calls.includes('execute'), false);
  const mixed = [];
  await assert.rejects(installManagedLoader({ ...options, progress: p => mixed.push(p), runInstaller: async args => {
    await options.runInstaller(args);
    throw new Error('simulated installer interruption');
  } }), /interruption/);
  const beforeRetry = mixed.filter(p => p.libraryIndex).at(-1);
  assert.deepEqual([beforeRetry.libraryVerified, beforeRetry.libraryReused], [2, 1]);
  await destEmpty();
  assert.equal(calls.filter(c => c === 'execute').length, 1);
  const progress = [];
  await installManagedLoader({ ...options, progress: p => progress.push(p) });
  assert.deepEqual(requests, [first.url, second.url, second.url]);
  assert.equal(receipts.length, 1);
  for (const [entry, bytes] of [[first, a], [second, b]]) {
    const dest = join(target, entry.path);
    assert.deepEqual(await readFile(dest), bytes);
    assert.notEqual((await lstat(dest)).ino, (await lstat(dependency(options, bytes))).ino);
  }
  const last = progress.filter(p => p.libraryIndex).at(-1);
  assert.deepEqual([last.phase, last.libraryIndex, last.libraryCount, last.done, last.total],
    ['downloading', 2, 2, a.length + b.length, a.length + b.length]);
  assert.deepEqual([last.libraryVerified, last.libraryReused], [2, 2]);
  const installing = progress.find(p => p.phase === 'installing');
  assert.deepEqual([installing.libraryCount, installing.libraryVerified, installing.libraryReused], [0, 0, 0]);
});

test('same-origin redirects, changed bytes, unsafe cache nodes and modified work copies cannot reach publication', async t => {
  const { options, calls, destEmpty, receipts } = await fixture(t, 'forge');
  const bytes = Buffer.from('untouched');
  const bad = Buffer.from('tampering');
  const rows = [pin('runtime', bytes)];
  const entry = planFor('forge', rows)[0];
  const blob = dependency(options, bytes);
  let attempts = 0;
  options.prepareLibraries = syntheticLibraries(rows, async () => {
    attempts++;
    return { status: 302, headers: { location: '/elsewhere?private=1' }, stream: Readable.from([]) };
  });
  const refused = async () => {
    await assert.rejects(installManagedLoader(options), error =>
      error.code === 'INSTALLER_INTEGRITY_FAILED' && !/private|elsewhere|https/.test(error.message));
    await destEmpty();
  };
  await refused();
  assert.equal(attempts, 1);
  options.prepareLibraries = syntheticLibraries(rows, async () => response(bad));
  await refused();
  await mkdir(dirname(blob));
  options.prepareLibraries = syntheticLibraries(rows, () => assert.fail('unexpected GET'));
  await symlink(options.root, blob);
  await refused();
  await rm(blob);
  await writeFile(blob, bad, { mode: 0o400 });
  await refused();
  await rm(blob);
  await writeFile(blob, bytes, { mode: 0o400 });
  const replace = async work => {
    const path = join(work, entry.path);
    await rm(path);
    await writeFile(path, bad);
  };
  const prepare = options.prepareLibraries;
  options.prepareLibraries = async args => {
    const prepared = await prepare(args);
    await replace(args.work);
    return prepared;
  };
  await refused();
  assert.ok(!calls.includes('probe'));
  options.prepareLibraries = prepare;
  const run = options.runInstaller;
  options.runInstaller = async args => { await run(args); await replace(args.work); };
  await refused();
  assert.equal(receipts.length, 0);
  assert.deepEqual(await readFile(blob), bytes);
});

test('dependency transfer honors pause, resumes a cut prefix under the original task and stays single-stream', async t => {
  const size = 7181613;
  const network = await transferFixture(t, { size, delay: 2, policy: n => n === 1 ? { cut: MiB } : {} });
  const task = network.task(network.center, 'core.installer.install', instanceId);
  const { options } = await fixture(t, 'neoforge');
  const bytes = data.subarray(0, size);
  const rows = [pin('universal', bytes)];
  const running = installManagedLoader({ ...options, signal: task.options.signal,
    prepareLibraries: syntheticLibraries(rows, network.requestImpl), progress: p => { task.op.progress = p; } });
  await waitFor(() => network.requests.length && task.view().bytes > 0);
  assert.equal(task.view().label, '[1 of 1] universal-1.jar');
  task.control('pause');
  await waitFor(() => task.view().state === 'paused');
  task.control('resume');
  await running;
  assert.ok(network.requests.some(r => r.start > 0 && r.start <= MiB));
  assert.equal(network.peak(), 1);
  assert.deepEqual(await readFile(dependency(options, bytes)), bytes);
});

test('cancelling a later dependency preserves only the verified prefix of the plan', async t => {
  const network = await transferFixture(t, { size: MiB, policy: () => ({ stall: true }) });
  const task = network.task(network.center, 'core.installer.install', instanceId);
  const { options, destEmpty, calls } = await fixture(t, 'forge');
  const first = Buffer.from('done');
  const second = data.subarray(0, network.size);
  const rows = [pin('first', first), pin('second', second)];
  const preparation = syntheticLibraries(rows, (url, args) => url.includes('first-1.jar')
    ? response(first) : network.requestImpl(url, args));
  const running = assert.rejects(installManagedLoader({ ...options, signal: task.options.signal,
    prepareLibraries: preparation }), error => publicInstallerError(error).code === 'CANCELLED');
  // The second GET can now start before the first cache publication.
  await waitFor(async () => network.requests.length && await lstat(dependency(options, first)).catch(() => false));
  task.op.controller.abort();
  await running;
  assert.deepEqual(await readFile(dependency(options, first)), first);
  await assert.rejects(lstat(dependency(options, second)), { code: 'ENOENT' });
  await destEmpty();
  assert.ok(!calls.includes('execute'));
});

for (const lanes of [2, 4]) test('a bad dependency drains all ' + lanes + ' lanes before cleanup, re-confirmation installs once', async t => {
  const network = await transferFixture(t);
  if (lanes === 4) await network.center.configure({ parallelism: 4 });
  const { options, destEmpty, calls, receipts, root } = await fixture(t, 'forge');
  const bodies = Array.from({ length: lanes + 1 }, (_, i) => Buffer.from(i + ' in isolation'));
  const rows = bodies.map((bytes, i) => pin('parallel' + i, bytes));
  const entries = planFor('forge', rows);
  const requested = [];
  const reading = Array.from({ length: lanes - 1 }, () => Promise.withResolvers());
  let drained = 0;
  const initial = network.task(network.center, 'core.installer.install', instanceId);
  const prepare = syntheticLibraries(rows, async url => {
    const index = entries.findIndex(entry => entry.url === url);
    requested.push(index);
    if (index < lanes - 1) {
      const stream = new Readable({
        read() { reading[index].resolve(); },
        destroy(error, done) { setTimeout(() => { drained++; done(error); }, 40); },
      });
      return { status: 200, headers: {}, stream };
    }
    assert.equal(index, lanes - 1);
    await Promise.all(reading.map(r => r.promise));
    return response(Buffer.alloc(bodies[index].length));
  });
  await assert.rejects(installManagedLoader({ ...options, signal: initial.options.signal, prepareLibraries: prepare }),
    { code: 'INSTALLER_INTEGRITY_FAILED' });
  assert.equal(drained, lanes - 1);
  assert.deepEqual(requested.sort(), Array.from({ length: lanes }, (_, i) => i));
  assert.deepEqual(calls, ['download', 'server']);
  assert.equal(receipts.length, 0);
  await destEmpty();
  for (const body of bodies) await assert.rejects(lstat(dependency(options, body)), { code: 'ENOENT' });

  const next = network.task(network.center, 'core.installer.install', instanceId);
  const retried = syntheticLibraries(rows, async url => {
    const index = entries.findIndex(entry => entry.url === url);
    if (!index) await delay(30);
    return response(bodies[index]);
  });
  const phases = [];
  await installManagedLoader({ ...options, signal: next.options.signal, prepareLibraries: retried,
    progress: p => { phases.push(p); next.op.progress = p; },
    runInstaller: async args => {
      assert.equal(phases.at(-1).phase, 'installing');
      assert.equal(phases.at(-2).phase, 'checking-libraries');
      const last = phases.at(-3);
      assert.equal(last.libraryIndex, entries.length);
      assert.equal(last.done, last.total);
      for (const [i, entry] of entries.entries()) assert.deepEqual(await readFile(join(args.work, entry.path)), bodies[i]);
      return options.runInstaller(args);
    },
  });
  assert.equal(calls.filter(c => c === 'execute').length, 1);
  assert.equal(receipts.length, 1);
  const manifest = await readFile(join(root, MANAGED_LOADER_MANIFEST));
  assert.equal(sha(manifest), receipts[0].artifactSha256);
  const files = JSON.parse(manifest).files;
  for (const [i, entry] of entries.entries()) {
    assert.equal(files.find(item => item.path === entry.path).sha256, entry.sha256);
    const file = join(root, entry.path);
    assert.deepEqual(await readFile(file), bodies[i]);
    assert.notEqual((await lstat(file)).ino, (await lstat(dependency(options, bodies[i]))).ino);
  }
  const serial = await fixture(t, 'forge');
  await installManagedLoader({ ...serial.options, prepareLibraries: retried });
  assert.deepEqual(await readFile(join(serial.root, MANAGED_LOADER_MANIFEST)), manifest);
  assert.equal(serial.receipts[0].artifactSha256, receipts[0].artifactSha256);
});

test('cancellation at the ordered digest pass keeps verified caches and cannot run the installer', async t => {
  const { options, calls, destEmpty } = await fixture(t, 'neoforge');
  const network = await transferFixture(t);
  const task = network.task(network.center, 'core.installer.install', instanceId);
  const a = Buffer.from('first'), b = Buffer.from('second');
  const prepareLibraries = syntheticLibraries([pin('a', a), pin('b', b)],
    async url => response(url.endsWith('/a-1.jar') ? a : b));
  let staged = false;
  await assert.rejects(installManagedLoader({ ...options, prepareLibraries, signal: task.options.signal,
    progress(p) {
      task.op.progress = p;
      if (p.libraryIndex && p.done === p.total) staged = true;
      if (staged && p.phase === 'checking-libraries') task.op.controller.abort();
    },
  }), error => publicInstallerError(error).code === 'CANCELLED');
  assert.ok(staged);
  assert.deepEqual(calls, ['download', 'server']);
  for (const body of [a, b]) assert.deepEqual(await readFile(dependency(options, body)), body);
  await destEmpty();
});

test('concurrent cold installs verify the same cache winner but receive separate work files', async t => {
  const { options } = await fixture(t, 'forge');
  const bytes = Buffer.from('shared, verified');
  const rows = [pin('shared', bytes)];
  const [entry] = planFor('forge', rows);
  let fetched = 0;
  const prepare = syntheticLibraries(rows, async () => {
    fetched++;
    await waitFor(() => fetched >= 2);
    return response(bytes);
  });
  const install = async () => {
    const job = await mkdtemp(join(options.dataDir, 'job-'));
    const work = join(job, 'work');
    await mkdir(work);
    await prepare({ managerRoot: options.dataDir, spec: options.spec, work, job });
    const dest = join(work, entry.path);
    assert.deepEqual(await readFile(dest), bytes);
    return (await lstat(dest)).ino;
  };
  const inodes = await Promise.all([install(), install()]);
  inodes.push(await install(), (await lstat(dependency(options, bytes))).ino);
  assert.equal(new Set(inodes).size, 4);
  assert.equal(fetched, 2);
});

test('a library parent redirected during the transfer never receives a file', async t => {
  const { options, destEmpty, calls } = await fixture(t, 'neoforge');
  const rows = [pin('shared', serverBytes)];
  options.prepareLibraries = args => syntheticLibraries(rows, async () => {
    await symlink(options.root, join(args.work, 'libraries', 'dev'));
    return response(serverBytes);
  })(args);
  await assert.rejects(installManagedLoader(options), { code: 'INSTALLER_INTEGRITY_FAILED' });
  assert.deepEqual(await readdir(options.root), []);
  assert.ok(!calls.includes('execute'));
  await destEmpty();
});
