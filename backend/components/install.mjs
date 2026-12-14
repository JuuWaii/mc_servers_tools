/**
 * Component install / enable / upgrade / rollback / removal primitives (R2).
 *
 * Files are copied from a verified source (cache or staging), never executed.
 * Every change is recorded in `<instance>/.mc-components/index.json`; upgrades
 * keep a backup and a version history; rollback restores the last backup.
 * Callers own the manager-side journal, instance lifecycle and ACL. This
 * module writes instance files under the given root.
 */

import { createHash, randomUUID } from "node:crypto";
import { copyFile, link, lstat, mkdir, mkdtemp, open, readdir, readFile, rename, rm, rmdir, stat, writeFile } from "node:fs/promises";
import { constants as fsConstants } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

import { allowedHostsFor } from "../sources/catalog.mjs";
import { hashFile } from "../sources/cache.mjs";
import { inspectJar } from "./jar.mjs";
import { copyFileDurable, fsyncDir, fsyncFile } from "../imports/durable.mjs";

export const COMPONENT_DIRS = Object.freeze({
  mod: "mods",
  plugin: "plugins",
  datapack: join("world", "datapacks"),
});
const INDEX = join(".mc-components", "index.json");
const SHA256_RE = /^[0-9a-f]{64}$/;
const STATE_FORMAT = "mc001.component-state.v1";
const MAX_STATE_TEXT = 512;
const MAX_ARTIFACT_URL = 2048;
const HASH_LENGTHS = Object.freeze({ sha1: 40, sha256: 64, sha512: 128, md5: 32 });

function boundedText(value, max = MAX_STATE_TEXT) {
  if (typeof value !== "string" || value.length === 0) return null;
  return value.length > max ? value.slice(0, max) : value;
}

function safeStatePath(value) {
  if (typeof value !== "string" || value.length === 0 || value.length > MAX_STATE_TEXT || isAbsolute(value)) return null;
  const rel = value.split(/[\\/]+/).join("/");
  if (rel.startsWith("/") || rel.split("/").some((part) => part === ".." || part === "")) return null;
  return rel;
}

async function assertNoSymlinkAncestors(root, target) {
  const rootAbs = resolve(root);
  const targetAbs = resolve(target);
  const rel = relative(rootAbs, targetAbs);
  if (rel.startsWith("..") || isAbsolute(rel)) throw new ComponentError("COMPONENT_PATH_ESCAPES", target);
  const parts = rel.split(sep).filter(Boolean);
  // Ancestors only: leaf may legitimately be absent (e.g. rollback to old filename).
  let cur = rootAbs;
  for (const part of parts.slice(0, -1)) {
    cur = join(cur, part);
    const st = await lstatOrNull(cur);
    if (!st) break;
    if (st.isSymbolicLink()) throw new ComponentError("COMPONENT_PATH_SYMLINK", `symlink path: ${cur}`);
    if (!st.isDirectory()) throw new ComponentError("COMPONENT_PATH_INVALID", `not a directory: ${cur}`);
  }
}

const MAX_COMPONENT_BYTES = 64 * 1024 * 1024;

export async function readVerifiedComponent(path, maxBytes = MAX_COMPONENT_BYTES) {
  // O_NOFOLLOW/O_NONBLOCK + fstat regular/nlink + exact bounded read on SAME FD.
  const fh = await open(path, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK);
  try {
    const before = await fh.stat();
    if (!before.isFile() || before.isSymbolicLink()) throw new ComponentError("COMPONENT_ROLLBACK_AMBIGUOUS", "component is not a regular file");
    if (before.nlink !== 1) throw new ComponentError("COMPONENT_ROLLBACK_AMBIGUOUS", "component hardlink count is not 1");
    if (!Number.isSafeInteger(before.size) || before.size < 0 || before.size > maxBytes) {
      throw new ComponentError("COMPONENT_ROLLBACK_AMBIGUOUS", "component size is outside bounds");
    }
    const buffer = Buffer.allocUnsafe(before.size);
    let offset = 0;
    while (offset < before.size) {
      const { bytesRead } = await fh.read(buffer, offset, before.size - offset, offset);
      if (bytesRead <= 0) throw new ComponentError("COMPONENT_ROLLBACK_AMBIGUOUS", "component ended before declared size");
      offset += bytesRead;
    }
    const extra = Buffer.allocUnsafe(1);
    const { bytesRead: extraBytes } = await fh.read(extra, 0, 1, before.size);
    if (extraBytes !== 0) throw new ComponentError("COMPONENT_ROLLBACK_AMBIGUOUS", "component grew after stat");
    const after = await fh.stat();
    if (after.size !== before.size || after.dev !== before.dev || after.ino !== before.ino || after.nlink !== 1 ||
        after.mtimeMs !== before.mtimeMs || after.ctimeMs !== before.ctimeMs) {
      throw new ComponentError("COMPONENT_ROLLBACK_AMBIGUOUS", "component changed while reading");
    }
    const sha256 = createHash("sha256").update(buffer).digest("hex");
    return { buffer, sha256, size: buffer.length, dev: before.dev, ino: before.ino };
  } finally {
    await fh.close();
  }
}

async function writeFileAtomic(dest, buffer, mode = 0o600) {
  await mkdir(dirname(dest), { recursive: true, mode: 0o700 });
  const tmp = `${dest}.partial-${process.pid}-${randomUUID()}`;
  try {
    await writeFile(tmp, buffer, { mode, flag: "wx" });
    await fsyncFile(tmp);
    await rename(tmp, dest);
    await fsyncDir(dirname(dest));
  } catch (e) {
    await rm(tmp, { force: true }).catch(() => {});
    throw e;
  }
}

async function inspectVerifiedComponentBuffer(root, buffer, expectedSha256, expectedSize) {
  const scratchParent = join(root, ".mc-components");
  await assertNoSymlinkAncestors(root, scratchParent);
  const parentStat = await lstatOrNull(scratchParent);
  if (!parentStat || !parentStat.isDirectory() || parentStat.isSymbolicLink()) {
    throw new ComponentError("COMPONENT_ROLLBACK_AMBIGUOUS", "inspection parent is not a safe directory");
  }
  const scratch = await mkdtemp(join(scratchParent, ".inspect-"));
  const tmp = join(scratch, "component.jar");
  try {
    await writeFile(tmp, buffer, { mode: 0o600, flag: "wx" });
    const copied = await readVerifiedComponent(tmp);
    if (copied.sha256 !== expectedSha256 || copied.size !== expectedSize) {
      throw new ComponentError("COMPONENT_ROLLBACK_AMBIGUOUS", "copied inspection bytes do not match verified backup");
    }
    try { return await inspectJar(tmp); } catch { return null; }
  } finally {
    await rm(tmp, { force: true }).catch(() => {});
    await rmdir(scratch).catch((e) => { if (e.code !== "ENOENT" && e.code !== "ENOTEMPTY") throw e; });
  }
}

function normalizeDescriptor(descriptor) {
  if (!descriptor || typeof descriptor !== "object" || Array.isArray(descriptor)) return null;
  const out = {};
  for (const key of ["format", "loader", "kind", "name", "id", "modId", "version", "main", "api_version", "metadataFile"]) {
    const val = boundedText(descriptor[key]);
    if (val !== null) out[key] = val;
  }
  return Object.keys(out).length ? out : null;
}

function normalizeProject(project) {
  if (!project || typeof project !== "object") return null;
  const out = {};
  if (boundedText(project.id)) out.id = boundedText(project.id);
  if (boundedText(project.slug)) out.slug = boundedText(project.slug);
  return Object.keys(out).length ? out : null;
}

function normalizeLicense(license) {
  if (!license || typeof license !== "object") return null;
  const out = {};
  if (boundedText(license.id)) out.id = boundedText(license.id);
  if (boundedText(license.name)) out.name = boundedText(license.name);
  return Object.keys(out).length ? out : null;
}

function normalizeArtifact(artifact, source) {
  if (!artifact || typeof artifact !== "object" || Array.isArray(artifact)) return null;
  const out = {};
  let hosts = new Set();
  try { hosts = new Set(source ? allowedHostsFor([source]) : []); } catch { hosts = new Set(); }
  const rawUrl = artifact.url ?? artifact.finalUrl;
  if (typeof rawUrl === "string") {
    try {
      const u = new URL(rawUrl);
      if (u.protocol === "https:" && !u.username && !u.password &&
          (u.port === "" || u.port === "443") && u.search === "" && u.hash === "" &&
          hosts.has(u.hostname.toLowerCase())) {
        out.url = u.toString().slice(0, MAX_ARTIFACT_URL);
      }
    } catch { /* drop unprovable URL */ }
  }
  if (boundedText(artifact.fileName, 256)) out.fileName = boundedText(artifact.fileName, 256);
  if (Number.isSafeInteger(artifact.size) && artifact.size >= 0) out.size = artifact.size;
  if (artifact.hashes && typeof artifact.hashes === "object" && !Array.isArray(artifact.hashes)) {
    const hashes = {};
    for (const [key, length] of Object.entries(HASH_LENGTHS)) {
      const val = artifact.hashes[key];
      if (typeof val === "string" && val.length === length && /^[0-9a-fA-F]+$/.test(val)) {
        hashes[key] = val.toLowerCase();
      }
    }
    if (Object.keys(hashes).length) out.hashes = hashes;
  }
  if (artifact.upstream && typeof artifact.upstream === "object" && !Array.isArray(artifact.upstream)) {
    const upstream = {};
    for (const key of ["projectId", "versionId", "fileId"]) {
      if (boundedText(artifact.upstream[key])) upstream[key] = boundedText(artifact.upstream[key]);
    }
    if (Object.keys(upstream).length) out.upstream = upstream;
  }
  return Object.keys(out).length ? out : null;
}

function normalizeComponentState(entry, { sha256 = entry?.sha256, size = entry?.size, provenance = "snapshot", capturedAt = new Date().toISOString() } = {}) {
  const stateSha = typeof sha256 === "string" && SHA256_RE.test(sha256) ? sha256 : null;
  const stateSize = Number.isSafeInteger(size) && size >= 0 ? size : null;
  return {
    format: STATE_FORMAT,
    capturedAt,
    sha256: stateSha,
    size: stateSize,
    version: boundedText(entry?.version),
    file: boundedText(entry?.file),
    path: safeStatePath(entry?.path),
    enabled: entry?.enabled === true,
    source: boundedText(entry?.source),
    descriptor: normalizeDescriptor(entry?.descriptor),
    project: normalizeProject(entry?.project),
    license: normalizeLicense(entry?.license),
    artifact: normalizeArtifact(entry?.artifact, entry?.source),
    unverified: entry?.unverified === true,
    provenance,
  };
}

function normalizeStateOrNull(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw) || raw.format !== STATE_FORMAT) return null;
  const provenance = raw.provenance === "legacy-derived-unknown" ? "legacy-derived-unknown" : "snapshot";
  const normalized = normalizeComponentState(raw, {
    sha256: raw.sha256,
    size: raw.size,
    provenance,
    capturedAt: boundedText(raw.capturedAt, 64) ?? new Date().toISOString(),
  });
  if (!normalized.sha256 || normalized.size === null || !normalized.path) return null;
  return normalized;
}

// An upgrade without the previous history hash cannot be rolled back. Where
// a snapshot exists, apply the same receipt comparison as rollback itself.
const receiptFields = ["source", "project", "license", "artifact", "version"];
export function hasUpgradeBaseline(entry) {
  const last = Array.isArray(entry.history) && entry.history.at(-1);
  if (!last || last.sha256 !== entry.sha256) return false;
  const live = normalizeComponentState(entry);
  if (!live.path || !live.sha256 || live.size === null) return false;
  if (!last.state) return true;
  const saved = normalizeStateOrNull(last.state);
  return Boolean(saved && saved.sha256 === live.sha256 && saved.size === live.size &&
    (!saved.descriptor || !descriptorsConflict(saved.descriptor, live.descriptor)) &&
    receiptFields.every(key => JSON.stringify(saved[key]) === JSON.stringify(live[key])));
}

async function cleanBackupReference(root, raw) {
  const rawText = String(raw ?? "");
  if (!rawText) throw new ComponentError("COMPONENT_ROLLBACK_AMBIGUOUS", "missing backup reference");
  let rel;
  if (isAbsolute(rawText)) {
    const abs = resolve(rawText);
    rel = relative(resolve(root), abs).split(sep).join("/");
  } else {
    rel = rawText.split(/[\\/]+/).join("/");
  }
  if (!rel.startsWith(".mc-backups/components/") || rel.split("/").some((part) => part === ".." || part === "")) {
    throw new ComponentError("COMPONENT_ROLLBACK_AMBIGUOUS", "backup reference outside manager backup subtree");
  }
  const abs = join(resolve(root), rel);
  await assertNoSymlinkAncestors(root, abs);
  const st = await lstat(abs);
  if (!st.isFile() || st.isSymbolicLink()) throw new ComponentError("COMPONENT_ROLLBACK_AMBIGUOUS", "backup is not a regular file");
  return { abs, rel };
}

export class ComponentError extends Error {
  constructor(code, message, detail = undefined) {
    super(message);
    this.name = "ComponentError";
    this.code = code;
    this.detail = detail;
  }
}

function inside(root, target) {
  const rel = relative(resolve(root), resolve(target));
  return rel === "" || (!rel.startsWith(".." + sep) && rel !== ".." && !rel.startsWith(sep));
}

async function lstatOrNull(path) {
  try { return await lstat(path); } catch (e) {
    if (e.code === "ENOENT") return null;
    throw e;
  }
}

function normalizedPath(path) {
  return resolve(path).normalize("NFKC").toLowerCase();
}
function managedName(name) {
  return String(name).normalize("NFKC").toLowerCase();
}
function nameAliases(name) {
  const n = managedName(name);
  const base = n.endsWith(".disabled") ? n.slice(0, -".disabled".length) : n;
  return new Set([base, `${base}.disabled`]);
}

async function assertSafeDir(root, dir, code = "COMPONENT_PATH_SYMLINK") {
  const rel = relative(resolve(root), resolve(dir));
  if (rel.startsWith("..") || isAbsolute(rel)) throw new ComponentError("COMPONENT_PATH_ESCAPES", dir);
  let cur = resolve(root);
  for (const part of rel.split(sep).filter(Boolean)) {
    cur = join(cur, part);
    const st = await lstatOrNull(cur);
    if (st?.isSymbolicLink()) throw new ComponentError(code, `symlink path: ${cur}`);
    if (st && !st.isDirectory()) throw new ComponentError("COMPONENT_PATH_INVALID", `not a directory: ${cur}`);
    if (!st) break;
  }
  await mkdir(dir, { recursive: true, mode: 0o700 });
  return dir;
}

function safeFileName(name) {
  const raw = String(name || "");
  if (!raw || raw === "." || raw === ".." || raw.includes("/") || raw.includes("\\") || isAbsolute(raw)) {
    throw new ComponentError("COMPONENT_FILENAME_INVALID", `invalid component filename: ${name}`);
  }
  const base = basename(raw);
  if (!base || base === "." || base === "..") {
    throw new ComponentError("COMPONENT_FILENAME_INVALID", `invalid component filename: ${name}`);
  }
  return base;
}

async function readIndex(instanceRoot) {
  try {
    return JSON.parse(await readFile(join(instanceRoot, INDEX), "utf8"));
  } catch (e) {
    if (e.code === "ENOENT") return { schemaVersion: 1, components: {} };
    throw e;
  }
}

const serializeIndex = (index) => JSON.stringify(index, null, 2) + "\n";
const digest = (data) => createHash("sha256").update(data).digest("hex");

async function writeIndex(instanceRoot, index) {
  await writeFileAtomic(join(instanceRoot, INDEX), serializeIndex(index), 0o644);
}

function descriptorIdentity(descriptor, kind) {
  if (!descriptor || descriptor.kind !== kind) return null;
  const value = kind === "plugin"
    ? (descriptor.name ?? descriptor.id)
    : (descriptor.id ?? descriptor.modId);
  return typeof value === "string" && value.trim() ? value : null;
}

function logicalIdentity(descriptor, kind) {
  const value = descriptorIdentity(descriptor, kind);
  if (!value) return null;
  // Per-record type logical identity; plugin name is canonicalized case-insensitively.
  const canonical = kind === "plugin" ? value.trim().toLowerCase() : value.trim();
  return `${kind}:${canonical}`;
}

function descriptorsConflict(indexed, actual) {
  if (!indexed || !actual) return true;
  if (indexed.kind !== actual.kind) return true;
  if (logicalIdentity(indexed, indexed.kind) !== logicalIdentity(actual, actual.kind)) return true;
  if (indexed.version !== actual.version) return true;
  // Preserve acceptable minor entries: compare optional fields only when both sides have them.
  for (const key of ["format", "loader", "main", "api_version", "metadataFile"]) {
    if (indexed[key] != null && actual[key] != null && indexed[key] !== actual[key]) return true;
  }
  return false;
}

/**
 * Explicit local version upgrade of an existing managed component.
 * Identity is the descriptor id/name + kind, never the filename or new sha.
 */
export async function upgradeLocalComponent({
  instanceRoot, id, sourcePath, fileName, sha256, size = undefined,
  descriptor, copyFileImpl = copyFile, writeIndexImpl = writeIndex,
} = {}) {
  if (!SHA256_RE.test(String(sha256))) throw new ComponentError("HASH_MISSING", "sha256 is required");
  const root = resolve(instanceRoot);
  const index = await readIndex(root);
  const indexBefore = structuredClone(index);
  const entry = index.components[id];
  if (!entry) throw new ComponentError("COMPONENT_NOT_FOUND", `component not found: ${id}`);
  if (entry.source !== "local") throw new ComponentError("COMPONENT_UPGRADE_UNSUPPORTED", "only local components are upgradable here");
  const oldPath = join(root, entry.path || "");
  if (!inside(root, oldPath)) throw new ComponentError("COMPONENT_PATH_ESCAPES", entry.path);
  await stat(oldPath);
  const oldSha = await hashFile(oldPath);
  if (oldSha !== entry.sha256) {
    throw new ComponentError("COMPONENT_STATE_DRIFT", "installed bytes no longer match component index", {
      expected: entry.sha256, actual: oldSha,
    });
  }
  let oldDescriptor = entry.descriptor;
  if (!oldDescriptor) {
    try { oldDescriptor = await inspectJar(oldPath); } catch (e) {
      throw new ComponentError("COMPONENT_DESCRIPTOR_MISSING", "legacy component has no descriptor and old jar is unreadable");
    }
  }
  const oldIdentity = descriptorIdentity(oldDescriptor, entry.kind);
  if (!oldIdentity) throw new ComponentError("COMPONENT_DESCRIPTOR_MISSING", "old component descriptor id/name missing");
  const newIdentity = descriptorIdentity(descriptor, entry.kind);
  if (!newIdentity) throw new ComponentError("COMPONENT_DESCRIPTOR_MISSING", "new component descriptor id/name missing");
  if (newIdentity !== oldIdentity) {
    throw new ComponentError("COMPONENT_DESCRIPTOR_MISMATCH", "new descriptor is a different component", {
      old: oldIdentity, new: newIdentity,
    });
  }
  const srcStat = await stat(sourcePath);
  if (!srcStat.isFile()) throw new ComponentError("COMPONENT_SOURCE_INVALID", "source is not a file");
  if (size !== undefined && srcStat.size !== size) throw new ComponentError("SIZE_MISMATCH", "source size mismatch");
  const actual = await hashFile(sourcePath);
  if (actual !== sha256) throw new ComponentError("HASH_MISMATCH", `source hash ${actual} != ${sha256}`);

  const kindDir = join(root, COMPONENT_DIRS[entry.kind]);
  await assertSafeDir(root, kindDir);
  // Preserve the existing managed filename; incoming filename must not acquire
  // another component's file (plain/.disabled aliases included).
  const file = safeFileName(entry.file || fileName || `component-${sha256.slice(0, 12)}.jar`);
  const dest = join(kindDir, entry.enabled ? file : `${file}.disabled`);
  if (!inside(root, dest)) throw new ComponentError("COMPONENT_PATH_ESCAPES", dest);
  const targetAliases = nameAliases(file);
  const tracked = new Set();
  for (const [cid, other] of Object.entries(index.components)) {
    if (cid === id || !other.path) continue;
    for (const alias of nameAliases(other.path.split("/").pop())) tracked.add(alias);
  }
  for (const alias of targetAliases) {
    if (tracked.has(alias)) {
      throw new ComponentError("COMPONENT_FILENAME_COLLISION", "target filename aliases another managed component", {
        alias,
      });
    }
  }
  for (const name of await readdir(kindDir)) {
    if (!targetAliases.has(managedName(name))) continue;
    const existing = join(kindDir, name);
    if (normalizedPath(existing) !== normalizedPath(oldPath)) {
      throw new ComponentError("COMPONENT_FILENAME_COLLISION", "target filename exists as a plain/disabled alias", {
        name,
      });
    }
  }
  const destStat = await lstatOrNull(dest);
  if (destStat && normalizedPath(dest) !== normalizedPath(oldPath)) {
    throw new ComponentError("COMPONENT_FILENAME_COLLISION", "target already exists", {});
  }
  if (destStat?.isSymbolicLink()) {
    throw new ComponentError("COMPONENT_PATH_SYMLINK", "target file is a symlink");
  }
  if (destStat && !destStat.isFile()) {
    throw new ComponentError("COMPONENT_PATH_INVALID", "target path is not a regular file");
  }
  const tmp = join(kindDir, `.partial-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}`);
  const backupDir = join(root, ".mc-backups", "components", new Date().toISOString().replace(/[:.]/g, "-"));
  await assertSafeDir(root, join(root, ".mc-backups", "components"));
  let backupPath = null;
  let newPublished = false;
  try {
    await copyFileImpl(sourcePath, tmp);
    const copiedHash = await hashFile(tmp);
    if (copiedHash !== sha256) throw new ComponentError("HASH_MISMATCH", `copied hash ${copiedHash} != ${sha256}`);
    await fsyncFile(tmp);
    await mkdir(backupDir, { recursive: true, mode: 0o700 });
    backupPath = join(backupDir, basename(oldPath));
    await copyFileImpl(oldPath, backupPath);
    await fsyncFile(backupPath);

    await rename(tmp, dest);
    newPublished = true;
    if (oldPath !== dest) await rm(oldPath, { force: true });
    const priorState = normalizeComponentState(entry);
    const next = {
      ...entry,
      file,
      path: relative(root, dest).split(sep).join("/"),
      sha256,
      size: (await stat(dest)).size,
      version: descriptor?.version ?? entry.version,
      descriptor: descriptor ?? entry.descriptor ?? null,
      enabled: entry.enabled,
      history: [...(entry.history || [])],
    };
    next.history.push({
      action: "upgrade",
      sha256,
      file,
      at: new Date().toISOString(),
      // New rows use instance-relative backup references; legacy absolute rows stay readable.
      backupPath: backupPath ? relative(root, backupPath).split(sep).join("/") : null,
      priorState,
      state: normalizeComponentState(next),
    });
    index.components[id] = next;
    await writeIndexImpl(root, index);
    return next;
  } catch (e) {
    await rm(tmp, { force: true }).catch(() => {});
    if (newPublished) {
      try {
        if (backupPath) await copyFileImpl(backupPath, oldPath);
        await fsyncDir(kindDir);
        if (oldPath !== dest) await rm(dest, { force: true });
        await writeIndexImpl(root, indexBefore);
      } catch (restoreError) {
        e.restoreError = { code: restoreError.code || "RESTORE_FAILED" };
        e.pairInconsistent = true;
        e.recovery = {
          code: "COMPONENT_RECOVERY_BACKUP_PRESERVED",
          backupPreserved: true,
          reconcileRequired: true,
        };
      }
    }
    throw e;
  }
}

function recordId(component) {
  const source = component.source || "manual";
  const project = component.project?.id || component.project?.slug || component.projectId || "unknown";
  const base = String(project).startsWith(`${source}:`) ? String(project) : `${source}:${project}`;
  return base.replace(/[^a-zA-Z0-9:._-]/g, "_");
}

/**
 * Install a verified file into an instance. `sourcePath` must already be
 * hash-verified by the caller; this function re-hashes before/after copy.
 */
export async function installComponent({
  instanceRoot,
  kind,
  sourcePath,
  fileName,
  sha256,
  size = undefined,
  component = {},
  enable = true,
  expectedRevision,
  newProject,
  copyFileImpl = copyFile,
  writeIndexImpl = writeIndex,
}) {
  if (!COMPONENT_DIRS[kind]) throw new ComponentError("COMPONENT_KIND_INVALID", `unknown kind: ${kind}`);
  if (!SHA256_RE.test(String(sha256))) throw new ComponentError("HASH_MISSING", "sha256 is required");
  const root = resolve(instanceRoot);
  const st = await stat(sourcePath);
  if (!st.isFile()) throw new ComponentError("COMPONENT_SOURCE_INVALID", "source is not a file");
  if (size !== undefined && st.size !== size) throw new ComponentError("SIZE_MISMATCH", "source size mismatch");
  const actual = await hashFile(sourcePath);
  if (actual !== sha256) throw new ComponentError("HASH_MISMATCH", `source hash ${actual} != ${sha256}`);

  const dir = join(root, COMPONENT_DIRS[kind]);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const file = safeFileName(fileName || `component-${sha256.slice(0, 12)}.jar`);
  const dest = join(dir, enable ? file : `${file}.disabled`);
  if (!inside(root, dest)) throw new ComponentError("COMPONENT_PATH_ESCAPES", dest);

  const checked = expectedRevision !== undefined;
  const snapshot = checked ? await readVerifiedComponent(join(root, INDEX), 8 * 1024 ** 2) : null;
  const index = newProject?.index ?? (checked ? JSON.parse(snapshot.buffer.toString("utf8")) : await readIndex(root));
  const id = recordId(component);
  const prev = index.components[id];
  if (newProject && Object.hasOwn(index.components, id)) {
    throw new ComponentError("COMPONENT_PROJECT_EXISTS", "此项目已有安装记录，前置安装不会覆盖已有项目。");
  }
  const changed = () => new ComponentError("COMPONENT_STATE_DRIFT", "组件已变化，请重新检查更新。");
  if (checked && (!prev?.path || prev.id !== id || prev.kind !== kind ||
      prev.enabled !== enable || removalRevision(prev) !== expectedRevision)) throw changed();
  // A new install (or re-install with a different filename) must not clobber
  // another managed component through plain/.disabled/case/Unicode aliases.
  await assertSafeDir(root, dir);
  const targetAliases = nameAliases(file);
  for (const [cid, other] of Object.entries(index.components)) {
    if (cid === id || !other.path) continue;
    for (const alias of nameAliases(other.path.split("/").pop())) {
      if (targetAliases.has(alias)) {
        throw new ComponentError("COMPONENT_FILENAME_COLLISION", "target filename aliases another managed component", { alias });
      }
    }
  }
  for (const name of await readdir(dir)) {
    if (!targetAliases.has(managedName(name))) continue;
    const existing = join(dir, name);
    if (!prev?.path || normalizedPath(existing) !== normalizedPath(join(root, prev.path))) {
      throw new ComponentError("COMPONENT_FILENAME_COLLISION", "target filename exists as a plain/.disabled alias", { name });
    }
  }
  const existingDest = await lstatOrNull(dest);
  if (existingDest && (!prev?.path || normalizedPath(dest) !== normalizedPath(join(root, prev.path)))) {
    throw new ComponentError("COMPONENT_FILENAME_COLLISION", "target already exists", {});
  }
  if (existingDest?.isSymbolicLink()) throw new ComponentError("COMPONENT_PATH_SYMLINK", "target is a symlink");
  if (existingDest && !existingDest.isFile()) throw new ComponentError("COMPONENT_PATH_INVALID", "target is not a regular file");
  const indexBefore = structuredClone(index);
  const backupDir = join(root, ".mc-backups", "components",
    `${new Date().toISOString().replace(/[:.]/g, "-")}-${randomUUID()}`);
  await assertSafeDir(root, join(root, ".mc-backups", "components"));
  let backupPath = null;
  let published = false;
  let oldPath = null;
  const tmp = join(dir, `.partial-${process.pid}-${randomUUID()}.jar`);
  try {
    // Stage and verify the new payload before touching the old file.
    await copyFileImpl(sourcePath, tmp);
    const copiedHash = await hashFile(tmp);
    if (copiedHash !== sha256) {
      throw new ComponentError("HASH_MISMATCH", `copied hash ${copiedHash} != ${sha256}`);
    }
    await fsyncFile(tmp);

    if (prev?.path) {
      oldPath = join(root, prev.path);
      try {
        if (checked) {
          const old = await lstat(oldPath);
          if (!old.isFile() || old.nlink !== 1 || old.size !== prev.size ||
              (oldPath !== dest && normalizedPath(oldPath) === normalizedPath(dest))) throw changed();
        } else await stat(oldPath);
        await mkdir(backupDir, { recursive: true, mode: 0o700 });
        backupPath = join(backupDir, basename(oldPath));
        await copyFileImpl(oldPath, backupPath);
        await fsyncFile(backupPath);
      } catch (e) {
        if (e.code !== "ENOENT") throw e;
        if (checked) throw changed();
        oldPath = null;
      }
    }

    if (checked) {
      // Both the rollback copy and the still-installed bytes must be the
      // reviewed file. Never turn a disappeared component into a fresh install.
      await verifyRemovalFile(backupPath, prev);
      await verifyRemovalFile(oldPath, prev);
      const current = await readVerifiedComponent(join(root, INDEX), 8 * 1024 ** 2);
      if (current.sha256 !== snapshot.sha256 || (dest !== oldPath && await lstatOrNull(dest))) throw changed();
    }
    if (newProject) {
      // The checked index is the one we will extend. Refuse any receipt
      // drift during staging and publish without rename's overwrite semantics.
      const collision = () => new ComponentError("COMPONENT_FILENAME_COLLISION", "目标文件已存在，请核对已安装组件。");
      if ((await readdir(dir)).some(name => targetAliases.has(managedName(name)))) throw collision();
      await newProject.recheck();
      newProject.reauthorize();
      try { await link(tmp, dest); }
      catch (error) {
        if (error.code === "EEXIST") throw collision();
        throw new ComponentError("COMPONENT_PUBLISH_FAILED", "无法安全写入新文件，请检查实例目录权限和磁盘格式。");
      }
      published = true;
      await rm(tmp);
    } else {
      await rename(tmp, dest);
      published = true;
    }
    if (oldPath && oldPath !== dest) await rm(oldPath, { force: true });
    await fsyncDir(dir);

    const priorState = prev ? normalizeComponentState(prev) : null;
    const entry = {
      id,
      kind,
      source: component.source ?? null,
      project: component.project ?? null,
      version: component.version ?? null,
      file,
      path: relative(root, dest).split(sep).join("/"),
      sha256,
      size: (await stat(dest)).size,
      enabled: enable,
      unverified: component.unverified === true,
      installedAt: new Date().toISOString(),
      license: component.license ?? null,
      descriptor: component.descriptor ?? null,
      artifact: normalizeArtifact(component.artifact, component.source),
      history: [...(prev?.history || [])],
    };
    entry.history.push({
      action: prev ? "upgrade" : "install",
      sha256,
      file,
      at: new Date().toISOString(),
      // New rows use instance-relative backup references; legacy absolute rows stay readable.
      backupPath: backupPath ? relative(root, backupPath).split(sep).join("/") : null,
      ...(priorState ? { priorState } : {}),
      state: normalizeComponentState(entry),
    });
    index.components[id] = entry;
    await writeIndexImpl(root, index);
    return entry;
  } catch (e) {
    await rm(tmp, { force: true }).catch(() => {});
    if (published) {
      // Restore the pre-publish bytes/index by copying the dedicated backup;
      // never delete the backup on a rollback failure.
      try {
        if (backupPath) {
          if (checked) {
            // A managed download can have read-only permissions. Restore via
            // verified replacement, including when the filename is unchanged.
            try {
              await copyFileImpl(backupPath, tmp);
              await verifyRemovalFile(tmp, prev);
              await fsyncFile(tmp);
              await rename(tmp, oldPath);
            } finally {
              await rm(tmp, { force: true }).catch(() => {});
            }
          } else await copyFileImpl(backupPath, oldPath);
          await fsyncDir(dir);
        } else if (!prev) {
          await rm(dest, { force: true });
        }
        if (oldPath && oldPath !== dest) await rm(dest, { force: true });
        await writeIndexImpl(root, indexBefore);
      } catch (restoreError) {
        e.restoreError = { code: restoreError.code || "RESTORE_FAILED" };
        e.pairInconsistent = true;
        e.recovery = { code: "COMPONENT_RECOVERY_BACKUP_PRESERVED", backupPreserved: true };
      }
    }
    throw e;
  }
}

/** Rename `<file>` <-> `<file>.disabled`; record the state. */
export async function setComponentEnabled({
  instanceRoot, id, enabled, renameImpl = rename, writeIndexImpl = writeIndex,
}) {
  const root = resolve(instanceRoot);
  const index = await readIndex(root);
  const indexBefore = structuredClone(index);
  const entry = index.components[id];
  if (!entry) throw new ComponentError("COMPONENT_NOT_FOUND", `component not found: ${id}`);
  const current = join(root, entry.path);
  const active = current.endsWith(".disabled") ? current.slice(0, -".disabled".length) : current;
  const disabled = `${active}.disabled`;
  const source = enabled ? disabled : active;
  const target = enabled ? active : disabled;
  const shouldMove = enabled ? !entry.enabled : entry.enabled;
  if (shouldMove) await renameImpl(source, target);
  entry.enabled = enabled;
  entry.path = relative(root, enabled ? active : disabled).split(sep).join("/");
  entry.updatedAt = new Date().toISOString();
  // Keep the latest per-version state in sync on enable/disable (path/enabled).
  if (Array.isArray(entry.history) && entry.history.length > 0) {
    entry.history.at(-1).state = normalizeComponentState(entry);
  }
  try {
    await writeIndexImpl(root, index);
    return entry;
  } catch (e) {
    if (shouldMove) {
      try {
        await renameImpl(target, source);
        await writeIndexImpl(root, indexBefore);
      } catch (restoreError) {
        e.restoreError = { code: restoreError.code || "RESTORE_FAILED" };
        e.pairInconsistent = true;
        e.recovery = { code: "COMPONENT_RECOVERY_FILE_INDEX_MISMATCH", preserved: true };
      }
    }
    throw e;
  }
}

/** Restore the newest backup of a component (upgrade rollback). */
export async function rollbackComponent({
  instanceRoot, id, copyFileImpl = copyFile, renameImpl = rename, writeIndexImpl = writeIndex, journal = null,
}) {
  const root = resolve(instanceRoot);
  const index = await readIndex(root);
  const indexBefore = structuredClone(index);
  const entry = index.components[id];
  if (!entry) throw new ComponentError("COMPONENT_NOT_FOUND", `component not found: ${id}`);
  const history = entry.history || [];
  // Idempotence/no-write: only the latest upgrade checkpoint may be rolled back.
  // A successful rollback appends an action=rollback entry; a repeated rollback
  // must fail before any snapshot/journal/index/file mutation.
  const latest = history.at(-1);
  if (!latest || latest.action !== "upgrade" || !latest.backupPath) {
    throw new ComponentError("COMPONENT_NO_BACKUP", "no unconsumed upgrade backup to roll back to");
  }
  const lastIndex = history.length - 1;
  const last = history[lastIndex];
  const previous = history[lastIndex - 1] ?? null;
  const expectedOld = previous?.sha256 ?? null;
  if (!expectedOld) throw new ComponentError("COMPONENT_ROLLBACK_AMBIGUOUS", "backup has no previous history sha");
  const backupRef = await cleanBackupReference(root, last.backupPath);
  const livePath = safeStatePath(entry.path);
  if (!livePath) throw new ComponentError("COMPONENT_ROLLBACK_AMBIGUOUS", "component path is unsafe");
  const currentPath = join(root, livePath);
  if (!inside(root, currentPath)) throw new ComponentError("COMPONENT_PATH_ESCAPES", currentPath);
  await assertNoSymlinkAncestors(root, currentPath);

  // Verified FD read of live bytes (regular/nlink=1/bounded/O_NOFOLLOW); never a plain pathname re-open later.
  let current;
  try { current = await readVerifiedComponent(currentPath); }
  catch (e) {
    if (e instanceof ComponentError) throw e;
    throw new ComponentError("COMPONENT_ROLLBACK_AMBIGUOUS", "current component is unreadable");
  }
  if (current.sha256 !== entry.sha256) {
    throw new ComponentError("COMPONENT_STATE_DRIFT", "installed bytes no longer match component index", {
      expected: entry.sha256, actual: current.sha256,
    });
  }

  // Verified FD read of the backup; inspect a manager temp written from those exact bytes.
  const backup = await readVerifiedComponent(backupRef.abs);
  if (backup.sha256 !== expectedOld) {
    throw new ComponentError("COMPONENT_ROLLBACK_AMBIGUOUS", "backup bytes do not match previous history");
  }
  let backupDescriptor = null;
  try {
    backupDescriptor = normalizeDescriptor(
      await inspectVerifiedComponentBuffer(root, backup.buffer, backup.sha256, backup.size)
    );
  } catch {
    // Descriptor unavailable for legacy/plain payloads; bytes/size/path are still
    // verified separately. A prior state that claims a descriptor will refuse below.
    backupDescriptor = null;
  }

  let prior = null;
  let provenance = "snapshot";
  if (last.priorState) {
    prior = normalizeStateOrNull(last.priorState);
    if (!prior) throw new ComponentError("COMPONENT_ROLLBACK_AMBIGUOUS", "prior state is invalid");
    if (prior.sha256 !== backup.sha256 || prior.sha256 !== expectedOld) {
      throw new ComponentError("COMPONENT_ROLLBACK_AMBIGUOUS", "prior state sha does not match backup/history");
    }
    if (prior.size !== backup.size) throw new ComponentError("COMPONENT_ROLLBACK_AMBIGUOUS", "prior state size does not match backup");
    if (!backupDescriptor) {
      // Legacy plain/unknown synthetic payload: bytes/size/path are verified, but
      // no descriptor exists to compare. Keep descriptor unknown instead of
      // inferring from current v2 metadata; fail only if prior claimed a descriptor.
      if (prior.descriptor) {
        throw new ComponentError("COMPONENT_ROLLBACK_AMBIGUOUS", "backup descriptor is unreadable");
      }
      prior.unverified = true;
      provenance = "legacy-derived-unknown";
    } else if (prior.descriptor) {
      if (descriptorsConflict(prior.descriptor, backupDescriptor)) {
        throw new ComponentError("COMPONENT_ROLLBACK_AMBIGUOUS", "prior state descriptor does not match backup");
      }
    } else {
      // Legacy/partial state lacks descriptor: use only the bytes-verified backup
      // descriptor and mark provenance unknown; never infer from the current record.
      prior.descriptor = backupDescriptor;
      prior.version = backupDescriptor.version ?? prior.version;
      prior.unverified = true;
      provenance = "legacy-derived-unknown";
    }
    if (previous?.state) {
      const previousState = normalizeStateOrNull(previous.state);
      if (!previousState || previousState.sha256 !== prior.sha256 || previousState.size !== prior.size) {
        throw new ComponentError("COMPONENT_ROLLBACK_AMBIGUOUS", "prior state does not match previous history");
      }
      if (previousState.descriptor && descriptorsConflict(previousState.descriptor, prior.descriptor)) {
        throw new ComponentError("COMPONENT_ROLLBACK_AMBIGUOUS", "prior descriptor does not match previous history");
      }
      // Deployment fields (path/file/enabled) are independent of artifact version;
      // only artifact metadata/old receipt must match previous history.
      for (const key of receiptFields) {
        if (JSON.stringify(previousState[key]) !== JSON.stringify(prior[key])) {
          throw new ComponentError("COMPONENT_ROLLBACK_AMBIGUOUS", `prior ${key} does not match previous history`);
        }
      }
    }
    if (prior.provenance === "legacy-derived-unknown") provenance = "legacy-derived-unknown";
  } else {
    // Legacy rows without snapshot: only verified backup bytes + descriptor are
    // allowed. If previous history already has state, missing priorState is a
    // mismatch and MUST refuse (never infer).
    if (previous?.state) throw new ComponentError("COMPONENT_ROLLBACK_AMBIGUOUS", "previous history exists but upgrade prior state is missing");
    const baseOf = (value) => basename(String(value || "")).replace(/\.disabled$/i, "");
    if (baseOf(backupRef.abs) !== baseOf(entry.path)) {
      throw new ComponentError("COMPONENT_ROLLBACK_AMBIGUOUS", "backup managed base does not match current managed path");
    }
    prior = {
      format: STATE_FORMAT,
      capturedAt: new Date().toISOString(),
      sha256: backup.sha256,
      size: backup.size,
      version: backupDescriptor.version ?? null,
      file: entry.file,
      path: entry.path,
      enabled: entry.enabled,
      source: null,
      descriptor: backupDescriptor,
      project: null,
      license: null,
      artifact: null,
      unverified: true,
      provenance: "legacy-derived-unknown",
    };
    provenance = "legacy-derived-unknown";
  }
  // Deployment state is independent of artifact version: keep current exact path/file/enabled.
  // Only artifact fields are restored; prior path/file/enabled are historical context.
  if (!entry.path || !entry.file) {
    throw new ComponentError("COMPONENT_ROLLBACK_AMBIGUOUS", "current deployment path/file is not exact");
  }
  const kindDirRel = COMPONENT_DIRS[entry.kind];
  if (!kindDirRel || dirname(entry.path).split(sep).join("/") !== kindDirRel.split(sep).join("/")) {
    throw new ComponentError("COMPONENT_ROLLBACK_AMBIGUOUS", "current path is outside the managed component directory");
  }
  const currentBase = basename(entry.path);
  const expectedCurrentBase = entry.enabled ? entry.file : `${entry.file}.disabled`;
  if (currentBase !== expectedCurrentBase) {
    throw new ComponentError("COMPONENT_ROLLBACK_AMBIGUOUS", "current enabled/path is not exact");
  }
  // Always inspect the verified current live bytes and compare with index metadata.
  // A stale entry.descriptor (same identity, different version/fields) must fail closed;
  // only a genuinely descriptor-less legacy receipt may use the verified live descriptor.
  let actualCurrentDescriptor = null;
  try {
    actualCurrentDescriptor = normalizeDescriptor(
      await inspectVerifiedComponentBuffer(root, current.buffer, current.sha256, current.size)
    );
  } catch { actualCurrentDescriptor = null; }
  const indexedCurrentDescriptor = normalizeDescriptor(entry.descriptor);
  let currentDescriptor = indexedCurrentDescriptor;
  if (indexedCurrentDescriptor) {
    if (!actualCurrentDescriptor) {
      throw new ComponentError("COMPONENT_ROLLBACK_AMBIGUOUS", "current descriptor metadata is unverifiable");
    }
    if (descriptorsConflict(indexedCurrentDescriptor, actualCurrentDescriptor)) {
      throw new ComponentError("COMPONENT_STATE_DRIFT", "current descriptor metadata no longer matches verified bytes");
    }
  } else {
    if (entry.descriptor != null) throw new ComponentError("COMPONENT_ROLLBACK_AMBIGUOUS", "current descriptor metadata is invalid");
    currentDescriptor = actualCurrentDescriptor;
  }
  const currentIdentity = logicalIdentity(currentDescriptor, entry.kind);
  const backupIdentity = logicalIdentity(backupDescriptor, entry.kind);
  const priorIdentity = logicalIdentity(prior.descriptor, entry.kind);
  if (!backupIdentity) throw new ComponentError("COMPONENT_ROLLBACK_AMBIGUOUS", "backup descriptor identity is missing");
  if (currentIdentity && currentIdentity !== backupIdentity) {
    throw new ComponentError("COMPONENT_ROLLBACK_AMBIGUOUS", "backup is a different logical artifact than current");
  }
  if (priorIdentity && priorIdentity !== backupIdentity) {
    throw new ComponentError("COMPONENT_ROLLBACK_AMBIGUOUS", "prior state is a different logical artifact than backup");
  }
  if (!currentIdentity) {
    throw new ComponentError("COMPONENT_ROLLBACK_AMBIGUOUS", "current descriptor identity is missing");
  }
  // Legacy logical base: strip .disabled; exact current basename remains deployment target.
  const dest = currentPath;
  if (!inside(root, dest)) throw new ComponentError("COMPONENT_PATH_ESCAPES", dest);
  await assertNoSymlinkAncestors(root, dest);

  const indexBeforeSha256 = (await readVerifiedComponent(join(root, INDEX))).sha256;
  const indexGeneration = Number.isInteger(index.indexGeneration) ? index.indexGeneration : 0;
  const journalOld = { sha256: current.sha256, size: current.size, indexGeneration };
  const journalNew = { sha256: prior.sha256, size: prior.size, indexGeneration };
  const txnId = journal?.intent ? randomUUID() : null;
  if (journal?.intent) {
    // Intent is written after all validation and before the first durable mutation.
    await journal.intent({
      txnId,
      instanceId: entry.instanceId ?? undefined,
      componentId: id,
      kind: entry.kind,
      old: journalOld,
      new: journalNew,
      indexBeforeSha256,
    });
  }

  const backupComponentsRoot = join(root, ".mc-backups", "components");
  await assertSafeDir(root, backupComponentsRoot);

  const snapshotDir = join(backupComponentsRoot,
    `${new Date().toISOString().replace(/[:.]/g, "-")}-rollback-${randomUUID()}`);
  const snapshot = join(snapshotDir, basename(currentPath));
  const tmp = `${dest}.rollback-${process.pid}-${randomUUID()}`;
  let snapshotPreserved = false;
  let snapshotDirCreated = false;
  let published = false;
  let indexWritten = false;
  try {
    await mkdir(snapshotDir, { mode: 0o700 });
    snapshotDirCreated = true;
    // Archive the exact verified live bytes into manager-owned snapshot and re-verify.
    await writeFileAtomic(snapshot, current.buffer, 0o600);
    const snapshotBytes = await readVerifiedComponent(snapshot);
    if (snapshotBytes.sha256 !== current.sha256 || snapshotBytes.size !== current.size) {
      throw new ComponentError("COMPONENT_ROLLBACK_AMBIGUOUS", "current snapshot hash/size changed");
    }
    snapshotPreserved = true;
    // Stage old bytes in the destination directory; write exactly the verified buffer.
    await writeFile(tmp, backup.buffer, { mode: 0o600, flag: "wx" });
    await fsyncFile(tmp);
    const staged = await readVerifiedComponent(tmp);
    if (staged.sha256 !== prior.sha256 || staged.size !== prior.size) {
      throw new ComponentError("HASH_MISMATCH", "backup hash does not match previous history");
    }
    await renameImpl(tmp, dest);
    published = true;
    await fsyncDir(dirname(dest));
    // Deployment state (path/file/enabled) is independent of artifact version and
    // is deliberately kept as the current live state. Restore artifact fields only.
    entry.sha256 = prior.sha256;
    entry.size = prior.size;
    entry.version = prior.version;
    entry.descriptor = prior.descriptor;
    entry.source = prior.source;
    entry.project = prior.project;
    entry.license = prior.license;
    entry.artifact = prior.artifact;
    entry.unverified = prior.unverified;
    entry.history.push({
      action: "rollback",
      sha256: prior.sha256,
      file: entry.file,
      at: new Date().toISOString(),
      backupPath: null,
      state: normalizeComponentState(entry, { provenance }),
    });
    await writeIndexImpl(root, index);
    indexWritten = true;
    // Terminal only after index write + physical target hash/size verification.
    const physical = await readVerifiedComponent(dest);
    if (physical.sha256 !== prior.sha256 || physical.size !== prior.size) {
      throw new ComponentError("COMPONENT_ROLLBACK_AMBIGUOUS", "restored file hash/size does not match prior state");
    }
    if (journal?.committed) {
      const indexAfterSha256 = (await readVerifiedComponent(join(root, INDEX))).sha256;
      await journal.committed({
        txnId: randomUUID(),
        intentTxnId: txnId,
        instanceId: entry.instanceId ?? undefined,
        componentId: id,
        kind: entry.kind,
        old: journalOld,
        new: { sha256: physical.sha256, size: physical.size, indexGeneration },
        indexBeforeSha256,
        indexAfterSha256,
      });
    }
    return entry;
  } catch (e) {
    await rm(tmp, { force: true }).catch(() => {});
    try {
      if (published && !indexWritten) {
        // Known exception before index commit: restore verified pre-publish bytes/index.
        await writeFileAtomic(currentPath, current.buffer, 0o600);
        await fsyncDir(dirname(currentPath));
        await writeIndexImpl(root, indexBefore);
      } else if (!published && snapshotDirCreated) {
        // No live/index mutation; cleanup only this run's exact scratch file/dir (non-recursive).
        await rm(snapshot, { force: true }).catch(() => {});
        await rmdir(snapshotDir).catch((err) => { if (err.code !== "ENOENT" && err.code !== "ENOTEMPTY") throw err; });
      }
    } catch (restoreError) {
      e.restoreError = { code: restoreError.code || "RESTORE_FAILED" };
      e.pairInconsistent = true;
      e.recovery = {
        code: "COMPONENT_ROLLBACK_RECOVERY_PRESERVED",
        backupPreserved: true,
        snapshotPreserved,
      };
    }
    throw e;
  }
}

export async function listComponents(instanceRoot) {
  return (await readIndex(resolve(instanceRoot))).components;
}

export function removalRevision(entry) {
  return digest(JSON.stringify(entry));
}

export async function listComponentsForDisplay(instanceRoot, removal) {
  const index = await readIndex(resolve(instanceRoot));
  const pendingId = removal?.componentId;
  const entries = Object.values(index.components);
  if (removal && !Object.hasOwn(index.components, pendingId)) {
    const archived = index.removedComponents?.[removal.txnId]?.component;
    if (archived?.id === pendingId) entries.push(archived);
  }
  return entries.map((entry) => ({
    ...entry,
    removalRevision: removalRevision(entry),
    removalPending: entry.id === pendingId,
  }));
}

function removalCheckpoint(index, component, { txnId, createdAt }) {
  const next = structuredClone(index);
  delete next.components[component.id];
  const backupPath = `.mc-backups/components/${txnId}/artifact`;
  const archive = { component, backupPath, removedAt: createdAt };
  next.removedComponents ??= {};
  next.removedComponents[txnId] = archive;
  return { next, archive };
}

function verifyRemovalReceipt(actual, expected) {
  if (actual.size !== expected.size || actual.sha256 !== expected.sha256) {
    throw new ComponentError("COMPONENT_STATE_DRIFT", "component bytes no longer match the removal checkpoint");
  }
}

async function verifyRemovalFile(path, entry) {
  const fh = await open(path, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK);
  try {
    const st = await fh.stat({ bigint: true });
    if (!st.isFile() || st.nlink !== 1n || st.size !== BigInt(entry.size)) {
      throw new ComponentError("COMPONENT_STATE_DRIFT", "component is not a single-link regular file of the indexed size");
    }
    const hash = createHash("sha256");
    let size = 0;
    for await (const chunk of fh.createReadStream({ autoClose: false })) {
      size += chunk.length;
      if (size > entry.size) throw new ComponentError("COMPONENT_STATE_DRIFT", "component grew during verification");
      hash.update(chunk);
    }
    verifyRemovalReceipt({ size, sha256: hash.digest("hex") }, entry);
    return st;
  } finally {
    await fh.close();
  }
}

/** Complete or resume one confirmed removal under the caller's instance lock. */
export async function removeComponent({
  instanceRoot, instanceId, id, confirmRevision, removal, persist, clear, writeIndexImpl = writeIndex,
}) {
  const root = resolve(instanceRoot);
  const rootStat = await lstat(root, { bigint: true });
  if (!rootStat.isDirectory()) {
    throw new ComponentError("COMPONENT_STATE_DRIFT", "instance root is not a regular directory");
  }
  const rootIdentity = { rootDevice: String(rootStat.dev), rootInode: String(rootStat.ino) };
  if (removal && (removal.rootDevice !== rootIdentity.rootDevice || removal.rootInode !== rootIdentity.rootInode)) {
    throw new ComponentError("COMPONENT_STATE_DRIFT", "instance root changed since removal was confirmed");
  }
  const indexPath = join(root, INDEX);
  await assertNoSymlinkAncestors(root, indexPath);
  if (!await lstatOrNull(indexPath)) throw new ComponentError("COMPONENT_NOT_FOUND", "组件不存在");
  const indexFile = await readVerifiedComponent(indexPath);
  const index = JSON.parse(indexFile.buffer.toString("utf8"));
  const finalized = removal?.indexAfterSha256 === indexFile.sha256;
  if (removal && !finalized && removal.indexBeforeSha256 !== indexFile.sha256) {
    throw new ComponentError("COMPONENT_STATE_DRIFT", "component index changed during removal");
  }
  const active = Object.hasOwn(index.components, id) ? index.components[id] : null;
  if (!removal && !active) {
    // A client can lose the response after the marker is cleared. Verify the
    // exact archived revision and return its original receipt on replay.
    const completed = Object.values(index.removedComponents ?? {}).findLast(({ component }) =>
      component?.id === id && removalRevision(component) === confirmRevision);
    if (completed) {
      const backup = await cleanBackupReference(root, completed.backupPath);
      await verifyRemovalFile(backup.abs, completed.component);
      return completed;
    }
  }
  const entry = finalized ? index.removedComponents?.[removal.txnId]?.component
    : active;
  if (!entry || entry.id !== id) throw new ComponentError("COMPONENT_NOT_FOUND", "组件不存在");
  if (removalRevision(entry) !== confirmRevision) {
    throw new ComponentError("COMPONENT_STATE_DRIFT", "组件记录已变更，请刷新后重新确认移除");
  }
  const dir = Object.hasOwn(COMPONENT_DIRS, entry.kind) && COMPONENT_DIRS[entry.kind];
  const file = safeFileName(entry.file);
  const path = dir && join(dir, entry.enabled ? file : `${file}.disabled`).split(sep).join("/");
  if (!path || path !== entry.path || !SHA256_RE.test(entry.sha256 ?? "") ||
      !Number.isSafeInteger(entry.size) || entry.size < 0) {
    throw new ComponentError("COMPONENT_STATE_DRIFT", "component path or receipt is invalid");
  }
  const current = join(root, path);
  if (Object.values(index.components).some((other) => other.id !== id && other.path &&
      normalizedPath(join(root, other.path)) === normalizedPath(current))) {
    throw new ComponentError("COMPONENT_STATE_DRIFT", "another managed component owns the deployed path");
  }
  await assertNoSymlinkAncestors(root, current);
  const currentStat = await lstatOrNull(current);
  if ((!removal && !currentStat) || (finalized && currentStat)) {
    throw new ComponentError("COMPONENT_STATE_DRIFT", "deployed file presence disagrees with the index checkpoint");
  }
  const live = currentStat ? await verifyRemovalFile(current, entry) : null;

  const checkpoint = removal ?? { instanceId, componentId: id, txnId: randomUUID(),
    createdAt: new Date().toISOString(), indexBeforeSha256: indexFile.sha256, ...rootIdentity };
  const { next, archive } = finalized
    ? { next: index, archive: index.removedComponents[removal.txnId] }
    : removalCheckpoint(index, entry, checkpoint);
  const indexAfterSha256 = finalized ? indexFile.sha256 : digest(serializeIndex(next));
  if (removal && indexAfterSha256 !== removal.indexAfterSha256) {
    throw new ComponentError("COMPONENT_STATE_DRIFT", "proposed index disagrees with the removal checkpoint");
  }
  // Bind both index states before any deployment file is changed.
  await persist({ ...checkpoint, indexAfterSha256 });

  const backup = join(root, ".mc-backups", "components", checkpoint.txnId, "artifact");
  const backupDir = dirname(backup);
  await assertSafeDir(root, backupDir);
  if (!await lstatOrNull(backup)) {
    if (!live) throw new ComponentError("COMPONENT_STATE_DRIFT", "both deployed file and removal backup are missing");
    const stage = join(backupDir, ".partial");
    try {
      await rm(stage, { force: true });
      verifyRemovalReceipt(await copyFileDurable(current, stage), entry);
      await rename(stage, backup);
    } finally {
      await rm(stage, { force: true });
    }
  }
  await verifyRemovalFile(backup, entry);
  // Persist the backup and every potentially new directory before unlinking.
  await fsyncDir(backupDir);
  await fsyncDir(dirname(backupDir));
  await fsyncDir(dirname(dirname(backupDir)));
  await fsyncDir(root);

  if (live) {
    const st = await lstat(current, { bigint: true });
    if (st.dev !== live.dev || st.ino !== live.ino || st.nlink !== 1n ||
        st.size !== live.size || st.mtimeNs !== live.mtimeNs || st.ctimeNs !== live.ctimeNs) {
      throw new ComponentError("COMPONENT_STATE_DRIFT", "deployed file changed before removal");
    }
    await rm(current);
  }
  await fsyncDir(dirname(current));
  if (!finalized) await writeIndexImpl(root, next);
  else await fsyncDir(dirname(indexPath));
  await clear();
  return archive;
}
