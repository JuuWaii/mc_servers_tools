// Loaded only for a managed Forge-family clone. No installer, cache, provider
// or executable is needed. The active receipt authenticates launch.json.
import fs from 'node:fs';
import { opendir } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { ApiError } from '../core/errors.js';
import { loaderLibraries, serverMappings } from '../sources/loader-library-pins.mjs';
import { MANAGED_LOADER_MANIFEST } from './managed-loader-spec.js';
import { readManagedLoaderManifest, recheckManagedLoaderLaunch, verifyManagedLoaderLaunch } from './managed-loader-launch.js';

const manifestDir = dirname(MANAGED_LOADER_MANIFEST);

function invalid() {
  return new ApiError('CLONE_SOURCE_INVALID', '受管加载器、依赖或启动清单不完整或已变化，请先核对源实例', { status: 409 });
}

// The display cache in the original directory is user-editable. Rebuild it
// from the release pins and seal, without inheriting any settings or history.
function displayMetadata(spec, receipt) {
  return JSON.stringify({
    schemaVersion: 1, source: spec.source, gameVersion: spec.gameVersion,
    loader: { kind: spec.source, version: spec.build }, javaMajor: spec.javaMajor,
    artifact: {
      url: spec.installerUrl, fileName: basename(spec.installerUrl), sha256: spec.installerSha256,
      size: spec.installerSize, upstreamHashes: { sha1: spec.installerSha1 }, license: null,
    },
    artifactSha256: receipt.artifactSha256, artifactSource: spec.source, artifactGameVersion: spec.gameVersion,
    launchPlan: { core: spec.source, manifestRelative: MANAGED_LOADER_MANIFEST, requiresEula: true },
    installedAt: new Date().toISOString(), status: 'installed-not-started',
  }, null, 2) + '\n';
}

export async function planLoaderClone({ source, receipt, signal, inspect, add, dirs }) {
  try {
    await inspect('server', true);
    const { spec, files } = readManagedLoaderManifest(source, receipt);
    // Repeat the installer's independent input checks. Its generated files
    // (e.g. the patched server) are pinned by the receipt-bound manifest.
    const inputs = [{ path: spec.serverJarPath, ...spec.vanilla }, ...loaderLibraries(spec)];
    if (spec.bootstrap === 'modlauncher') inputs.push(serverMappings(spec));
    for (const pin of inputs) {
      const file = files.get(pin.path);
      if (!file || file.size !== pin.size || file.sha256 !== pin.sha256) throw invalid();
    }
    const listed = new Map([[MANAGED_LOADER_MANIFEST, { size: receipt.artifactSize, sha256: receipt.artifactSha256 }]]);
    let bytes = 0;
    for (const file of files.values()) {
      bytes += file.size;
      if (file.size > 256 * 1024 ** 2 || bytes > 2 * 1024 ** 3) throw invalid();
      listed.set(spec.shim ? file.path : join(manifestDir, file.path), file);
    }

    // Inspect only the two sealed subtrees and, for the Forge 26.3 layout,
    // one fixed root-level shim. Never open an unexpected file for copying.
    let entries = 0;
    function includeDir(dir) {
      if (dir === '.' || dirs.has(dir)) return;
      includeDir(dirname(dir));
      dirs.add(dir);
    }
    async function select(rel) {
      const file = listed.get(rel);
      if (!file) throw invalid();
      await add(rel, file.sha256, file.size, true);
      listed.delete(rel);
      includeDir(dirname(rel));
    }
    async function walk(rel, depth = 0) {
      if (depth > 32) throw invalid();
      await inspect(rel, true);
      for await (const entry of await opendir(join(source.rootDir, rel))) {
        signal.throwIfAborted();
        if (++entries > 2048) throw invalid();
        const child = join(rel, entry.name);
        if (entry.isDirectory()) await walk(child, depth + 1);
        else if (entry.isFile()) await select(child);
        else throw invalid();
      }
    }
    await walk(manifestDir);
    if (spec.shim) {
      await walk('libraries');
      await select(spec.shim.path);
    }
    if (listed.size) throw invalid();
    return displayMetadata(spec, receipt);
  } catch {
    signal.throwIfAborted();
    throw invalid();
  }
}

// The streaming copy checked every source digest. Re-open the private
// destination through the actual launcher validator, including its layout,
// implicit classpath, argument pins, link and identity checks.
export async function verifyLoaderClone({ source, receipt, stage, targetId, copied, dirs, files, recheckFiles }) {
  try {
    const allowed = new Set([...dirs, ...files.map(f => f.rel), '.mc-core.json', 'server.properties', 'eula.txt']);
    if (dirs.has('.mc-components')) allowed.add('.mc-components/index.json');
    const parents = new Map();
    // No added root files, scripts, unlisted mods, or pre-populated worlds.
    // The full loader tree and optional root libraries are checked below.
    for (const rel of ['', ...dirs]) {
      if (rel.includes('/') || rel === 'libraries') continue;
      const dir = join(stage, rel);
      const before = fs.lstatSync(dir, { bigint: true });
      if (!before.isDirectory() || fs.realpathSync(dir) !== dir) throw invalid();
      parents.set(dir, before);
      for await (const entry of await opendir(dir)) {
        if (!allowed.has(join(rel, entry.name))) throw invalid();
      }
    }
    const proof = await verifyManagedLoaderLaunch({ ...source, id: targetId, rootDir: stage },
      { ...receipt, instanceId: targetId });
    return {
      ...copied, loaderTargetId: targetId,
      recheck() {
        try {
          for (const [dir, before] of parents) {
            const current = fs.lstatSync(dir, { bigint: true });
            if (current.ino !== before.ino || current.dev !== before.dev || current.ctimeNs !== before.ctimeNs) throw invalid();
          }
          recheckFiles();
          recheckManagedLoaderLaunch(proof);
        } catch { throw invalid(); }
      },
    };
  } catch { throw invalid(); }
}
