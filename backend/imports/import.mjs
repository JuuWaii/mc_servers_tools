/**
 * Transactional .mrpack import.
 *
 * Flow (docs/SOURCES_LICENSES.md §3.2):
 *   plan (inspectMrpack) -> explicit confirmation -> staging downloads ->
 *   hash/size verification -> overrides extraction (base then server) ->
 *   atomic rename staging -> instance dir. Any failure/cancel removes staging
 *   and never touches an existing instance.
 *
 * The pack's eula.txt is recorded and excluded; staging gets a fresh eula=false. Launch
 * gating is the runtime's job after the user accepts the Minecraft EULA.
 */

import { initializeEulaFile } from "../runtime/eula-consent.js";
import { createHash, randomUUID } from "node:crypto";
import { constants, createReadStream } from "node:fs";
import { lstat, mkdir, open, readdir, realpath, rename, stat } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";

import { downloadWithRetries } from "../sources/verified-transfer.mjs";
import { transferFor } from "../sources/transfer-center.mjs";
import { selectedPackFiles, packTitle } from "./pack-selection.mjs";
import { PackConnections, smallFileUrl } from "../sources/loader-connections.mjs";
import { managedServerProperties } from "../runtime/managed-server-properties.js";
import {
  assertDiskSpace,
  extractEntryToFile,
  isPathInside,
  listEntries,
  normaliseEntryPath,
  readEntryBuffer,
} from "./zip.mjs";
import {
  copyFileDurable, fsyncDir, fsyncTree, removeTreeReporting, writeFileDurable,
} from "./durable.mjs";
import { classifyReservedPath, normalizeManagedPath, reservedWarning } from "./reserved.mjs";

export const IMPORT_META_NAME = ".mc-import.json";
const MODRINTH_HOSTS = ["cdn.modrinth.com"];
const EULA_FILE = "eula.txt";

export class ImportError extends Error {
  constructor(code, message, detail = undefined) {
    super(message);
    this.name = "ImportError";
    this.code = code;
    this.detail = detail;
  }
}

async function stageManagedProperties(staging, port, finalFiles) {
  const name = "server.properties";
  for (const file of finalFiles.keys()) {
    if (file.toLowerCase() === name && file !== name) {
      throw new ImportError("SERVER_PROPERTIES_UNSAFE", "marketplace server.properties must use its canonical name");
    }
  }
  const staged = join(staging, name);
  const original = finalFiles.get(name);
  let text = "";
  if (original) {
    const handle = await open(staged, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const info = await handle.stat();
      if (!info.isFile() || info.nlink !== 1 || info.size > 1024 * 1024) {
        throw new ImportError("SERVER_PROPERTIES_UNSAFE", "marketplace server.properties cannot be read safely");
      }
      text = (await handle.readFile()).toString("latin1");
    } finally {
      await handle.close();
    }
  }
  const prepared = join(staging, `.mc-properties-${randomUUID()}`);
  await writeFileDurable(prepared, Buffer.from(managedServerProperties(port, text), "latin1"), { mode: 0o600 });
  // With no source file, reject an unexpected target (including a root directory).
  if (!original && await exists(staged)) throw new ImportError("SERVER_PROPERTIES_UNSAFE", "unexpected marketplace server.properties");
  await rename(prepared, staged);
  const hash = await hashActual(staged);
  if (original) finalFiles.set(name, { path: name, ...hash });
  return { path: name, sha256: hash.sha256, sourceSha256: original?.sha256 ?? null, port };
}

async function hashActual(path, signal) {
  const sha1 = createHash("sha1");
  const sha256 = createHash("sha256");
  const sha512 = createHash("sha512");
  let size = 0;
  for await (const chunk of createReadStream(path, { flags: constants.O_RDONLY | constants.O_NOFOLLOW, signal })) {
    size += chunk.length;
    sha1.update(chunk); sha256.update(chunk); sha512.update(chunk);
  }
  return { size, sha1: sha1.digest("hex"), sha256: sha256.digest("hex"), sha512: sha512.digest("hex") };
}

async function exists(path) {
  try {
    await stat(path);
    return true;
  } catch (e) {
    if (e.code === "ENOENT") return false;
    throw e;
  }
}

function pickUrl(file) {
  if (!Array.isArray(file.downloads) || file.downloads.length === 0) {
    throw new ImportError("DOWNLOAD_MISSING", `${file.path}: no download URL`);
  }
  return file.downloads[0];
}

// All writers target the same private staging tree. Reject file/file and
// file/directory aliases before launching either writer, including on macOS.
function checkTargets(files) {
  const targets = new Set([".source.mrpack"]);
  for (const { path } of files) {
    if (normaliseEntryPath(path) !== path || classifyReservedPath(path)) {
      throw new ImportError("ARCHIVE_UNSAFE_PATH", "整合包下载路径无效");
    }
    const key = normalizeManagedPath(path);
    if (targets.has(key)) throw new ImportError("MRPACK_DUPLICATE_PATH", "整合包存在重复的下载路径");
    targets.add(key);
  }
  for (const key of targets) {
    for (let i = key.indexOf("/"); i !== -1; i = key.indexOf("/", i + 1)) {
      if (targets.has(key.slice(0, i))) throw new ImportError("MRPACK_DUPLICATE_PATH", "整合包文件与目录重名");
    }
  }
}

function smallMod(file) {
  return typeof file.sha1 === "string" && /^[0-9a-f]{40}$/.test(file.sha1) && smallFileUrl(file);
}

/**
 * @param {object} opts
 * @param {object} opts.plan      result of inspectMrpack()
 * @param {string} opts.dataDir   e.g. <data>
 * @param {string} opts.instanceId
 * @param {boolean} opts.confirmed explicit user confirmation
 * @param {AbortSignal} [opts.signal]
 * @param {Set<string>} [opts.includeOptional] optional file paths to install
 * @param {Function} [opts.downloadImpl] injection for tests
 */
export async function importMrpack({
  plan,
  dataDir,
  instancesRoot: instancesRootOpt,
  instanceId,
  confirmed = false,
  signal = undefined,
  includeOptional = new Set(),
  onProgress = undefined,
  downloadImpl,
  limits = {},
  allowExistingEmptyRoot = false,
  fsyncDirImpl = fsyncDir,
  managedPort = undefined,
  reserveTarget = undefined,
} = {}) {
  if (managedPort !== undefined && (!Number.isInteger(managedPort) || managedPort < 30000 || managedPort > 65535)) {
    throw new ImportError("INSTANCE_PORT_INVALID", "managed import requires an allocated game port");
  }
  if (!plan || plan.format !== "modrinth-mrpack") {
    throw new ImportError("IMPORT_PLAN_INVALID", "a modrinth-mrpack plan is required");
  }
  if (plan.blockers?.length) {
    throw new ImportError("IMPORT_BLOCKED", "plan has blockers", { blockers: plan.blockers });
  }
  if (plan.sourceBoundary?.format !== "modrinth-mrpack" || plan.sourceBoundary?.noCrossSourceMerge !== true) {
    throw new ImportError("IMPORT_PLAN_INVALID", "plan sourceBoundary must be modrinth-mrpack/noCrossSourceMerge");
  }
  if (plan.status && plan.status !== "ready-for-confirmation") {
    throw new ImportError("IMPORT_PLAN_NOT_READY", `plan status is ${plan.status}`);
  }
  if (!/^[0-9a-f]{64}$/i.test(String(plan.archive?.sha256 || ""))) {
    throw new ImportError("IMPORT_PLAN_INVALID", "plan archive sha256 missing/invalid");
  }
  if (!confirmed) {
    throw new ImportError(
      "IMPORT_CONFIRMATION_REQUIRED",
      "import requires explicit user confirmation (including EULA warnings)"
    );
  }
  const validId = id => typeof id === "string" && !!id && !/[\\/\u0000]/.test(id) && !id.startsWith(".");
  if (reserveTarget ? (instanceId !== undefined || managedPort !== undefined || allowExistingEmptyRoot) : !validId(instanceId)) {
    throw new ImportError("INSTANCE_ID_INVALID", "invalid instance destination");
  }
  const archive = resolve(plan.archive.path);
  const instancesRoot = instancesRootOpt
    ? resolve(instancesRootOpt)
    : join(resolve(dataDir), "instances");
  const stagingRoot = join(instancesRoot, ".staging");
  const opId = randomUUID();
  const staging = join(stagingRoot, opId);
  let instanceDir = reserveTarget ? null : join(instancesRoot, instanceId);
  let existingEmpty = false;
  if (instanceDir && await exists(instanceDir)) {
    if (!allowExistingEmptyRoot) {
      throw new ImportError("INSTANCE_EXISTS", `instance dir already exists: ${instanceDir}`);
    }
    const entries = await readdir(instanceDir, { withFileTypes: true });
    if (entries.some((e) => !e.isDirectory())) {
      throw new ImportError("INSTANCE_NOT_EMPTY", `instance dir is not empty: ${instanceDir}`);
    }
    existingEmpty = true;
  }
  if (reserveTarget) {
    const parent = await realpath(dirname(instancesRoot));
    for (const dir of [instancesRoot, stagingRoot]) {
      await mkdir(dir, { mode: 0o700 }).catch(e => { if (e.code !== "EEXIST") throw e; });
      const expected = dir === instancesRoot ? join(parent, "instances") : join(parent, "instances", ".staging");
      if (!(await lstat(dir)).isDirectory() || await realpath(dir) !== expected) {
        throw new ImportError("INSTANCE_ROOT_INVALID", "import staging must be a managed directory");
      }
    }
    await mkdir(staging, { mode: 0o700 });
  } else {
    await mkdir(staging, { recursive: true });
  }
  const privateArchive = join(staging, ".source.mrpack");
  let copiedArchive;
  try {
    await assertDiskSpace(instancesRoot, plan.estimated?.diskRequired || 0);
    copiedArchive = await copyFileDurable(archive, privateArchive);
    if (copiedArchive.sha256 !== String(plan.archive.sha256).toLowerCase() ||
        (plan.archive.size != null && copiedArchive.size !== Number(plan.archive.size))) {
      throw new ImportError("ARCHIVE_CHANGED", "archive differs from inspected sha/size");
    }
  } catch (e) {
    const cleanup = await removeTreeReporting(staging);
    if (!cleanup.ok) {
      e.cleanupWarning = { code: cleanup.code || "CLEANUP_FAILED", residual: true };
      e.detail = { ...(e.detail && typeof e.detail === "object" ? e.detail : {}), cleanupWarning: e.cleanupWarning };
    }
    throw e;
  }

  const installedFiles = [];
  let eulaState = {
    found: !!plan.overrides?.eulaFile,
    value: plan.overrides?.eulaValue ?? null,
    adopted: false,
    action: plan.overrides?.eulaFile ? "not-copied" : "absent",
  };
  try {
    const files = selectedPackFiles(plan, includeOptional);
    checkTargets(files);
    // Each lane reuses its own pinned TLS agent. Sharing a serial agent
    // across live requests would retire a sibling's socket on DNS rotation.
    const pools = [];
    const task = transferFor(signal);
    let completed = 0;
    try {
      task?.beginPack(files, packTitle(plan));
      const visit = async (i, lane) => {
        if (signal?.aborted) throw new ImportError("CANCELED", "import canceled");
        const file = files[i];
        const dest = join(staging, file.path);
        if (!isPathInside(staging, dest) || dest === staging) {
          throw new ImportError("ARCHIVE_UNSAFE_PATH", `path escapes staging: ${file.path}`);
        }
        await mkdir(dirname(dest), { recursive: true });
        const fileTotalBytes = file.size ?? undefined;
        let last = 0;
        let lastAttempt = 1;
        let reportedAt = Date.now();
        const report = (bytes, attempt) => {
          last = bytes;
          lastAttempt = attempt;
          reportedAt = Date.now();
          if (lane && task.window.primary() !== lane) return;
          onProgress?.({ phase: "download", done: completed, total: files.length, bytes, fileTotalBytes, attempt });
        };
        report(0, 1);
        const url = pickUrl(file);
        const reuse = task?.center.packCache?.wrap(file, lane ?? task, staging, plan.estimated?.diskRequired, downloadImpl);
        const pool = downloadImpl ? null : (pools[lane?.lane ?? 0] ??= new PackConnections(files));
        const request = pool?.requestFor(file);
        const result = await downloadWithRetries(url, {
          dest, downloadImpl: reuse ?? downloadImpl, adaptive: true, idleTimeoutMs: 60_000,
          requestImpl: lane ? (address, options) => lane.request(request, address, options) : request,
          allowedHosts: MODRINTH_HOSTS,
          hashes: { sha1: file.sha1, sha512: file.sha512 },
          size: fileTotalBytes, signal: lane?.local ?? signal,
          onProgress: (bytes, _total, attempt) => {
            if (!last || attempt !== lastAttempt || bytes < last || bytes - last >= 1024 * 1024 ||
                Date.now() - reportedAt >= 2000 || bytes === fileTotalBytes) report(bytes, attempt);
          },
        }, lane);
        if (lane) lane.status = "verifying";
        const actual = await hashActual(dest, signal);
        if (signal?.aborted) throw new ImportError("CANCELED", "import canceled");
        if ((lane || (reuse && result.reused)) && (actual.size !== file.size || actual.sha1 !== file.sha1 ||
            actual.sha512 !== file.sha512)) {
          throw new ImportError("HASH_MISMATCH", "整合包文件在校验后发生变化");
        }
        installedFiles[i] = { path: file.path, ...actual };
        task?.verifyPackFile(actual.size, Boolean(reuse && result.reused), lane);
        completed++;
        const main = task?.window?.primary();
        onProgress?.({ phase: "download", done: completed, total: files.length, bytes: main?.bytes ?? 0,
          fileTotalBytes: main?.total, attempt: main?.attempt });
      };
      for (let i = 0; i < files.length;) {
        let end = i;
        if (!downloadImpl && task?.op.kind === "import.commit" && task.center.parallelism > 1) {
          while (end < files.length && smallMod(files[end])) end++;
        }
        if (end - i >= 2) {
          await task.runSmallFiles(files, i, end, visit);
          i = end;
        } else await visit(i++);
      }
    } finally {
      task?.endPack();
      for (const pool of pools) pool?.close();
    }

    // Overrides: base first, then server-overrides (later wins). client-overrides is ignored.
    const listed = await listEntries(privateArchive, limits);
    const overrideFiles = new Map();
    const excluded = [...(plan.excluded || [])];
    for (const layer of ["overrides/", "server-overrides/"]) {
      for (const { entry, path } of listed.entries) {
        if (!path.startsWith(layer)) continue;
        const rel = path.slice(layer.length);
        if (!rel) continue;
        const reserved = classifyReservedPath(rel);
        if (reserved) {
          excluded.push({ path: rel, size: entry.uncompressedSize, reason: reserved.reason });
          plan.warnings = [...(plan.warnings || []), reservedWarning(reserved, rel)];
          continue;
        }
        const base = basename(rel).toLowerCase();
        if (base === EULA_FILE) {
          let value = plan.overrides?.eulaValue ?? eulaState.value;
          try {
            const text = (await readEntryBuffer(privateArchive, entry.fileName, 8192)).toString("utf8");
            for (const line of text.split(/\r?\n/)) {
              const t = line.trim();
              if (t.startsWith("#") || !t.includes("=")) continue;
              const [k, ...rest] = t.split("=");
              if (k.trim().toLowerCase() === "eula") value = rest.join("=").trim().toLowerCase();
            }
          } catch {}
          eulaState = { found: true, value, adopted: false, action: "not-copied" };
          continue; // never write eula.txt from a pack
        }
        if (signal?.aborted) throw new ImportError("CANCELED", "import canceled");
        const dest = join(staging, rel);
        if (!isPathInside(staging, dest)) {
          throw new ImportError("ARCHIVE_UNSAFE_PATH", `override escapes staging: ${rel}`);
        }
        onProgress?.({ phase: "overrides" });
        const out = await extractEntryToFile(privateArchive, entry.fileName, staging, rel, { signal, limits });
        overrideFiles.set(rel, { path: rel, size: out.size, sha1: out.sha1, sha256: out.sha256, sha512: out.sha512 });
      }
    }
    const archiveCleanup = await removeTreeReporting(privateArchive);
    if (!archiveCleanup.ok) {
      throw new ImportError("ARCHIVE_CLEANUP_FAILED", "could not remove private archive copy", {
        cleanupWarning: { code: archiveCleanup.code || "CLEANUP_FAILED", residual: true },
      });
    }
    const finalFiles = new Map();
    for (const f of installedFiles) finalFiles.set(f.path, f);
    for (const [path, f] of overrideFiles) finalFiles.set(path, f);
    if (reserveTarget) {
      signal?.throwIfAborted();
      const picked = await reserveTarget();
      if (!validId(picked?.instanceId) || resolve(picked.rootDir) !== join(instancesRoot, picked.instanceId)) {
        throw new ImportError("INSTANCE_ROOT_INVALID", "runtime did not return the reserved instance root");
      }
      instanceDir = join(instancesRoot, picked.instanceId);
      if (await exists(instanceDir)) throw new ImportError("INSTANCE_EXISTS", "instance already exists");
      managedPort = picked.managedPort;
      if (managedPort !== undefined && (!Number.isInteger(managedPort) || managedPort < 30000 || managedPort > 65535)) {
        throw new ImportError("INSTANCE_PORT_INVALID", "managed import requires an allocated game port");
      }
    }
    const launchProperties = managedPort === undefined ? null : await stageManagedProperties(staging, managedPort, finalFiles);
    const actualFiles = [...finalFiles.values()].sort((a, b) => a.path.localeCompare(b.path));
    const manifest = {
      files: actualFiles,
      excluded,
      archiveSha256: plan.archive.sha256,
      overrides: plan.overrides || null,
    };
    const manifestSha256 = createHash("sha256").update(JSON.stringify(manifest)).digest("hex");
    const meta = {
      schemaVersion: 2,
      opId,
      importedAt: new Date().toISOString(),
      source: { kind: "mrpack", path: archive, sha256: plan.archive.sha256, size: plan.archive.size },
      name: plan.name || null,
      versionId: plan.versionId || null,
      game: plan.game || {},
      loader: plan.loader || {},
      files: actualFiles,
      excluded,
      manifestSha256,
      archiveSha256: plan.archive.sha256,
      overrides: {
        base: plan.overrides?.base?.length || 0,
        server: plan.overrides?.server?.length || 0,
        clientIgnored: plan.overrides?.clientIgnored?.length || 0,
      },
      eula: eulaState,
      warnings: plan.warnings || [],
      trust: plan.trust || "manual-unverified",
      ...(launchProperties ? { launchProperties } : {}),
    };
    await writeFileDurable(join(staging, IMPORT_META_NAME), JSON.stringify(meta, null, 2) + "\n", {
      mode: 0o644,
    });
    initializeEulaFile(staging);
    await fsyncTree(staging);
    if (signal?.aborted) throw new ImportError("CANCELED", "import canceled");

    // Atomic commit on the same filesystem; if runtime already created an empty
    // skeleton root, swap it aside and restore it if the rename fails.
    if (existingEmpty) {
      const backup = `${instanceDir}.preimport-${opId}`;
      await rename(instanceDir, backup);
      try {
        await rename(staging, instanceDir);
      } catch (e) {
        await rename(backup, instanceDir).catch(() => {});
        throw e;
      }
      const backupCleanup = await removeTreeReporting(backup);
      if (!backupCleanup.ok) {
        // The committed instance is valid; record residual cleanup without failing it.
        meta.cleanupWarning = { code: backupCleanup.code || "CLEANUP_FAILED", residual: true };
      }
    } else {
      await rename(staging, instanceDir);
    }
    try {
      await fsyncDirImpl(instancesRoot);
    } catch {
      meta.durabilityWarning = { code: "DIR_FSYNC_FAILED" };
    }
    return {
      ok: true,
      opId,
      instanceDir,
      installedFiles: actualFiles,
      eula: eulaState,
      warnings: plan.warnings || [],
      meta,
    };
  } catch (e) {
    const cleanup = await removeTreeReporting(staging);
    if (!cleanup.ok) {
      e.cleanupWarning = { code: cleanup.code || "CLEANUP_FAILED", residual: true };
      e.detail = { ...(e.detail && typeof e.detail === "object" ? e.detail : {}), cleanupWarning: e.cleanupWarning };
    }
    throw e;
  }
}
