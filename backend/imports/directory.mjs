/**
 * Server directory import (R1 non-ZIP path).
 *
 * Preflight: walk with lstat, refuse symlinks/special files/path escapes,
 * enforce entry/size limits, detect casefold/NFC collisions, isolate eula.txt,
 * warn on scripts, and compute a tree hash. Import: re-walk, copy into staging,
 * skip eula.txt, then atomic rename by the commit orchestration.
 *
 * No file is executed.
 */

import { initializeEulaFile } from "../runtime/eula-consent.js";
import { createHash } from "node:crypto";
import { copyFile, lstat, mkdir, readdir, readFile, rename, rm, stat } from "node:fs/promises";
import { basename, dirname, join, relative, resolve, sep } from "node:path";

import { assertDiskSpace, isPathInside, normaliseEntryPath, ZIP_LIMITS } from "./zip.mjs";
import { classifyReservedPath, reservedWarning } from "./reserved.mjs";
import { inspectJar } from "../components/jar.mjs";

const SKIP_NAMES = new Set([".DS_Store", "Thumbs.db"]);
const SKIP_DIRS = new Set(["logs", "cache", "backups"]);
const EXECUTABLE_SUFFIXES = [".sh", ".command", ".bat", ".cmd", ".ps1", ".exe", ".dylib", ".so", ".jar"];

export class DirectoryImportError extends Error {
  constructor(code, message, detail = undefined) {
    super(message);
    this.name = "DirectoryImportError";
    this.code = code;
    this.detail = detail;
  }
}

function typeOfMode(mode) {
  return mode & 0o170000;
}

async function walk(root, limits, signal, { collect = true } = {}) {
  const files = [];
  const errors = [];
  const warnings = [];
  const excluded = [];
  const dirs = [];
  let total = 0;
  let tree = createHash("sha256");
  const seen = new Map();
  const maxEntries = limits.maxEntries ?? ZIP_LIMITS.maxEntries;
  const maxFile = limits.maxFileUncompressed ?? ZIP_LIMITS.maxFileUncompressed;
  const maxTotal = limits.maxTotalUncompressed ?? ZIP_LIMITS.maxTotalUncompressed;

  async function visit(dir) {
    if (signal?.aborted) throw new DirectoryImportError("CANCELED", "directory import canceled");
    const entries = await readdir(dir, { withFileTypes: true });
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (signal?.aborted) throw new DirectoryImportError("CANCELED", "directory import canceled");
      const abs = join(dir, entry.name);
      const rel = relative(root, abs).split(sep).join("/");
      if (SKIP_NAMES.has(entry.name)) continue;
      let norm;
      try {
        norm = normaliseEntryPath(rel);
      } catch (e) {
        errors.push({ code: "ARCHIVE_UNSAFE_PATH", message: `${rel}: ${e.message}` });
        continue;
      }
      const st = await lstat(abs);
      const reserved = classifyReservedPath(norm);
      if (reserved) {
        excluded.push({ path: norm, size: st.isFile() ? st.size : 0, reason: reserved.reason });
        warnings.push(reservedWarning(reserved, norm));
        continue;
      }
      if (st.isSymbolicLink()) {
        errors.push({ code: "ARCHIVE_SYMLINK", message: `${rel}: symlink refused` });
        continue;
      }
      if (st.isDirectory()) {
        if (SKIP_DIRS.has(entry.name)) continue;
        dirs.push({ path: norm, mode: st.mode });
        await visit(abs);
        continue;
      }
      if (!st.isFile()) {
        errors.push({ code: "ARCHIVE_SPECIAL_FILE", message: `${rel}: special file refused` });
        continue;
      }
      const key = norm.toLowerCase();
      if (seen.has(key)) {
        errors.push({ code: "ARCHIVE_DUPLICATE_PATH", message: `${rel} collides with ${seen.get(key)}` });
      }
      seen.set(key, rel);
      if (st.size > maxFile) {
        errors.push({ code: "ARCHIVE_ENTRY_TOO_LARGE", message: `${rel}: ${st.size} bytes` });
      }
      total += st.size;
      if (files.length + dirs.length + 1 > maxEntries) {
        throw new DirectoryImportError("ARCHIVE_TOO_MANY_ENTRIES", `more than ${maxEntries} entries`);
      }
      tree.update(`${norm}\n${st.size}\n`);
      if (collect) {
        const hash = createHash("sha256");
        const handle = await import("node:fs").then(({ createReadStream }) => createReadStream(abs));
        for await (const chunk of handle) {
          if (signal?.aborted) throw new DirectoryImportError("CANCELED", "directory import canceled");
          hash.update(chunk);
        }
        const fileHash = hash.digest("hex");
        files.push({ path: norm, size: st.size, sha256: fileHash });
        tree.update(fileHash);
      }
    }
  }

  await visit(root);
  if (total > maxTotal) {
    errors.push({ code: "ARCHIVE_TOO_LARGE", message: `total ${total} > ${maxTotal}` });
  }
  return { files, dirs, errors, warnings, excluded, total, treeHash: tree.digest("hex") };
}

async function eulaOf(root) {
  try {
    const text = await readFile(join(root, "eula.txt"), "utf8");
    for (const line of text.split(/\r?\n/)) {
      const t = line.trim();
      if (t.startsWith("#") || !t.includes("=")) continue;
      const [k, ...rest] = t.split("=");
      if (k.trim().toLowerCase() === "eula") {
        return { found: true, value: rest.join("=").trim().toLowerCase() };
      }
    }
    return { found: true, value: null };
  } catch (e) {
    if (e.code === "ENOENT") return { found: false, value: null };
    throw e;
  }
}

export async function inspectDirectory(root, { limits = {}, signal } = {}) {
  const absRoot = resolve(root);
  const plan = {
    format: "server-directory",
    generatedAt: new Date().toISOString(),
    source: { kind: "directory", path: absRoot },
    trust: "manual-unverified",
    archive: {},
    game: {},
    loader: {},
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
  const st = await stat(absRoot).catch(() => null);
  if (!st?.isDirectory()) {
    plan.blockers.push({ code: "DIRECTORY_NOT_FOUND", message: absRoot });
    return plan;
  }
  const walked = await walk(absRoot, limits, signal);
  plan.blockers.push(...walked.errors);
  plan.files = walked.files;
  plan.excluded = walked.excluded;
  plan.warnings.push(...walked.warnings);
  plan.archive = {
    path: absRoot,
    treeHash: walked.treeHash,
    size: walked.total,
    entries: walked.files.length + walked.dirs.length,
  };
  plan.sourceBoundary = {
    format: "server-directory",
    treeHash: walked.treeHash,
    noCrossSourceMerge: true,
    instanceScoped: true,
  };
  plan.overrides.base = walked.files.map((f) => ({ path: f.path, size: f.size }));
  plan.estimated = {
    downloadBytes: 0,
    installBytes: walked.total,
    diskRequired: Math.ceil(walked.total * 1.15) + ZIP_LIMITS.reserveBytes,
  };
  for (const f of walked.files) {
    const base = basename(f.path).toLowerCase();
    if (base === "eula.txt") {
      plan.overrides.eulaFile = true;
      plan.overrides.eulaValue = (await eulaOf(absRoot)).value;
      if (plan.overrides.eulaValue === "true") {
        plan.warnings.push({
          code: "PACK_EULA_TRUE",
          message: "目录自带 eula=true；导入器不会复制，启动前须用户明确同意 Minecraft EULA",
        });
      }
    }
    if (f.path === "server.properties") plan.hasServerProperties = true;
    if (EXECUTABLE_SUFFIXES.some((s) => base.endsWith(s)) && !base.endsWith(".jar")) {
      plan.warnings.push({ code: "OVERRIDE_EXECUTABLE", message: `${f.path}: script/binary will not be run` });
    }
  }
  if (!plan.hasServerProperties) {
    plan.warnings.push({ code: "SERVER_PROPERTIES_MISSING", message: "未发现 server.properties；启动参数需生成" });
  }
  plan.hasServerProperties = undefined;
  plan.metadata = {
    minecraftVersion: { value: null, source: null, confidence: "unknown" },
    loader: { value: null, source: null, confidence: "unknown" },
    componentKinds: { mods: 0, plugins: 0 },
  };
  // Minecraft version: version.json is generated by the vanilla server; do not guess.
  try {
    const vj = JSON.parse(await readFile(join(absRoot, "version.json"), "utf8"));
    if (typeof vj.id === "string") {
      plan.game.minecraft = vj.id;
      plan.metadata.minecraftVersion = {
        value: vj.id, source: "version.json", confidence: "declared",
      };
    }
  } catch {}
  // Loader inference from JAR metadata (not just the extension).
  const mods = walked.files.filter((f) => f.path.startsWith("mods/") && f.path.endsWith(".jar"));
  const plugins = walked.files.filter((f) => (f.path.startsWith("plugins/") || f.path.startsWith("server/plugins/")) && f.path.endsWith(".jar"));
  plan.metadata.componentKinds = { mods: mods.length, plugins: plugins.length };
  let loaderFromMod = null;
  for (const f of mods.slice(0, 5)) {
    try {
      const jar = await inspectJar(join(absRoot, f.path));
      if (["fabric", "forge", "neoforge"].includes(jar.loader)) {
        loaderFromMod = { kind: jar.loader, source: `jar:${f.path}` };
        break;
      }
    } catch {}
  }
  let loaderFromPlugin = null;
  for (const f of plugins.slice(0, 5)) {
    try {
      const jar = await inspectJar(join(absRoot, f.path));
      if (jar.kind === "plugin") {
        loaderFromPlugin = { kind: "bukkit", source: `jar:${f.path}` };
        break;
      }
    } catch {}
  }
  if (loaderFromMod && loaderFromPlugin) {
    plan.warnings.push({ code: "MIXED_COMPONENT_KINDS", message: "同时存在 mods/ 与 plugins/，默认不推荐混合核心" });
    plan.metadata.loader = { value: "mixed", source: "jar", confidence: "metadata" };
  } else if (loaderFromMod) {
    plan.loader = { kind: loaderFromMod.kind, version: null, resolved: false };
    plan.metadata.loader = { value: loaderFromMod.kind, source: loaderFromMod.source, confidence: "metadata" };
  } else if (loaderFromPlugin) {
    plan.loader = { kind: "bukkit", version: null, resolved: false };
    plan.metadata.loader = { value: "bukkit", source: loaderFromPlugin.source, confidence: "metadata" };
  } else if (mods.length) {
    plan.warnings.push({ code: "MOD_LOADER_UNKNOWN",
      message: "mods/ 存在但前 5 个 JAR 无 fabric.mod.json/mods.toml 元数据；commit 必须显式提供 core/loader" });
    plan.metadata.loader = { value: "unknown", source: "jar-metadata-missing", confidence: "unknown" };
  }
  if (!plan.game.minecraft) {
    plan.warnings.push({ code: "MC_VERSION_UNKNOWN", message: "目录无 version.json；commit 时必须显式提供 mcVersion" });
  }
  plan.status = plan.blockers.length ? "blocked" : "ready-for-confirmation";
  return plan;
}

async function copyTree(root, staging, { signal, onProgress } = {}) {
  const walked = await walk(root, {}, signal);
  if (walked.errors.length) {
    throw new DirectoryImportError("DIRECTORY_CHANGED", "source directory failed re-validation", { errors: walked.errors });
  }
  let done = 0;
  let eula = { found: false, value: null };
  for (const f of walked.files) {
    if (signal?.aborted) throw new DirectoryImportError("CANCELED", "directory import canceled");
    if (basename(f.path).toLowerCase() === "eula.txt") {
      eula = { found: true, value: (await eulaOf(root)).value, adopted: false, action: "not-copied" };
      continue;
    }
    const dest = join(staging, f.path);
    if (!isPathInside(staging, dest)) throw new DirectoryImportError("ARCHIVE_UNSAFE_PATH", f.path);
    await mkdir(dirname(dest), { recursive: true });
    await copyFile(join(root, f.path), dest);
    done += 1;
    onProgress?.({ phase: "copy", file: f.path, done, total: walked.files.length });
  }
  return { count: done, size: walked.total, eula, treeHash: walked.treeHash, excluded: walked.excluded };
}

/** Import a directory into a new instance staging; atomic rename at the end. */
export async function importDirectory({
  plan, instancesRoot, instanceId, confirmed = false, signal, onProgress,
}) {
  if (!confirmed) throw new DirectoryImportError("IMPORT_CONFIRMATION_REQUIRED", "confirm=true required");
  const root = resolve(plan.archive.path);
  const instances = instancesRoot ? resolve(instancesRoot) : null;
  if (!instances) throw new DirectoryImportError("INSTANCES_ROOT_REQUIRED", "instancesRoot is required");
  const staging = join(instances, ".staging", `${instanceId}-${Date.now()}`);
  const dest = join(instances, instanceId);
  await mkdir(staging, { recursive: true });
  try {
    await assertDiskSpace(instances, plan.estimated?.diskRequired || 0);
    const copied = await copyTree(root, staging, { signal, onProgress });
    if (plan.archive.treeHash && copied.treeHash !== plan.archive.treeHash) {
      throw new DirectoryImportError("DIRECTORY_CHANGED", "source directory changed since inspect");
    }
    initializeEulaFile(staging);
    await rename(staging, dest);
    return { ok: true, instanceDir: dest, files: copied.count, size: copied.size, eula: copied.eula };
  } catch (e) {
    await rm(staging, { recursive: true, force: true }).catch(() => {});
    throw e;
  }
}
