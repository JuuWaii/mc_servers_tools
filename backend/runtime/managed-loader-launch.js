import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { ERRORS } from '../core/errors.js';
import { collectGenerationTreeBaseline } from './generation-tree-baseline.js';
import { MANAGED_LOADER_MANIFEST, installedLoaderSpec, managedLoaderSpec } from './managed-loader-spec.js';

const MANIFEST_BYTES = 256 * 1024;
const MAX_FILES = 1500;
const SHA256 = /^[a-f0-9]{64}$/;
const LIBRARY_PATH = /^libraries\/(?:[a-zA-Z0-9_.+\-]+\/)+[a-zA-Z0-9_.+\-]+$/;
const PREFER_IPV6 = '-Djava.net.preferIPv6Addresses=system';
const READ_FLAGS = fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK;

function fail(reason) {
  return ERRORS.CONFLICT('运行时安装目录未通过验证，请核对当前核心收据和已准备的工件', {
    code: 'CORE_LOADER_UNVERIFIED', reason,
  });
}

function sha256(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

function keysMatch(value, fields) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    && Object.keys(value).sort().join() === fields;
}

function safeLibrary(relative) {
  return typeof relative === 'string' && relative.length <= 512 && LIBRARY_PATH.test(relative)
    && !relative.split('/').some(part => part === '.' || part === '..');
}

function sameIdentity(left, right) {
  return left.dev === right.dev && left.ino === right.ino && left.mode === right.mode
    && left.nlink === right.nlink && left.size === right.size && left.mtimeMs === right.mtimeMs && left.ctimeMs === right.ctimeMs;
}

function readPinnedFile(file, size, expected, maxBytes) {
  if (!Number.isSafeInteger(size) || size <= 0 || size > maxBytes) throw fail('INPUT_SIZE');
  const fd = fs.openSync(file, READ_FLAGS);
  try {
    const before = fs.fstatSync(fd);
    if (!before.isFile() || before.nlink !== 1 || before.size !== size) throw fail('INPUT_IDENTITY');
    const bytes = Buffer.alloc(size);
    for (let offset = 0; offset < size;) {
      const count = fs.readSync(fd, bytes, offset, size - offset, offset);
      if (count === 0) throw fail('INPUT_CHANGED');
      offset += count;
    }
    const after = fs.fstatSync(fd);
    if (!sameIdentity(before, after) || sha256(bytes) !== expected) throw fail('INPUT_CHANGED');
    return bytes;
  } finally { fs.closeSync(fd); }
}

function readManifest(bytes, receipt) {
  const value = JSON.parse(bytes.toString('utf8'));
  if (!keysMatch(value, 'argsFile,files,gameVersion,javaMajor,loaderVersion,schemaVersion,source')
      || typeof value.loaderVersion !== 'string' || value.schemaVersion !== 1
      || value.source !== receipt.provider || value.gameVersion !== receipt.gameVersion) throw fail('MANIFEST_SCHEMA');
  const spec = managedLoaderSpec(value.source, value.gameVersion, value.loaderVersion);
  if (!spec || value.loaderVersion !== spec.build || value.argsFile !== spec.argsFile || value.javaMajor !== spec.javaMajor
      || !Array.isArray(value.files) || value.files.length === 0 || value.files.length > MAX_FILES) throw fail('MANIFEST_VERSION');
  const files = new Map();
  let previous = '';
  for (const item of value.files) {
    if (!keysMatch(item, 'path,sha256,size') || (!safeLibrary(item.path) && !(spec.shim && item.path === spec.shim.path))
        || item.path <= previous || !SHA256.test(item.sha256) || !Number.isSafeInteger(item.size) || item.size < 0) throw fail('MANIFEST_FILES');
    files.set(item.path, item);
    previous = item.path;
  }
  if (files.get(spec.argsFile)?.sha256 !== spec.argsSha256
      || (spec.shim && files.get(spec.shim.path)?.sha256 !== spec.shim.sha256)) throw fail('UPSTREAM_LAUNCHER_MISMATCH');
  return { spec, files };
}

function modLauncherArguments(root, spec, files, fields) {
  // The exact upstream file was pinned before parsing. Extract just the two
  // ordered lists of library paths. No argument file or script reaches Java.
  const forge = spec.source === 'forge';
  const modules = fields[1].split(':');
  const flags = [
    '--add-modules', 'ALL-MODULE-PATH',
    '--add-opens', 'java.base/java.util.jar=cpw.mods.securejarhandler',
    '--add-opens', 'java.base/java.lang.invoke=cpw.mods.securejarhandler',
    '--add-exports', 'java.base/sun.security.util=cpw.mods.securejarhandler',
    '--add-exports', 'jdk.naming.dns/com.sun.jndi.dns=java.naming',
    PREFER_IPV6, '-DignoreList=' + modules.map(file => path.basename(file)).join(','),
    ...(forge ? [] : ['-Dfml.pluginLayerLibraries=', '-Dfml.gameLayerLibraries=']),
  ];
  const mapping = forge ? '20230612.114412' : '20240808.144430';
  const main = [
    'cpw.mods.bootstraplauncher.BootstrapLauncher', '--launchTarget', 'forgeserver',
    ...(forge ? ['--fml.forgeVersion', spec.build, '--fml.mcVersion', spec.gameVersion,
      '--fml.forgeGroup', 'net.minecraftforge', '--fml.mcpVersion', mapping]
      : ['--fml.neoForgeVersion', spec.build, '--fml.fmlVersion', '4.0.45',
        '--fml.mcVersion', spec.gameVersion, '--fml.neoFormVersion', mapping]),
  ];
  const legacy = '-DlegacyClassPath=';
  const classPath = fields[flags.length + 3];
  const prefix = ['-p', fields[1], ...flags, '-DlibraryDirectory=libraries'];
  if (fields.length !== prefix.length + 1 + main.length || !classPath?.startsWith(legacy) ||
      prefix.some((value, i) => fields[i] !== value) ||
      main.some((value, i) => fields[prefix.length + 1 + i] !== value)) throw fail('ARGFILE_LAYOUT');
  const entries = classPath.slice(legacy.length).split(':');

  // FML resolves these additional artifacts by Maven coordinate under
  // libraryDirectory, even though they are not listed on the module path.
  const release = forge ? spec.gameVersion + '-' + spec.build : spec.build;
  const base = path.dirname(spec.argsFile) + '/' + spec.source + '-' + release;
  const mc = spec.gameVersion + '-' + mapping;
  const implicit = [base + '-server.jar', base + '-universal.jar',
    'libraries/net/minecraft/server/' + mc + '/server-' + mc + '-extra.jar'];
  if (forge) {
    for (const id of ['fmlcore', 'javafmllanguage', 'lowcodelanguage', 'mclanguage']) {
      implicit.push('libraries/net/minecraftforge/' + id + '/' + release + '/' + id + '-' + release + '.jar');
    }
  }
  if (root.includes(path.delimiter) || /[\x00-\x1f\x7f]/.test(root) ||
      ![...modules, ...entries, ...implicit].every(file =>
        safeLibrary(file) && file.endsWith('.jar') && files.get(file)?.size > 0)) throw fail('CLASSPATH_UNVERIFIED');
  const absolute = files => files.map(file => path.join(root, file)).join(path.delimiter);
  // Keep the instance as cwd for worlds, mods and EULA. The explicit JVM
  // classpath also prevents an implicit "." lookup in that writable folder.
  return ['-p', absolute(modules), ...flags, '-DlibraryDirectory=' + path.join(root, 'libraries'),
    legacy + absolute(entries), '-classpath', path.join(root, modules[0]), ...main, 'nogui'];
}

function buildArguments(root, spec, files) {
  if (spec.shim) {
    return [PREFER_IPV6, '-XX:+UseCompactObjectHeaders', '-XX:StackShadowPages=32',
      '-jar', path.join(root, spec.shim.path), 'nogui'];
  }
  const argsFile = files.get(spec.argsFile);
  const bytes = readPinnedFile(path.join(root, spec.argsFile), argsFile.size, spec.argsSha256, 16 * 1024);
  const fields = bytes.toString('utf8').trim().split(/\s+/);
  if (spec.bootstrap === 'modlauncher') return modLauncherArguments(root, spec, files, fields);
  if (fields.length !== 15 || fields[6] !== '-classpath') throw fail('ARGFILE_LAYOUT');
  const entries = fields[7].split(':');
  if (root.includes(path.delimiter) || !entries.every(entry => safeLibrary(entry) && files.has(entry) && entry.endsWith('.jar'))) {
    throw fail('CLASSPATH_UNVERIFIED');
  }
  return [
    '--add-opens', 'java.base/java.lang.invoke=ALL-UNNAMED',
    '--add-exports', 'jdk.naming.dns/com.sun.jndi.dns=java.naming',
    PREFER_IPV6, '-DlibraryDirectory=' + path.join(root, 'libraries'),
    '-classpath', entries.map(entry => path.join(root, entry)).join(path.delimiter),
    'net.neoforged.fml.startup.Server', '--fml.neoForgeVersion', spec.build, '--fml.mcVersion', spec.gameVersion,
    '--fml.neoFormVersion', '1', 'nogui',
  ];
}

async function inspectTree(root) {
  const rootIdentity = fs.lstatSync(root);
  const baseline = await collectGenerationTreeBaseline({ root, label: 'managed loader' });
  if (!sameIdentity(rootIdentity, fs.lstatSync(root))) throw fail('ROOT_CHANGED');
  return { root, rootIdentity, entries: baseline.entries };
}

// Reading the receipt-bound inventory is sufficient to select the files to
// stage for a clone. It is NOT a launch proof until the actual bytes are checked.
export function readManagedLoaderManifest(instance, receipt) {
  if (receipt.artifactPathRelative !== MANAGED_LOADER_MANIFEST) throw fail('RECEIPT_LAYOUT');
  const manifest = path.join(instance.rootDir, MANAGED_LOADER_MANIFEST);
  const manifestRoot = path.dirname(manifest);
  if (fs.realpathSync(manifestRoot) !== manifestRoot) throw fail('ROOT_UNSAFE');
  const bytes = readPinnedFile(manifest, receipt.artifactSize, receipt.artifactSha256, MANIFEST_BYTES);
  const { spec, files } = readManifest(bytes, receipt);
  if (installedLoaderSpec(instance, receipt) !== spec) throw fail('INSTANCE_LOADER_CHANGED');
  return { spec, files, manifestRoot };
}

export async function verifyManagedLoaderLaunch(instance, receipt) {
  try {
    const { spec, files, manifestRoot } = readManagedLoaderManifest(instance, receipt);
    const manifestTree = await inspectTree(manifestRoot);
    const trees = [manifestTree];
    let shim = null;
    const actual = manifestTree.entries.filter(entry => entry.type === 'file');
    const runtimeRoot = spec.shim ? instance.rootDir : manifestRoot;
    if (spec.shim) {
      // The official Forge bootstrap shim loads its libraries relative to the
      // working directory. Both the shim and that directory are instance owned.
      if (actual.length !== 1 || actual[0].rel !== 'launch.json') throw fail('INVENTORY_CHANGED');
      const libraries = await inspectTree(path.join(runtimeRoot, 'libraries'));
      trees.push(libraries);
      for (const entry of libraries.entries) {
        if (entry.type === 'file') actual.push({ ...entry, rel: 'libraries/' + entry.rel });
      }
      const file = path.join(runtimeRoot, spec.shim.path);
      const expected = files.get(spec.shim.path);
      const identity = fs.lstatSync(file);
      readPinnedFile(file, expected.size, spec.shim.sha256, 16 * 1024 * 1024);
      shim = { file, identity };
      actual.push({ rel: spec.shim.path, sha256: spec.shim.sha256, size: identity.size });
    }
    if (actual.length !== files.size + 1) throw fail('INVENTORY_CHANGED');
    for (const item of actual) {
      const expected = item.rel === 'launch.json'
        ? { sha256: receipt.artifactSha256, size: receipt.artifactSize } : files.get(item.rel);
      if (!expected || item.sha256 !== expected.sha256 || item.size !== expected.size) throw fail('INVENTORY_CHANGED');
    }
    const argv = buildArguments(runtimeRoot, spec, files);
    const proof = { trees, shim, argv, javaMajor: spec.javaMajor };
    recheckManagedLoaderLaunch(proof);
    return proof;
  } catch (error) {
    if (error?.details?.code === 'CORE_LOADER_UNVERIFIED') throw error;
    throw fail('LOADER_FILES_UNAVAILABLE');
  }
}

export function recheckManagedLoaderLaunch({ trees, shim }) {
  try {
    for (const { root, rootIdentity, entries } of trees) {
      if (fs.realpathSync(root) !== root || !sameIdentity(rootIdentity, fs.lstatSync(root))) throw fail('ROOT_CHANGED');
      for (const entry of entries) {
        if (!sameIdentity(entry, fs.lstatSync(path.join(root, entry.rel)))) throw fail('INVENTORY_CHANGED');
      }
    }
    if (shim && !sameIdentity(shim.identity, fs.lstatSync(shim.file))) throw fail('SHIM_CHANGED');
  } catch (error) {
    if (error?.details?.code === 'CORE_LOADER_UNVERIFIED') throw error;
    throw fail('LOADER_FILES_UNAVAILABLE');
  }
}

export function assertManagedLoaderJava(db, binding, javaMajor) {
  const runtime = db.prepare('SELECT major,state,real_path,version_text,vendor,arch,verified_at_ms FROM runtime_java WHERE id=?').get(binding.runtimeId);
  let executableIsCanonical = false;
  try {
    const file = fs.lstatSync(binding.resolvedAbsPath);
    executableIsCanonical = file.isFile() && (file.mode & 0o111) !== 0
      && fs.realpathSync(binding.resolvedAbsPath) === binding.resolvedAbsPath;
  } catch { /* Missing or unsafe executable. */ }
  if (!runtime || runtime.state !== 'active' || !runtime.verified_at_ms || runtime.major !== javaMajor
      || runtime.real_path !== binding.resolvedAbsPath || runtime.version_text !== binding.resolvedVersion
      || runtime.vendor !== binding.resolvedVendor || runtime.arch !== binding.resolvedArch || !executableIsCanonical) {
    throw ERRORS.CONFLICT('此核心需要已经登记、验证并绑定的 Java ' + javaMajor, { code: 'JAVA_VERSION_MAJOR_MISMATCH' });
  }
}
