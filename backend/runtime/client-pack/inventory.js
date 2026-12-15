import { constants } from 'node:fs';
import { lstat, open, readdir, realpath } from 'node:fs/promises';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { inspectJar } from '../../components/jar.mjs';
import { readEntryBuffer } from '../../imports/zip.mjs';
import { MRPACK_INDEX } from '../../imports/mrpack.mjs';
import { isValidInboxName } from '../../imports/inbox.mjs';
import { artifactPath } from '../../sources/cache.mjs';
import { managedLoaderSpec, MANAGED_LOADER_MANIFEST } from '../managed-loader-spec.js';
import { check, publicFile } from './modrinth.js';

const MiB = 1024 * 1024;
const MOD = /^mods\/[^/\\]+\.jar$/i;
const exactVersion = /^\d{1,4}(?:\.\d{1,5}){1,4}(?:[-+][a-zA-Z0-9.]+)?$/;
const plain = new Set(['vanilla', 'paper', 'purpur', 'folia']);

function stamp(st) {
  return st && [st.dev, st.ino, st.size, st.mode, st.nlink, st.ctimeNs, st.mtimeNs].join(':');
}

async function statOrAbsent(file) {
  try { return await lstat(file, { bigint: true }); }
  catch (error) { if (error.code === 'ENOENT') return null; throw error; }
}

// Keep handles short-lived, but recheck the directory and every consulted
// file after the metadata requests. Never follow an index-supplied jar path.
export function fileChecks(signal) {
  const observed = new Map();
  const inspect = async (file, directory = false) => {
    signal.throwIfAborted();
    const st = await statOrAbsent(file);
    if (observed.has(file)) check(stamp(st) === observed.get(file), 'CHANGED');
    observed.set(file, stamp(st));
    if (st) {
      check((directory ? st.isDirectory() : st.isFile() && st.nlink === 1n) &&
        await realpath(file) === file, 'UNSAFE');
    }
    return st;
  };
  let total = 0;
  const read = async (file, maxBytes, mode) => {
    const st = await inspect(file);
    if (!st) return null;
    const size = Number(st.size);
    total += size;
    check(size > 0 && size <= maxBytes && total <= 4096 * MiB, 'LIMIT');
    const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      check(stamp(await handle.stat({ bigint: true })) === stamp(st), 'CHANGED');
      const buffer = Buffer.allocUnsafe(mode === 'json' ? size : Math.min(size, 128 * 1024));
      const hashes = mode === 'mod' ? ['sha1', 'sha512', 'sha256'] : mode === 'json' ? [] : ['sha256'];
      const digests = hashes.map(algorithm => createHash(algorithm));
      let pos = 0;
      while (pos < size) {
        signal.throwIfAborted();
        const offset = mode === 'json' ? pos : 0;
        const { bytesRead } = await handle.read(buffer, offset, Math.min(size - pos, buffer.length), pos);
        check(bytesRead > 0, 'CHANGED');
        if (digests.length) {
          const chunk = buffer.subarray(0, bytesRead);
          for (const digest of digests) digest.update(chunk);
        }
        pos += bytesRead;
      }
      check(stamp(await handle.stat({ bigint: true })) === stamp(st), 'CHANGED');
      if (mode === 'json') return JSON.parse(buffer.toString('utf8'));
      const result = { size };
      hashes.forEach((algorithm, index) => { result[algorithm] = digests[index].digest('hex'); });
      return result;
    } finally { await handle.close(); }
  };
  return {
    inspect, read,
    bindFiles(mac) {
      for (const entry of observed) mac.update(JSON.stringify(entry));
    },
    async recheck() {
      for (const [file, initial] of observed) {
        signal.throwIfAborted();
        check(stamp(await statOrAbsent(file)) === initial, 'CHANGED');
      }
    },
  };
}

async function originalIndex(dataDir, importInfo, checks, dependencies) {
  const sha = importInfo.archiveSha256;
  check(/^[0-9a-f]{64}$/.test(sha) && importInfo.source.sha256 === sha, 'ORIGINAL');
  const cached = artifactPath(path.join(dataDir, 'cache/artifacts'), sha);
  const name = path.basename(importInfo.source.path ?? '');
  const inbox = path.join(dataDir, 'imports', name);
  const file = await checks.inspect(cached) ? cached :
    isValidInboxName(name) && importInfo.source.path === inbox ? inbox : null;
  check(file, 'ORIGINAL');
  const archive = await checks.read(file, 1024 * MiB, 'archive');
  check(archive?.sha256 === sha, 'ORIGINAL');
  const index = JSON.parse((await readEntryBuffer(file, MRPACK_INDEX)).toString('utf8'));
  await checks.inspect(file);
  check(index.game === 'minecraft' && index.formatVersion === 1 && Array.isArray(index.files) &&
    index.files.length <= 4096 && Object.keys(dependencies).every(key => index.dependencies?.[key] === dependencies[key]) &&
    Object.keys(index.dependencies).every(key => Object.hasOwn(dependencies, key)), 'ORIGINAL');
  return index;
}

async function verifyCore(instance, checks, root) {
  const { core, receipt, mcVersion } = instance;
  if (!receipt) {
    check(!await checks.inspect(path.join(root, 'server/server.jar')) &&
      !await checks.inspect(path.join(root, MANAGED_LOADER_MANIFEST)), 'CORE');
    return;
  }
  const target = core === 'forge' || core === 'neoforge' ? MANAGED_LOADER_MANIFEST : 'server/server.jar';
  check(receipt.instanceCore === core && receipt.gameVersion === mcVersion &&
    receipt.artifactPathRelative === target, 'CORE');
  const actual = await checks.read(path.join(root, target), 512 * MiB, 'core');
  check(actual && actual.sha256 === receipt.artifactSha256 && actual.size === receipt.artifactSize, 'CORE');
}

function loaderFor(instance, receipt) {
  const { core, loaderVersion, loader, mcVersion } = instance;
  check(['fabric', 'forge', 'neoforge'].includes(core) &&
    (!loader || loader === core || core === 'fabric' && loader === 'fabric-loader'), 'LOADER');
  const key = core === 'fabric' ? 'fabric-loader' : core;
  let version = loaderVersion;
  if (receipt) {
    if (core === 'fabric') {
      const match = /^https:\/\/meta\.fabricmc\.net\/v2\/versions\/loader\/([^/]+)\/([^/]+)\/[\d.]+\/server\/jar$/.exec(receipt.artifactSourceUrl);
      check(match && match[1] === mcVersion && (!version || version === 'latest' || version === match[2]), 'LOADER');
      version = match[2];
    } else {
      const spec = managedLoaderSpec(core, mcVersion, version ?? undefined);
      check(spec && (version == null || version === spec.build) && spec.installerUrl === receipt.artifactSourceUrl, 'LOADER');
      version = spec.build;
    }
  }
  check(typeof version === 'string' && exactVersion.test(version) && version.length <= 40, 'LOADER');
  return { key, version };
}

function candidate(row, installed, actual) {
  const source = publicFile(row.downloads?.[0]);
  check(/^[a-f0-9]{40}$/.test(row.hashes?.sha1) && /^[a-f0-9]{128}$/.test(row.hashes?.sha512) &&
    Number.isSafeInteger(row.fileSize) && row.fileSize > 0 && row.fileSize <= 512 * MiB, 'HASH');
  if (installed) check(row.hashes.sha1 === actual.sha1 && row.hashes.sha512 === actual.sha512 &&
    row.fileSize === actual.size, 'HASH');
  return { ...source, installed, client: row.env?.client, server: row.env?.server, sha1: row.hashes.sha1, sha512: row.hashes.sha512, size: row.fileSize };
}

async function record(checks, file, reference) {
  // Missing is different from a corrupt index that happens to contain JSON null.
  if (reference && !await checks.inspect(file)) return null;
  const value = await checks.read(file, 8 * MiB, 'json');
  if (reference) check(value && typeof value === 'object' && !Array.isArray(value), 'CHANGED');
  return value;
}

const alias = rel => rel.normalize('NFKC').toLowerCase().replace(/\.disabled$/, '');

// A renamed disabled component, an imported override or an altered index
// must not turn into an untracked file through the reference-only path.
function protectedMods(info) {
  const reserved = new Set();
  const installed = new Map();
  if (info) {
    check(['mrpack', 'zip', 'directory', 'desktop-directory'].includes(info.source?.kind), 'ORIGINAL');
    check(Array.isArray(info.files) || (info.files === undefined && info.source.kind !== 'zip'), 'ORIGINAL');
    for (const file of info.files ?? []) {
      check(typeof file?.path === 'string', 'ORIGINAL');
      if (!MOD.test(file.path.replace(/\.disabled$/i, ''))) continue;
      reserved.add(alias(file.path));
      if (!MOD.test(file.path)) continue;
      check(!installed.has(file.path), 'DUPLICATE');
      installed.set(file.path, file);
    }
  }
  return { reserved, installed };
}

async function mods(root, index, checks, core, reference, info, discovery) {
  const modsDir = path.join(root, 'mods');
  const names = await checks.inspect(modsDir, true) ? await readdir(modsDir) : [];
  check(names.length <= 4096, 'LIMIT');
  const dir = path.join(root, '.mc-components');
  const indexed = reference && await checks.inspect(dir, true);
  const state = reference && !indexed ? null : await checks.read(path.join(dir, 'index.json'), 8 * MiB, 'json');
  const protectedPaths = reference ? protectedMods(info) : null;
  if (indexed) {
    check(state?.components && typeof state.components === 'object' && !Array.isArray(state.components), 'CHANGED');
    check(Object.keys(state.components).length <= 4096, 'LIMIT');
  }
  const managed = new Map();
  const reservedHashes = discovery ? new Set((info?.files ?? []).map(file => file.sha256)) : null;
  for (const entry of Object.values(state?.components ?? {})) {
    if (reference) {
      check(entry && typeof entry.path === 'string' && typeof entry.kind === 'string', 'CHANGED');
      if (entry.kind === 'mod') {
        check(typeof entry.enabled === 'boolean' && MOD.test(entry.path.replace(/\.disabled$/i, '')), 'CHANGED');
      }
      protectedPaths.reserved.add(alias(entry.path));
      reservedHashes?.add(entry.sha256);
    }
    if (entry.kind !== 'mod' || !entry.enabled) continue;
    check(MOD.test(entry.path) && !managed.has(entry.path), 'CHANGED');
    managed.set(entry.path, entry);
  }
  const originals = new Map();
  for (const row of index?.files ?? []) {
    if (!MOD.test(row.path)) continue;
    check(!originals.has(row.path), 'DUPLICATE');
    const sides = ['unsupported', 'optional', 'required'];
    check(!row.env || sides.includes(row.env.server) && sides.includes(row.env.client), 'SIDE');
    originals.set(row.path, row);
    protectedPaths?.reserved.add(alias(row.path));
    reservedHashes?.add(row.hashes?.sha512);
  }
  const active = new Set();
  const candidates = [];
  for (const name of names.sort()) {
    const rel = 'mods/' + name;
    if (!MOD.test(rel)) {
      const item = await statOrAbsent(path.join(modsDir, name));
      check(item?.isFile() && item.nlink === 1n && !/\.zip$/i.test(name), 'UNSAFE');
      continue;
    }
    check(!name.startsWith('.') && active.size < 512, 'LIMIT');
    active.add(rel);
    const entry = managed.get(rel);
    const original = originals.get(rel);
    const manual = !entry && !original;
    if (manual) {
      check(reference, 'SOURCE');
      check(!protectedPaths.reserved.has(alias(rel)), 'CHANGED');
    } else if (entry) check(entry.source === 'modrinth', 'SOURCE');
    const actual = await checks.read(path.join(modsDir, name), 512 * MiB, 'mod');
    check(actual, 'CHANGED');
    const installed = protectedPaths?.installed.get(rel);
    if (installed) check(installed.size === actual.size && installed.sha256 === actual.sha256, 'CHANGED');
    if (manual) {
      // A second copy of registered (even disabled) content must not be
      // disclosed just because its filename is absent from the indexes.
      if (reservedHashes) {
        check(!reservedHashes.has(actual.sha256) && !reservedHashes.has(actual.sha512), 'DUPLICATE');
        reservedHashes.add(actual.sha512);
      }
      // Only hashes and size stay in this local inventory. A filename is
      // obtained from public metadata only after a unique match.
      candidates.push({ reference: true, installed: true, size: actual.size, sha1: actual.sha1, sha512: actual.sha512 });
    } else if (entry) {
      check(!original, 'DUPLICATE');
      check(entry.sha256 === actual.sha256 && entry.size === actual.size, 'CHANGED');
      const item = candidate({ downloads: [entry.artifact?.url], hashes: actual, fileSize: actual.size }, true, actual);
      check(item.project === entry.project?.id && item.version === entry.artifact?.upstream?.versionId, 'SOURCE');
      candidates.push(item);
    } else {
      check(original.env?.server !== 'unsupported', 'CHANGED');
      candidates.push(candidate({ ...original, env: original.env ?? { client: 'required' } }, true, actual));
    }
    if (core === 'fabric') {
      const descriptor = await inspectJar(path.join(modsDir, name));
      if (reference) await checks.inspect(path.join(modsDir, name));
      check(descriptor.format === 'fabric' && ['server', '*'].includes(descriptor.environment), 'SIDE');
      candidates.at(-1).serverOnly = descriptor.environment === 'server';
    }
  }
  for (const rel of managed.keys()) check(active.has(rel), 'CHANGED');
  if (reference) for (const rel of protectedPaths.installed.keys()) check(active.has(rel), 'CHANGED');
  for (const [rel, row] of originals) {
    if (active.has(rel)) continue;
    check(['optional', 'unsupported'].includes(row.env?.server), 'CHANGED');
    if (row.env?.client !== 'unsupported') candidates.push(candidate(row, false));
  }
  check(candidates.length <= 512, 'LIMIT');
  return candidates;
}

export async function inventory({ services, dataDir, instanceId, signal, referenceVersions, discoveryMac }) {
  const checks = fileChecks(signal);
  const current = () => {
    const instance = services.instances.get(instanceId);
    check(instance && instance.id === instanceId && !instance.deletedAtMs && instance.state !== 'installing', 'CHANGED');
    const receipt = services.coreReceipts?.getActive(instanceId);
    const { core, mcVersion, loader, loaderVersion, rootDir, createdAtMs } = instance;
    return { core, mcVersion, loader, loaderVersion, rootDir, receipt, createdAtMs };
  };
  const instance = current();
  const { receipt, core, mcVersion } = instance;
  check(typeof mcVersion === 'string' && /^\d{1,4}\.\d{1,4}(?:\.\d{1,4})?$/.test(mcVersion), 'VERSION');
  const canonical = await realpath(dataDir);
  const root = path.join(canonical, 'instances', instanceId);
  check(instance.rootDir === path.join(dataDir, 'instances', instanceId) &&
    await checks.inspect(root, true), 'UNSAFE');
  await verifyCore(instance, checks, root);
  const dependencies = { minecraft: mcVersion };
  let candidates = [], imported = false;
  if (plain.has(core)) {
    check(!instance.loader || instance.loader === 'vanilla', 'LOADER');
  } else {
    const loader = loaderFor(instance, receipt);
    dependencies[loader.key] = loader.version;
    const reference = referenceVersions !== undefined || Boolean(discoveryMac);
    const info = await record(checks, path.join(root, '.mc-import.json'), reference);
    imported = info?.source?.kind === 'mrpack';
    const index = imported ? await originalIndex(canonical, info, checks, dependencies) : null;
    candidates = await mods(root, index, checks, core, reference, info, Boolean(discoveryMac));
  }
  if (discoveryMac) {
    discoveryMac.update(JSON.stringify([instanceId, instance, dependencies, candidates]));
    checks.bindFiles(discoveryMac);
  }
  return {
    dependencies, core, imported, configuredOnly: !receipt, candidates,
    async recheck() {
      await checks.recheck();
      check(JSON.stringify(current()) === JSON.stringify(instance), 'CHANGED');
    },
  };
}
