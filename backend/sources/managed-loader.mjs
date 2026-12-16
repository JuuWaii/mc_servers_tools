import { createHash, randomUUID } from 'node:crypto';
import { spawnOwnedTask } from '../runtime/owned-task-processes.js';
import { constants } from 'node:fs';
import {
  chmod, copyFile, link, lstat, mkdir, mkdtemp, open, readdir, realpath, rename, rm, rmdir,
} from 'node:fs/promises';
import { dirname, join, basename } from 'node:path';

import { copyFileDurable, fsyncDir, fsyncTree, writeFileDurable } from '../imports/durable.mjs';
import { assertNativeJava, buildJavaEnv, probeJava, resolveJavaExecutable } from '../runtime/java.js';
import { MANAGED_LOADER_MANIFEST, managedLoaderSpec } from '../runtime/managed-loader-spec.js';
import { downloadCoreArtifact } from './core-library.mjs';
import { isTransientDownload } from './verified-transfer.mjs';
import { serverMappings } from './loader-library-pins.mjs';
import { prepareLoaderLibraries } from './loader-libraries.mjs';
import { fetchLoaderServer } from './loader-server.mjs';
import { InstallerDiagnostics, INSTALLER_GUIDANCE } from './installer-diagnostics.mjs';

const MAX_INSTALL_MS = 10 * 60 * 1000;
const MAX_FILE_BYTES = 256 * 1024 * 1024;
const MAX_MANIFEST_BYTES = 256 * 1024;
const MAX_FILES = 1500;
const MAX_TOTAL_BYTES = 2 * 1024 * 1024 * 1024;
const MAX_ENTRIES = 2048;
const PATH_SEGMENT = /^[A-Za-z0-9_+-][A-Za-z0-9_.+-]{0,159}$/;
const SANDBOX = '/usr/bin/sandbox-exec';

export function isForgeFamily(source) {
  return source === 'forge' || source === 'neoforge';
}

export function preferredLoaderBuild(source, gameVersion, build = 'latest') {
  return build === 'latest' ? managedLoaderSpec(source, gameVersion)?.build ?? build : build;
}

export function installerMatchesRelease(artifact, spec) {
  return artifact?.source === spec.source && artifact.url === spec.installerUrl && artifact.hashes?.sha1 === spec.installerSha1;
}

export class ManagedLoaderError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'ManagedLoaderError';
    this.code = code;
  }
}

// Only fixed user-facing diagnostics may cross into an operation record.
// Filesystem, launcher and download exceptions can contain local paths or URLs.
export function publicInstallerError(error) {
  if (error instanceof ManagedLoaderError) return error;
  const code = error?.code;
  if (code === 'CANCELED' || code === 'CANCELLED' || error?.name === 'AbortError') return new ManagedLoaderError('CANCELLED', '安装已取消');
  if (['ENOSPC', 'EDQUOT'].includes(code)) return diagnostic('INSTALLER_DISK_FULL');
  if (['EACCES', 'EROFS', 'EPERM'].includes(code)) return diagnostic('INSTALLER_PERMISSION_DENIED');
  if (['HASH_MISMATCH', 'SIZE_MISMATCH', 'RANGE_INVALID', 'PARTIAL_INVALID'].includes(code)) {
    return new ManagedLoaderError(code, INSTALLER_GUIDANCE.INSTALLER_INTEGRITY_FAILED);
  }
  if (['DNS_FAILED', 'TIMEOUT', 'NETWORK_ERROR', 'HTTP_ERROR', 'DOWNLOAD_FAILED'].includes(code)) {
    return new ManagedLoaderError(code, '下载官方安装器失败。请检查网络和官方来源，稍后重新生成计划。');
  }
  if (['LOCK_TIMEOUT', 'INSTANCE_BUSY', 'LOCK_UNAVAILABLE'].includes(code)) {
    return new ManagedLoaderError(code, '实例暂时无法写入，请等待其他任务完成再试。');
  }
  return diagnostic('INSTALLER_PREPARATION_FAILED');
}

function diagnostic(code) {
  return new ManagedLoaderError(code, INSTALLER_GUIDANCE[code]);
}

function fail(code, message) {
  throw new ManagedLoaderError(code, message);
}

export function registeredLoaderJava(services, instanceId, javaMajor) {
  const binding = services.bindings?.activeForInstance(instanceId);
  const runtime = binding && services.runtimes?.get(binding.runtimeId);
  if (runtime?.state !== 'active' || !(runtime.verifiedAtMs > 0) || runtime.major !== javaMajor ||
      runtime.vendor !== binding.resolvedVendor ||
      runtime.arch !== binding.resolvedArch || runtime.version !== binding.resolvedVersion ||
      runtime.realPath !== binding.resolvedAbsPath || !['arm64', 'x86_64'].includes(runtime.arch) ||
      binding.resolvedAbsPath === '/usr/bin/java') {
    fail('INSTALLER_JAVA_REQUIRED', `需要为实例绑定已登记的 Java ${javaMajor}`);
  }
  try {
    const java = resolveJavaExecutable(binding.resolvedAbsPath);
    if (java !== binding.resolvedAbsPath) throw new Error('launcher path changed');
    return { bindingId: binding.id, runtimeId: runtime.id, java, arch: runtime.arch,
      version: runtime.version, vendor: runtime.vendor };
  } catch {
    fail('INSTALLER_JAVA_REQUIRED', 'Java 启动器已变化，请重新登记并绑定');
  }
}

async function lstatOrNull(path) {
  try { return await lstat(path); }
  catch (e) { if (e.code === 'ENOENT') return null; throw e; }
}

function sameNode(a, b) {
  return a.dev === b.dev && a.ino === b.ino;
}

function sameFile(a, b) {
  return sameNode(a, b) && a.size === b.size &&
    a.mtimeMs === b.mtimeMs && a.ctimeMs === b.ctimeMs;
}

async function hashRegularFile(path, signal, maxBytes = MAX_FILE_BYTES, expectedSha1) {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const before = await file.stat();
    if (!before.isFile() || before.nlink !== 1 || (before.mode & 0o7000) !== 0 ||
        before.size < 1 || before.size > maxBytes) {
      fail('INSTALLER_LAYOUT_INVALID', '安装产物包含不受支持的文件');
    }
    const hash = createHash('sha256');
    const upstream = expectedSha1 && createHash('sha1');
    signal?.throwIfAborted();
    for await (const chunk of file.createReadStream({ autoClose: false, signal })) {
      hash.update(chunk);
      upstream?.update(chunk);
    }
    if (upstream && upstream.digest('hex') !== expectedSha1) throw diagnostic('INSTALLER_INTEGRITY_FAILED');
    const after = await file.stat();
    if (!sameFile(before, after) || !sameFile(after, await lstat(path))) {
      fail('INSTALLER_LAYOUT_CHANGED', '安装产物在校验时变化');
    }
    return { size: before.size, sha256: hash.digest('hex') };
  } finally { await file.close(); }
}

async function prepareServerInput({ managerRoot, spec, work, signal, downloadImpl, progress, stage }) {
  let cachePath;
  try {
    cachePath = await fetchLoaderServer({ managerRoot, spec, signal, downloadImpl, progress });
  } catch (error) {
    signal?.throwIfAborted();
    if (['DNS_FAILED', 'TIMEOUT', 'NETWORK_ERROR', 'HTTP_ERROR', 'DOWNLOAD_FAILED'].includes(error.code)) {
      fail('INSTALLER_DEPENDENCY_DOWNLOAD_FAILED', '下载 Mojang 原版服务端失败，请检查网络后重新确认安装。');
    }
    throw error;
  }
  signal?.throwIfAborted();
  stage('checking-libraries');
  await requireDirectory(work);
  // install_profile.json selects this path. Only the two fixed release
  // layouts are accepted. Refuse any pre-existing directory or leaf.
  const directory = 'libraries/net/minecraft/server/' + spec.gameVersion;
  const leaf = 'server-' + spec.gameVersion + (spec.shim ? '-bundled.jar' : '.jar');
  if (spec.serverJarPath !== directory + '/' + leaf || !/^\d+\.\d+(?:\.\d+)?$/.test(spec.gameVersion)) {
    throw diagnostic('INSTALLER_INTEGRITY_FAILED');
  }
  let parent = work;
  for (const component of directory.split('/')) {
    parent = join(parent, component);
    await mkdir(parent, { mode: 0o700 });
  }
  await requireDirectory(parent);
  const dest = join(parent, leaf);
  const copied = await copyFileDurable(cachePath, dest, { signal, mode: 0o400 });
  const verified = await hashRegularFile(dest, signal, spec.vanilla.size, spec.vanilla.sha1);
  if (copied.sha256 !== spec.vanilla.sha256 || verified.sha256 !== spec.vanilla.sha256 || verified.size !== spec.vanilla.size) {
    throw diagnostic('INSTALLER_INTEGRITY_FAILED');
  }
  signal?.throwIfAborted();
  return verified;
}

function sandboxProfile(job) {
  return '(version 1)\n' +
    '(allow default)\n' +
    '(deny file-write*)\n' +
    `(allow file-write* (subpath ${JSON.stringify(job)}) (literal "/dev/null"))\n` +
    '(deny network-inbound)\n';
}

export async function executeManagedInstaller({ job, work, java, installer, signal }) {
  if (process.platform !== 'darwin' || !(await lstatOrNull(SANDBOX))?.isFile()) {
    fail('INSTALLER_SANDBOX_UNAVAILABLE', '当前系统无法隔离运行安装器');
  }
  assertNativeJava(java);
  const profile = join(job, 'installer.sb');
  await writeFileDurable(profile, sandboxProfile(job), { mode: 0o600 });
  const tmp = join(job, 'tmp');
  const home = join(job, 'home');
  await mkdir(tmp, { mode: 0o700 });
  await mkdir(home, { mode: 0o700 });
  signal?.throwIfAborted();
  const env = { ...buildJavaEnv(process.env), PATH: '/usr/bin:/bin:/usr/sbin:/sbin', HOME: home, TMPDIR: tmp };
  const args = ['-f', profile, java, '-Djava.awt.headless=true', `-Duser.home=${home}`,
    `-Djava.io.tmpdir=${tmp}`, '-jar', installer, '--installServer'];
  await new Promise((resolve, reject) => {
    const child = spawnOwnedTask('loader-installer', SANDBOX, args, { cwd: work, env, detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
    const diagnostics = new InstallerDiagnostics();
    child.stdout.on('data', chunk => diagnostics.observe('stdout', chunk));
    child.stderr.on('data', chunk => diagnostics.observe('stderr', chunk));
    let interrupted = null;
    const killGroup = () => {
      if (child.pid) {
        try { process.kill(-child.pid, 'SIGKILL'); }
        catch (e) { if (e.code !== 'ESRCH') throw e; }
      }
    };
    const onExit = () => { try { killGroup(); } catch { /* Process is already exiting. */ } };
    process.once('exit', onExit);
    const interrupt = (code) => {
      interrupted ??= code;
      try { killGroup(); } catch (e) { reject(e); }
    };
    const cancel = () => interrupt('CANCELLED');
    const timeout = setTimeout(() => interrupt('INSTALLER_TIMEOUT'), MAX_INSTALL_MS);
    signal?.addEventListener('abort', cancel, { once: true });
    if (signal?.aborted) cancel();
    child.once('error', () => reject(diagnostic('INSTALLER_SPAWN_FAILED')));
    child.once('close', (code) => {
      if (interrupted === 'CANCELLED') reject(new ManagedLoaderError('CANCELLED', '安装已取消'));
      else if (interrupted) reject(diagnostic(interrupted));
      else if (code === 0) resolve();
      else reject(diagnostic(diagnostics.code));
    });
    child.once('close', () => {
      clearTimeout(timeout);
      signal?.removeEventListener('abort', cancel);
      process.removeListener('exit', onExit);
    });
  });
}

async function publishableFiles(payload, spec, signal) {
  const files = [];
  const folded = new Set();
  let totalBytes = 0;
  let entries = 0;
  async function collect(path) {
    signal?.throwIfAborted();
    if (++entries > MAX_ENTRIES || path.length > 512) {
      fail('INSTALLER_LAYOUT_INVALID', '安装产物数量或路径超出限制');
    }
    if (folded.has(path.toLowerCase())) fail('INSTALLER_LAYOUT_INVALID', '安装产物路径存在大小写冲突');
    folded.add(path.toLowerCase());
    const abs = join(payload, path);
    const info = await lstat(abs);
    if (info.isDirectory()) {
      if ((info.mode & 0o7000) !== 0) fail('INSTALLER_LAYOUT_INVALID', '安装产物包含不安全的目录权限');
      for (const name of await readdir(abs)) {
        if (!PATH_SEGMENT.test(name) || name === '.' || name === '..') fail('INSTALLER_LAYOUT_INVALID', '安装产物路径不安全');
        await collect(`${path}/${name}`);
      }
      return;
    }
    if (!info.isFile()) fail('INSTALLER_LAYOUT_INVALID', '安装产物包含链接或特殊文件');
    if (files.length >= MAX_FILES || (path.startsWith('libraries/') && path.split('/').length < 3)) {
      fail('INSTALLER_LAYOUT_INVALID', '运行库文件数量或路径超出限制');
    }
    const digest = await hashRegularFile(abs, signal);
    totalBytes += digest.size;
    if (totalBytes > MAX_TOTAL_BYTES) fail('INSTALLER_LAYOUT_INVALID', '安装产物体积超出限制');
    files.push({ path, ...digest });
    await chmod(abs, 0o400);
  }
  await collect('libraries');
  if (spec.shim) await collect(spec.shim.path);
  files.sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
  if (files.find(f => f.path === spec.argsFile)?.sha256 !== spec.argsSha256 ||
      (spec.shim && files.find(f => f.path === spec.shim.path)?.sha256 !== spec.shim.sha256)) {
    fail('INSTALLER_LAYOUT_INVALID', '安装器生成的启动文件与官方构建不一致');
  }
  return files;
}

async function requireDirectory(path) {
  const st = await lstat(path);
  if (!st.isDirectory() || await realpath(path) !== path) fail('INSTALLER_TARGET_UNSAFE', '安装目录不是可信的实际目录');
  return st;
}

async function freshInstance(services, instanceId, root, spec) {
  const instance = services.instanceService.getOrThrow(instanceId);
  if (instance.state !== 'stopped') fail('INSTANCE_RUNNING', '安装加载器需要实例处于停服状态');
  const core = instance.core?.type ?? instance.core;
  if (core !== spec.source || instance.mcVersion !== spec.gameVersion) {
    fail('INSTALLER_INSTANCE_MISMATCH', '安装器来源或游戏版本与实例不匹配');
  }
  const actualRoot = instance.isolation?.rootDir ?? instance.rootDir;
  if (actualRoot !== root) fail('INSTALLER_TARGET_UNSAFE', '实例目录已改变');
  const identity = await requireDirectory(root);
  const serverDir = join(root, 'server');
  const legacyJar = join(serverDir, 'server.jar');
  const dest = join(root, dirname(MANAGED_LOADER_MANIFEST));
  const meta = join(root, '.mc-core.json');
  const server = await lstatOrNull(serverDir);
  if (server) await requireDirectory(serverDir);
  const libraries = spec.shim ? join(root, 'libraries') : null;
  const shim = spec.shim ? join(root, spec.shim.path) : null;
  if (services.coreReceipts.getActive(instanceId) || await lstatOrNull(dest) ||
      await lstatOrNull(legacyJar) || await lstatOrNull(meta) ||
      (libraries && (await lstatOrNull(libraries) || await lstatOrNull(shim)))) {
    fail('INSTALLER_TARGET_OCCUPIED', '实例已存在核心或安装产物，请保留现有目录');
  }
  return { identity, serverDir, serverExists: Boolean(server), dest, meta, libraries, shim };
}

async function assertPublicationNode(target, identity) {
  if (!sameNode(identity, await lstat(target))) {
    fail('INSTALLER_RECOVERY_REQUIRED', '安装目录身份已变化，请保留实例目录');
  }
}

// Instance writers serialize these moves through core-write. A regular file is
// published with an exclusive link so an existing leaf can never be replaced.
async function publishDirectory(from, to, rollback) {
  const identity = await requireDirectory(from);
  if (await lstatOrNull(to)) fail('INSTALLER_TARGET_OCCUPIED', '安装目录已被占用');
  await rename(from, to);
  rollback.push(async () => {
    await assertPublicationNode(to, identity);
    if (await lstatOrNull(from)) fail('INSTALLER_RECOVERY_REQUIRED', '安装暂存目录已被占用');
    await rename(to, from);
  });
}

async function publishFile(from, to, rollback) {
  const identity = await lstat(from);
  if (!identity.isFile() || identity.nlink !== 1) fail('INSTALLER_LAYOUT_CHANGED', '待发布文件已变化');
  await link(from, to);
  rollback.push(async () => {
    await assertPublicationNode(to, identity);
    const original = await lstatOrNull(from);
    if (!original) await link(to, from);
    else if (!sameNode(original, identity)) fail('INSTALLER_RECOVERY_REQUIRED', '安装暂存文件已被占用');
    await rm(to);
  });
  await rm(from);
}

function coreMetadata(spec, artifact, seal) {
  return {
    schemaVersion: 1, source: spec.source, gameVersion: spec.gameVersion,
    loader: { kind: spec.source, version: spec.build }, javaMajor: spec.javaMajor,
    artifact: {
      url: spec.installerUrl, fileName: artifact.fileName, sha256: spec.installerSha256,
      size: spec.installerSize, upstreamHashes: { sha1: spec.installerSha1 }, license: artifact.license ?? null,
    },
    artifactSha256: seal.sha256, artifactSource: spec.source, artifactGameVersion: spec.gameVersion,
    launchPlan: { core: spec.source, manifestRelative: MANAGED_LOADER_MANIFEST, requiresEula: true },
    installedAt: new Date().toISOString(), status: 'installed-not-started',
  };
}

export async function installManagedLoader({
  services, dataDir, instanceId, root, spec, artifact, reviewedJava, operationId, beginCommit,
  signal, progress, commitWarning,
  prepareLibraries = prepareLoaderLibraries,
  downloadImpl = downloadCoreArtifact, runInstaller = executeManagedInstaller, probeImpl = probeJava,
}) {
  if (!installerMatchesRelease(artifact, spec)) fail('INSTALLER_PLAN_STALE', '官方安装器信息已变化');
  if (!services.coreReceipts || typeof beginCommit !== 'function') fail('INSTALLER_SERVICES_UNAVAILABLE', '安装服务不可用');
  const initial = await freshInstance(services, instanceId, root, spec);
  const managerRoot = await realpath(dataDir);
  const stagingRoot = join(managerRoot, 'loader-staging');
  await mkdir(stagingRoot, { recursive: true, mode: 0o700 });
  await requireDirectory(stagingRoot);
  const job = await mkdtemp(join(stagingRoot, 'install-'));
  const payload = join(job, 'payload');
  const work = join(job, 'work');
  const installer = join(job, 'installer.jar');
  const display = join(job, 'core.json');
  let preserveStage = false;
  try {
    await mkdir(work, { mode: 0o700 });
    await mkdir(payload, { mode: 0o700 });
    progress?.({ phase: 'download', done: 0, total: spec.installerSize, bytes: 0 });
    const downloaded = await downloadImpl({
      artifact: { ...artifact, size: spec.installerSize, sha256: spec.installerSha256,
        hashes: { sha1: spec.installerSha1, sha256: spec.installerSha256 } },
      cacheRoot: join(managerRoot, 'cache', 'artifacts'),
      downloadsRoot: join(managerRoot, 'cache', 'downloads'), signal,
      onProgress: (bytes, total, attempt) => progress?.({ phase: 'download', done: bytes, total: total || spec.installerSize, bytes, attempt }),
    });
    // Progress is merged by OperationService. Clear completed download counts
    // before entering stages whose remaining work is not measurable.
    const stage = phase => progress?.({ phase, done: 0, total: 0, bytes: 0, attempt: 0,
      libraryIndex: 0, libraryCount: 0, libraryVerified: 0, libraryReused: 0 });
    stage('verifying-installer');
    if (!downloaded.verified || downloaded.sha256 !== spec.installerSha256 ||
        downloaded.size !== spec.installerSize || downloaded.finalUrl !== spec.installerUrl) {
      fail('INSTALLER_PLAN_STALE', '下载的安装器与已确认构建不一致');
    }
    await copyFile(downloaded.cachePath, installer, constants.COPYFILE_EXCL);
    const installerBytes = await hashRegularFile(installer, signal, spec.installerSize);
    if (installerBytes.size !== spec.installerSize || installerBytes.sha256 !== spec.installerSha256) {
      fail('INSTALLER_PLAN_STALE', '安装器复制后校验失败');
    }
    const checkedJava = () => {
      const selected = registeredLoaderJava(services, instanceId, spec.javaMajor);
      if (selected.bindingId !== reviewedJava.bindingId || selected.runtimeId !== reviewedJava.runtimeId ||
          selected.java !== reviewedJava.java || selected.arch !== reviewedJava.arch ||
          selected.version !== reviewedJava.version || selected.vendor !== reviewedJava.vendor) {
        fail('INSTALLER_JAVA_REQUIRED', '安装期间 Java 绑定发生变化，请重新生成安装计划');
      }
      return selected;
    };
    checkedJava();
    const installerIdentity = await lstat(installer);
    const vanilla = await prepareServerInput({ managerRoot, spec, work, signal, downloadImpl, progress, stage });
    const serverPath = join(work, spec.serverJarPath);
    const serverIdentity = await lstat(serverPath);
    let libraries;
    try {
      libraries = await prepareLibraries({ managerRoot, job, work, installer, spec, signal, progress });
    } catch (error) {
      signal?.throwIfAborted();
      if (['SIZE_MISMATCH', 'RESPONSE_TOO_LARGE'].includes(error.code)) {
        fail('INSTALLER_INTEGRITY_FAILED', '官方依赖文件长度与固定构建不一致，已停止安装。');
      }
      if (['HASH_MISMATCH', 'RANGE_INVALID', 'PARTIAL_INVALID', 'REDIRECT_BLOCKED', 'URL_NOT_ALLOWED'].includes(error.code)) {
        throw diagnostic('INSTALLER_INTEGRITY_FAILED');
      }
      if (isTransientDownload(error) || ['HTTP_ERROR', 'DOWNLOAD_FAILED'].includes(error.code)) {
        fail('INSTALLER_DEPENDENCY_DOWNLOAD_FAILED', '官方依赖下载失败。恢复网络后请重新确认安装，已校验的依赖可复用。');
      }
      throw error;
    }
    if (libraries.length) stage('checking-libraries');
    for (const entry of libraries) {
      const path = join(work, entry.path);
      if (await realpath(path) !== path) throw diagnostic('INSTALLER_INTEGRITY_FAILED');
      const checked = await hashRegularFile(path, signal, entry.size, entry.sha1);
      if (checked.size !== entry.size || checked.sha256 !== entry.sha256) throw diagnostic('INSTALLER_INTEGRITY_FAILED');
    }
    signal?.throwIfAborted();
    if (await realpath(serverPath) !== serverPath || !sameFile(serverIdentity, await lstat(serverPath))) {
      throw diagnostic('INSTALLER_INTEGRITY_FAILED');
    }
    if (!sameFile(installerIdentity, await lstat(installer))) throw diagnostic('INSTALLER_INTEGRITY_FAILED');
    const { java, arch, version, vendor } = checkedJava();
    const javaIdentity = await lstat(java);
    const actual = probeImpl(java);
    if (actual.major !== spec.javaMajor || actual.arch !== arch || actual.realPath !== java ||
        actual.version !== version || actual.vendor !== vendor ||
        !sameFile(javaIdentity, await lstat(java))) {
      fail('INSTALLER_JAVA_REQUIRED', '实际 Java 启动器的版本或架构与登记信息不一致');
    }
    signal?.throwIfAborted();
    stage('installing');
    await runInstaller({ job, work, java, installer, signal });
    signal?.throwIfAborted();
    stage('checking-libraries');
    await requireDirectory(work);
    await requireDirectory(join(work, 'libraries'));
    await rename(join(work, 'libraries'), join(payload, 'libraries'));
    if (spec.shim) await rename(join(work, spec.shim.path), join(payload, spec.shim.path));

    const files = await publishableFiles(payload, spec, signal);
    const sealed = new Map(files.map(file => [file.path, file]));
    // ModLauncher processors fetch their own Mojang mappings. Verify the
    // exact resulting file as well as every staged input before publishing.
    const mappings = spec.bootstrap === 'modlauncher' ? serverMappings(spec) : null;
    for (const input of [{ path: spec.serverJarPath, ...vanilla }, ...libraries, ...(mappings ? [mappings] : [])]) {
      const output = sealed.get(input.path);
      if (output?.sha256 !== input.sha256 || output.size !== input.size) throw diagnostic('INSTALLER_INTEGRITY_FAILED');
    }
    const manifest = {
      schemaVersion: 1, source: spec.source, gameVersion: spec.gameVersion, loaderVersion: spec.build,
      javaMajor: spec.javaMajor, argsFile: spec.argsFile, files,
    };
    const manifestFile = join(payload, basename(MANAGED_LOADER_MANIFEST));
    await writeFileDurable(manifestFile, JSON.stringify(manifest) + '\n', { mode: 0o400 });
    const seal = await hashRegularFile(manifestFile, signal, MAX_MANIFEST_BYTES);
    const meta = coreMetadata(spec, artifact, seal);
    await writeFileDurable(display, JSON.stringify(meta, null, 2) + '\n', { mode: 0o600 });
    await fsyncTree(payload);

    await services.instanceLocks.withLock(instanceId, { purpose: 'core-write', waitMs: 0, operationId, signal },
      async ({ ownerToken }) => {
        const target = await freshInstance(services, instanceId, root, spec);
        if (!sameNode(initial.identity, target.identity)) {
          fail('INSTALLER_TARGET_UNSAFE', '实例目录在安装期间发生变化');
        }
        checkedJava();
        if (!sameFile(javaIdentity, await lstat(java))) fail('INSTALLER_JAVA_REQUIRED', '安装期间 Java 启动器发生变化');
        stage('publishing');
        beginCommit();
        const rollback = [];
        try {
          if (!target.serverExists) {
            await mkdir(target.serverDir, { mode: 0o700 });
            const identity = await lstat(target.serverDir);
            rollback.push(async () => {
              await assertPublicationNode(target.serverDir, identity);
              await rmdir(target.serverDir);
            });
          }
          await requireDirectory(target.serverDir);
          // The official Forge shim looks for libraries relative to the JVM's
          // instance-root cwd. NeoForge's absolute classpath uses the sealed subdirectory.
          if (spec.shim) {
            await publishDirectory(join(payload, 'libraries'), target.libraries, rollback);
            await publishFile(join(payload, spec.shim.path), target.shim, rollback);
          }
          await publishDirectory(payload, target.dest, rollback);
          await publishFile(display, target.meta, rollback);
          await fsyncDir(job);
          await fsyncDir(target.serverDir);
          await fsyncDir(root);
          await services.coreReceipts.commitCoreInstall({
            instanceId, lockToken: ownerToken, source: spec.source, instanceCore: spec.source,
            gameVersion: spec.gameVersion, loaderVersion: spec.build,
            artifactSha256: seal.sha256, artifactSha1: null, artifactSize: seal.size,
            artifactPathRelative: MANAGED_LOADER_MANIFEST, artifactSourceUrl: spec.installerUrl, operationId,
          });
        } catch (e) {
          try {
            for (const undo of rollback.reverse()) await undo();
            if (target.serverExists) await fsyncDir(target.serverDir);
            await fsyncDir(root);
          } catch {
            preserveStage = true;
            fail('INSTALLER_RECOVERY_REQUIRED', '加载器安装发布不完整，请保留实例目录');
          }
          throw e;
        }
      });
    progress?.({ phase: 'installed', done: 1, total: 1 });
    return { status: 'installed' };
  } finally {
    try { if (!preserveStage) await rm(job, { recursive: true, force: true }); }
    catch {
      try { commitWarning?.({ code: 'INSTALLER_STAGE_CLEANUP_FAILED' }); }
      catch { /* Keep the committed outcome if reporting the warning fails. */ }
    }
  }
}
