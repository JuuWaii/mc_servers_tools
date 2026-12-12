import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { chmod, mkdir, mkdtemp, readFile, readdir, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { Readable } from 'node:stream';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';

import { MANAGED_LOADER_MANIFEST, managedLoaderSpec } from '../../../backend/runtime/managed-loader-spec.js';
import { InstallerDiagnostics } from '../../../backend/sources/installer-diagnostics.mjs';
import { executeManagedInstaller, installManagedLoader, publicInstallerError, preferredLoaderBuild, registeredLoaderJava } from '../../../backend/sources/managed-loader.mjs';
import { handle } from '../../../backend/sources/routes.mjs';

const sha = (bytes) => createHash('sha256').update(bytes).digest('hex');
const instanceId = '001-test-instance';
const argfile = 'test argfile, never executed\n';
const shim = 'test shim, never executed\n';
const installerBytes = 'test installer, never executed\n';

async function fixture(t, source) {
  const dataDir = await mkdtemp(join(await realpath(tmpdir()), 'mc001-managed-loader-source-'));
  t.after(() => rm(dataDir, { recursive: true, force: true }));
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
  const options = {
    services, dataDir, instanceId, root, spec, artifact, operationId: 'operation-one',
    reviewedJava: registeredLoaderJava(services, instanceId, spec.javaMajor),
    beginCommit: () => calls.push('commit'),
    downloadImpl: async ({ artifact: download, onProgress }) => {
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
  return { root, target, options, calls, receipts, stageEmpty, destEmpty, binding, instance };
}

for (const source of ['forge', 'neoforge']) {
  test(`${source} publishes only the validated closure and binds an independent manifest receipt`, async (t) => {
    const { options, root, target, calls, receipts, stageEmpty } = await fixture(t, source);
    const { spec } = options;
    const updates = [];
    assert.deepEqual(await installManagedLoader({ ...options, progress: p => updates.push(p) }), { status: 'installed' });
    assert.deepEqual(updates.map(p => p.phase), ['download', 'download', 'verifying-installer', 'installing', 'checking-libraries', 'publishing', 'installed']);
    assert.equal(updates[1].bytes, spec.installerSize);
    assert.equal(updates[1].attempt, 2);
    for (const update of updates.slice(2, -1)) {
      assert.deepEqual([update.done, update.total, update.bytes, update.attempt], [0, 0, 0, 0]);
    }
    assert.deepEqual(calls, ['download', 'probe', 'execute', 'lock', 'commit', 'receipt']);
    const manifestBytes = await readFile(join(root, MANAGED_LOADER_MANIFEST));
    const manifest = JSON.parse(manifestBytes);
    assert.deepEqual(Object.keys(manifest), ['schemaVersion', 'source', 'gameVersion', 'loaderVersion', 'javaMajor', 'argsFile', 'files']);
    const expected = [spec.argsFile, 'libraries/example/sample.jar', ...(spec.shim ? [spec.shim.path] : [])].sort();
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
    assert.deepEqual(calls, ['download', 'probe', 'execute', 'lock', 'commit']);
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
  assert.deepEqual(calls, ['download', 'probe', 'execute']);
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
  assert.deepEqual(calls, ['download', 'probe', 'execute']);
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
