/**
 * Generic server ZIP (no mrpack index) preflight/import.
 *
 * This is intentionally a distinct source format from mrpack/directory: it only
 * accepts a plain archive with server files, never merges overrides from another
 * source, and never executes scripts/JARs.
 */

import { initializeEulaFile } from "../runtime/eula-consent.js";
import { createHash } from "node:crypto";
import { lstat, mkdir, mkdtemp, realpath, rename, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";

import { inspectJar } from "../components/jar.mjs";
import { hashFile } from "../sources/cache.mjs";
import {
  assertDiskSpace, extractEntryToFile, isPathInside, listEntries, readEntryBuffer,
} from "./zip.mjs";
import { classifyReservedPath, reservedWarning } from "./reserved.mjs";
import {
  assertRegularFile, copyFileDurable, fsyncDir, fsyncTree, isUuid,
  removeTreeReporting, writeFileDurable,
} from "./durable.mjs";

const EXECUTABLE_SUFFIXES = [".sh", ".command", ".bat", ".cmd", ".ps1", ".exe", ".dylib", ".so"];

export class ServerZipError extends Error {
  constructor(code, message, detail = undefined) {
    super(message);
    this.name = "ServerZipError";
    this.code = code;
    this.detail = detail;
  }
}

async function inspectJarFromEntry(archive, entry, root) {
  const tmpRoot = await mkdtemp(join(root, "jar-meta-"));
  const rel = `probe/${basename(entry.path)}`;
  try {
    await extractEntryToFile(archive, entry.entry.fileName, tmpRoot, rel);
    return await inspectJar(join(tmpRoot, rel));
  } finally {
    await rm(tmpRoot, { recursive: true, force: true }).catch(() => {});
  }
}

export async function inspectServerZip(file, { limits = {} } = {}) {
  const st = await stat(file);
  const archiveSha256 = await hashFile(file);
  const plan = {
    format: "server-zip",
    generatedAt: new Date().toISOString(),
    source: { kind: "zip", path: file, format: "server-zip" },
    sourceBoundary: {
      format: "server-zip",
      archiveSha256,
      noCrossSourceMerge: true,
      instanceScoped: true,
    },
    trust: "manual-unverified",
    archive: { path: file, size: st.size, sha256: archiveSha256 },
    game: {},
    loader: {},
    metadata: {
      minecraftVersion: { value: null, source: null, confidence: "unknown" },
      loader: { value: null, source: null, confidence: "unknown" },
      componentKinds: { mods: 0, plugins: 0 },
    },
    files: [],
    excluded: [],
    skipped: [],
    overrides: { base: [], server: [], clientIgnored: [], eulaFile: false, eulaValue: null },
    warnings: [],
    blockers: [],
    estimated: {},
    requiresConfirmation: true,
    status: "inspect",
  };
  if (st.size > 4 * 1024 * 1024 * 1024) {
    plan.blockers.push({ code: "ARCHIVE_TOO_LARGE", message: "archive > 4GiB" });
    return plan;
  }
  let listed;
  try {
    listed = await listEntries(file, limits);
  } catch (e) {
    plan.blockers.push({ code: e.code || "ARCHIVE_INVALID", message: e.message });
    return plan;
  }
  plan.warnings.push(...listed.warnings);
  plan.blockers.push(...listed.blockers);
  if (listed.entries.some((e) => e.path === "modrinth.index.json")) {
    plan.blockers.push({
      code: "FORMAT_CONFLICT",
      message: "archive contains modrinth.index.json; use the mrpack import path, not server-zip",
    });
  }
  let total = 0;
  const mods = [];
  const plugins = [];
  let hasServerProperties = false;
  let versionEntry = null;
  let eulaEntry = null;
  const tempRoot = await mkdtemp(join(tmpdir(), "mc-zipmeta-"));
  try {
    for (const { entry, path } of listed.entries) {
      if (path.endsWith("/") || entry.uncompressedSize === 0 && path.endsWith("/")) continue;
      const reserved = classifyReservedPath(path);
      if (reserved) {
        plan.excluded.push({ path, size: entry.uncompressedSize, reason: reserved.reason });
        plan.warnings.push(reservedWarning(reserved, path));
        continue;
      }
      total += entry.uncompressedSize;
      plan.files.push({ path, size: entry.uncompressedSize });
      const base = basename(path).toLowerCase();
      if (path === "server.properties") hasServerProperties = true;
      if (path === "version.json") versionEntry = { entry, path };
      if (path === "eula.txt") eulaEntry = { entry, path };
      if (path.startsWith("mods/") && path.endsWith(".jar")) mods.push({ entry, path });
      if ((path.startsWith("plugins/") || path.startsWith("server/plugins/")) && path.endsWith(".jar")) plugins.push({ entry, path });
      if (EXECUTABLE_SUFFIXES.some((s) => base.endsWith(s))) {
        plan.warnings.push({ code: "OVERRIDE_EXECUTABLE", message: `${path}: script/binary will not be run` });
      }
    }
    plan.estimated = {
      downloadBytes: 0,
      installBytes: total,
      diskRequired: Math.ceil(total * 1.15) + 256 * 1024 * 1024,
    };
    if (versionEntry) {
      try {
        const text = (await readEntryBuffer(file, versionEntry.entry.fileName, 64 * 1024)).toString("utf8");
        const vj = JSON.parse(text);
        if (typeof vj.id === "string") {
          plan.game.minecraft = vj.id;
          plan.metadata.minecraftVersion = { value: vj.id, source: "version.json", confidence: "declared" };
        }
      } catch {}
    }
    for (const m of mods.slice(0, 3)) {
      try {
        const jar = await inspectJarFromEntry(file, m, tempRoot);
        if (["fabric", "forge", "neoforge"].includes(jar.loader)) {
          plan.loader = { kind: jar.loader, version: null, resolved: false };
          plan.metadata.loader = { value: jar.loader, source: `jar:${m.path}`, confidence: "metadata" };
          break;
        }
      } catch {}
    }
    for (const p of plugins.slice(0, 3)) {
      try {
        const jar = await inspectJarFromEntry(file, p, tempRoot);
        if (jar.kind === "plugin") {
          if (!plan.metadata.loader.value || plan.metadata.loader.value === "unknown") {
            plan.loader = { kind: "bukkit", version: null, resolved: false };
            plan.metadata.loader = { value: "bukkit", source: `jar:${p.path}`, confidence: "metadata" };
          }
          break;
        }
      } catch {}
    }
    plan.metadata.componentKinds = { mods: mods.length, plugins: plugins.length };
    if (mods.length && plugins.length) {
      plan.warnings.push({ code: "MIXED_COMPONENT_KINDS", message: "mods/ 与 plugins/ 同时存在" });
    }
    if (mods.length && !plan.metadata.loader.value) {
      plan.warnings.push({ code: "MOD_LOADER_UNKNOWN", message: "mods/ 存在但无法从 JAR 元数据识别 loader" });
    }
    if (!plan.game.minecraft) {
      plan.warnings.push({ code: "MC_VERSION_UNKNOWN", message: "无 version.json；commit 需显式 mcVersion" });
    }
    if (!hasServerProperties) {
      plan.warnings.push({ code: "SERVER_PROPERTIES_MISSING", message: "无 server.properties；需生成启动参数" });
    }
    if (eulaEntry) {
      plan.overrides.eulaFile = true;
      try {
        const text = (await readEntryBuffer(file, eulaEntry.entry.fileName, 8192)).toString("utf8");
        for (const line of text.split(/\r?\n/)) {
          const t = line.trim();
          if (t.startsWith("#") || !t.includes("=")) continue;
          const [k, ...rest] = t.split("=");
          if (k.trim().toLowerCase() === "eula") plan.overrides.eulaValue = rest.join("=").trim().toLowerCase();
        }
        if (plan.overrides.eulaValue === "true") {
          plan.warnings.push({ code: "PACK_EULA_TRUE", message: "ZIP 自带 eula=true；导入器不复制、不代签" });
        }
      } catch {}
    }
  } finally {
    await rm(tempRoot, { recursive: true, force: true }).catch(() => {});
  }
  plan.status = plan.blockers.length ? "blocked" : "ready-for-confirmation";
  return plan;
}

function assertImportPlan(plan) {
  if (!plan || plan.format !== "server-zip") {
    throw new ServerZipError("IMPORT_PLAN_INVALID", "plan.format must be server-zip");
  }
  if (plan.sourceBoundary?.format !== "server-zip" || plan.sourceBoundary?.noCrossSourceMerge !== true) {
    throw new ServerZipError("IMPORT_PLAN_INVALID", "plan sourceBoundary must be server-zip/noCrossSourceMerge");
  }
  if (plan.status !== "ready-for-confirmation") {
    throw new ServerZipError("IMPORT_PLAN_NOT_READY", `plan status is ${plan.status}`);
  }
  if (Array.isArray(plan.blockers) && plan.blockers.length > 0) {
    throw new ServerZipError("IMPORT_BLOCKED", "plan has blockers", { blockers: plan.blockers });
  }
  if (!plan.archive || typeof plan.archive.path !== "string" || !/^[0-9a-f]{64}$/i.test(String(plan.archive.sha256 || ""))) {
    throw new ServerZipError("IMPORT_PLAN_INVALID", "plan archive path/sha256 missing");
  }
  if (!Array.isArray(plan.files) || plan.files.length === 0) {
    throw new ServerZipError("IMPORT_PLAN_INVALID", "plan files missing");
  }
}

function fileMeta(entries) {
  return entries
    .map(({ path, entry }) => ({ path, size: entry.uncompressedSize }))
    .sort((a, b) => a.path.localeCompare(b.path));
}

async function readEula(archive, entries) {
  const target = entries.find((e) => e.path === "eula.txt");
  if (!target) return { found: false, value: null, adopted: false, action: "absent" };
  let value = null;
  try {
    const text = (await readEntryBuffer(archive, target.entry.fileName, 8192)).toString("utf8");
    for (const line of text.split(/\r?\n/)) {
      const t = line.trim();
      if (t.startsWith("#") || !t.includes("=")) continue;
      const [k, ...rest] = t.split("=");
      if (k.trim().toLowerCase() === "eula") value = rest.join("=").trim().toLowerCase();
    }
  } catch {}
  return { found: true, value, adopted: false, action: "not-copied" };
}

async function copyEntries(archive, staging, { entries, limits, signal, onProgress } = {}) {
  let done = 0;
  const actual = [];
  const excluded = [];
  for (const { entry, path } of entries) {
    if (signal?.aborted) throw new ServerZipError("CANCELED", "server zip import canceled");
    const reserved = classifyReservedPath(path);
    if (reserved) {
      excluded.push({ path, size: entry.uncompressedSize, reason: reserved.reason });
      continue;
    }
    if (path === "eula.txt") continue;
    const dest = join(staging, path);
    if (!isPathInside(staging, dest)) throw new ServerZipError("ARCHIVE_UNSAFE_PATH", path);
    const out = await extractEntryToFile(archive, entry.fileName, staging, path, { limits, signal });
    actual.push({ path, size: out.size, sha256: out.sha256 });
    done += 1;
    onProgress?.({ phase: "extract", file: path, done, total: entries.length });
  }
  return { count: done, files: actual.sort((a, b) => a.path.localeCompare(b.path)), excluded };
}

export async function importServerZip({
  plan, instancesRoot, instanceId, confirmed = false, signal = undefined, onProgress = undefined,
  limits = {},
  // Injection points are for durability/cleanup failure tests; production uses defaults.
  fsyncTreeImpl = fsyncTree,
  fsyncDirImpl = fsyncDir,
  removeTreeImpl = removeTreeReporting,
} = {}) {
  if (!confirmed) throw new ServerZipError("IMPORT_CONFIRMATION_REQUIRED", "confirm=true required");
  assertImportPlan(plan);
  if (!isUuid(instanceId)) {
    throw new ServerZipError("INSTANCE_ID_INVALID", "instanceId must be a UUID runtime id");
  }
  const archive = resolve(plan.archive.path);
  let rootReal;
  try {
    rootReal = await realpath(resolve(instancesRoot));
  } catch {
    throw new ServerZipError("INSTANCE_ROOT_INVALID", "instancesRoot does not exist");
  }
  const rootStat = await stat(rootReal);
  if (!rootStat.isDirectory()) throw new ServerZipError("INSTANCE_ROOT_INVALID", "instancesRoot is not a directory");
  const dest = join(rootReal, instanceId);
  if (!isPathInside(rootReal, dest) || dest === rootReal) {
    throw new ServerZipError("INSTANCE_ID_INVALID", "instanceId escapes instancesRoot");
  }
  const existing = await lstat(dest).catch((e) => (e.code === "ENOENT" ? null : Promise.reject(e)));
  if (existing) throw new ServerZipError("INSTANCE_EXISTS", "instance already exists");
  await assertRegularFile(archive);
  const stagingBase = join(rootReal, ".staging");
  await mkdir(stagingBase, { mode: 0o700 }).catch((error) => { if (error.code !== 'EEXIST') throw error; });
  const stagingStat = await lstat(stagingBase);
  if (!stagingStat.isDirectory() || stagingStat.isSymbolicLink() || await realpath(stagingBase) !== stagingBase) {
    throw new ServerZipError('INSTANCE_ROOT_INVALID', 'ZIP staging root must be a real managed directory');
  }
  const staging = await mkdtemp(join(stagingBase, `${instanceId}-zip-`));
  let renamed = false;
  try {
    const privateArchive = join(staging, ".source.zip");
    const copied = await copyFileDurable(archive, privateArchive);
    if (copied.sha256 !== String(plan.archive.sha256).toLowerCase() ||
        (plan.archive.size != null && copied.size !== Number(plan.archive.size))) {
      throw new ServerZipError("ARCHIVE_CHANGED", "source archive does not match inspected sha/size");
    }
    const listed = await listEntries(privateArchive, limits);
    if (listed.blockers.length) {
      throw new ServerZipError("ARCHIVE_UNSAFE", "archive failed re-validation", { blockers: listed.blockers });
    }
    const publishable = listed.entries.filter(({ path }) => !classifyReservedPath(path));
    const actualMeta = fileMeta(publishable);
    const expectedMeta = fileMeta(plan.files.map((f) => ({ path: f.path, entry: { uncompressedSize: f.size } })));
    if (JSON.stringify(actualMeta) !== JSON.stringify(expectedMeta)) {
      throw new ServerZipError("PLAN_FILES_MISMATCH", "archive entries differ from inspected plan");
    }
    const required = actualMeta.reduce((n, f) => n + f.size, 0) * 1.15 + 256 * 1024 * 1024;
    await assertDiskSpace(rootReal, required);
    const eula = await readEula(privateArchive, listed.entries);
    const copiedFiles = await copyEntries(privateArchive, staging, {
      entries: listed.entries, limits, signal, onProgress,
    });
    const actualFiles = copiedFiles.files;
    // The private archive copy must not ship inside the instance.
    const archiveCleanup = await removeTreeImpl(privateArchive);
    if (!archiveCleanup.ok) {
      throw new ServerZipError("ARCHIVE_CLEANUP_FAILED", "could not remove private archive copy", {
        cleanupWarning: { code: archiveCleanup.code || "CLEANUP_FAILED", residual: true },
      });
    }
    const manifestSha256 = createHash("sha256").update(JSON.stringify(actualFiles)).digest("hex");
    await writeFileDurable(join(staging, ".mc-import.json"), JSON.stringify({
      schemaVersion: 2,
      importedAt: new Date().toISOString(),
      source: { kind: "zip", format: "server-zip", archiveSha256: plan.archive.sha256, archiveSize: plan.archive.size ?? null },
      eula,
      files: actualFiles,
      excluded: copiedFiles.excluded,
      manifestSha256,
      warnings: plan.warnings || [],
    }, null, 2) + "\n", { mode: 0o644 });
    initializeEulaFile(staging);
    await fsyncTreeImpl(staging);
    await rename(staging, dest);
    renamed = true;
    let durabilityWarning = null;
    try {
      await fsyncDirImpl(rootReal);
    } catch (e) {
      durabilityWarning = { code: e.code || "DIR_FSYNC_FAILED" };
    }
    return {
      ok: true, instanceDir: dest, files: copiedFiles.count, eula, manifestSha256,
      ...(durabilityWarning ? { durabilityWarning } : {}),
    };
  } catch (e) {
    if (!renamed) {
      const cleanup = await removeTreeImpl(staging);
      if (!cleanup.ok) {
        e.cleanupWarning = { code: cleanup.code || "CLEANUP_FAILED", residual: true };
        e.detail = { ...(e.detail && typeof e.detail === "object" ? e.detail : {}), cleanupWarning: e.cleanupWarning };
      }
    }
    throw e;
  }
}
