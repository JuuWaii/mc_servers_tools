/**
 * Modrinth .mrpack preflight / ImportPlan (read-only).
 * Mirrors docs/SOURCES_LICENSES.md §3 and the Python M0 prototype, but uses
 * the audited yauzl path in zip.mjs.
 */

import { stat } from "node:fs/promises";
import { basename } from "node:path";

import { hashFile } from "../sources/cache.mjs";

import { listEntries, normaliseEntryPath, readEntryBuffer, ZIP_LIMITS } from "./zip.mjs";
import { classifyReservedPath, reservedWarning } from "./reserved.mjs";

export const MRPACK_INDEX = "modrinth.index.json";
export const MODRINTH_DOWNLOAD_HOSTS = ["cdn.modrinth.com"];
const LOADER_KEYS = new Set(["fabric-loader", "forge", "neoforge", "quilt-loader"]);
const SIDES = new Set(["required", "optional", "unsupported"]);
const EXECUTABLE_SUFFIXES = [".jar", ".sh", ".command", ".bat", ".cmd", ".ps1", ".exe", ".dylib", ".so"];

export class ImportPlanError extends Error {
  constructor(code, message, detail = undefined) {
    super(message);
    this.name = "ImportPlanError";
    this.code = code;
    this.detail = detail;
  }
}

function warning(code, message, detail) {
  return { code, message, ...(detail ? { detail } : {}) };
}

function blocker(code, message, detail) {
  return { code, message, ...(detail ? { detail } : {}) };
}

function parseEula(text) {
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (trimmed.startsWith("#") || !trimmed.includes("=")) continue;
    const [k, ...rest] = trimmed.split("=");
    if (k.trim().toLowerCase() === "eula") return rest.join("=").trim().toLowerCase();
  }
  return null;
}

function parseDownloadUrl(raw, allowedHosts) {
  let u;
  try {
    u = new URL(raw);
  } catch {
    return { ok: false, problem: "malformed URL" };
  }
  if (u.protocol !== "https:") return { ok: false, problem: "not https" };
  if (u.username || u.password) return { ok: false, problem: "credentials in URL" };
  if (u.port && u.port !== "443") return { ok: false, problem: `port ${u.port}` };
  if (!allowedHosts.includes(u.hostname)) {
    return { ok: false, problem: `host not allowlisted: ${u.hostname}` };
  }
  return { ok: true, url: u.toString(), host: u.hostname };
}

/**
 * Inspect a local .mrpack and return a plan. Never downloads, extracts, writes
 * or executes anything.
 */
export async function inspectMrpack(file, {
  limits = {},
  allowedDownloadHosts = MODRINTH_DOWNLOAD_HOSTS,
} = {}) {
  const plan = {
    format: "modrinth-mrpack",
    generatedAt: new Date().toISOString(),
    source: { kind: "file", path: file },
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
  const st = await stat(file);
  plan.archive = {
    path: file,
    size: st.size,
    sha256: await hashFile(file),
  };
  plan.sourceBoundary = {
    format: "modrinth-mrpack",
    archiveSha256: plan.archive.sha256,
    noCrossSourceMerge: true,
    instanceScoped: true,
  };
  // listEntries is a separate pass; the archive is streamed, never loaded whole.
  let listed;
  try {
    listed = await listEntries(file, limits);
  } catch (e) {
    const code = /relative path|absolute path/i.test(e.message)
      ? "ARCHIVE_UNSAFE_PATH"
      : "ARCHIVE_INVALID";
    plan.blockers.push(blocker(code, e.message));
    return plan;
  }
  plan.warnings.push(...listed.warnings);
  plan.blockers.push(...listed.blockers);
  const entries = listed.entries;

  // Overrides layers.
  for (const { entry, path } of entries) {
    let layer = null;
    let rel = null;
    for (const [prefix, tag] of [
      ["overrides/", "base"],
      ["server-overrides/", "server"],
      ["client-overrides/", "client"],
    ]) {
      if (path.startsWith(prefix)) {
        layer = tag;
        rel = path.slice(prefix.length);
        break;
      }
    }
    if (!layer) {
      if (path !== MRPACK_INDEX) {
        plan.warnings.push(warning("ARCHIVE_IGNORED_ENTRY", `${path}: ignored`));
      }
      continue;
    }
    const reserved = classifyReservedPath(rel);
    if (reserved) {
      plan.excluded.push({ path: rel, size: entry.uncompressedSize, reason: reserved.reason });
      plan.warnings.push(reservedWarning(reserved, rel));
      continue;
    }
    plan.overrides[layer === "base" ? "base" : layer === "server" ? "server" : "clientIgnored"]
      .push({ path: rel, size: entry.uncompressedSize, raw: entry.fileName });
    const base = basename(rel).toLowerCase();
    if (base === "eula.txt" && layer !== "client") {
      plan.overrides.eulaFile = true;
      try {
        const text = (await readEntryBuffer(file, entry.fileName, 8192)).toString("utf8");
        plan.overrides.eulaValue = parseEula(text);
        if (plan.overrides.eulaValue === "true") {
          plan.warnings.push(warning(
            "PACK_EULA_TRUE",
            "整合包自带 eula=true；导入器不得代签，只隔离记录，启动前由用户明确同意 Minecraft EULA"
          ));
        }
      } catch {
        plan.warnings.push(warning("PACK_EULA_UNREADABLE", `${rel}: cannot parse eula.txt`));
      }
    }
    if (layer !== "client" && EXECUTABLE_SUFFIXES.some((s) => base.endsWith(s))) {
      plan.warnings.push(warning(
        "OVERRIDE_EXECUTABLE",
        `${rel}: binary/executable in overrides; never run automatically`
      ));
    }
  }

  // Index schema.
  let index;
  try {
    const raw = await readEntryBuffer(file, MRPACK_INDEX, 8 * 1024 * 1024);
    index = JSON.parse(raw.toString("utf8"));
  } catch (e) {
    plan.blockers.push(blocker(e.code || "MRPACK_INDEX_INVALID", e.message));
    return plan;
  }
  if (index.formatVersion !== 1) {
    plan.blockers.push(blocker("UNSUPPORTED_FORMAT_VERSION", `formatVersion=${index.formatVersion}`));
  }
  if (index.game !== "minecraft") {
    plan.blockers.push(blocker("UNSUPPORTED_GAME", `game=${index.game}`));
  }
  if (typeof index.name !== "string" || !index.name.trim()) {
    plan.blockers.push(blocker("MRPACK_INDEX_INVALID", "name is required"));
  }
  if (typeof index.versionId !== "string" || !index.versionId.trim()) {
    plan.blockers.push(blocker("MRPACK_INDEX_INVALID", "versionId is required"));
  }
  plan.name = index.name;
  plan.versionId = index.versionId;
  const deps = index.dependencies;
  if (!deps || typeof deps !== "object" || typeof deps.minecraft !== "string") {
    plan.blockers.push(blocker("MRPACK_DEPENDENCIES_INVALID", "dependencies.minecraft is required"));
  } else {
    plan.game.minecraft = deps.minecraft;
    const loaders = Object.keys(deps).filter((k) => LOADER_KEYS.has(k));
    const unknown = Object.keys(deps).filter((k) => k !== "minecraft" && !LOADER_KEYS.has(k));
    if (loaders.length > 1) {
      plan.blockers.push(blocker("LOADER_CONFLICT", `multiple loaders: ${loaders.join(",")}`));
    } else if (loaders.length === 0) {
      plan.loader = { kind: "vanilla", version: null, resolved: false };
      plan.warnings.push(warning("NO_LOADER", "dependencies 未声明 loader，按 Vanilla 处理"));
    } else {
      plan.loader = { kind: loaders[0], version: deps[loaders[0]], resolved: false };
    }
    for (const k of unknown) {
      plan.warnings.push(warning("UNKNOWN_DEPENDENCY", `未知依赖键 ${k}，不自动安装`));
    }
  }

  if (!Array.isArray(index.files)) {
    plan.blockers.push(blocker("MRPACK_INDEX_INVALID", "files must be an array"));
    return plan;
  }
  const seen = new Map();
  let downloadBytes = 0;
  let installBytes = 0;
  for (let i = 0; i < index.files.length; i++) {
    const f = index.files[i];
    if (!f || typeof f !== "object") {
      plan.blockers.push(blocker("MRPACK_INDEX_INVALID", `files[${i}] not an object`));
      continue;
    }
    let rel;
    try {
      rel = normaliseEntryPath(f.path);
    } catch (e) {
      plan.blockers.push(blocker("ARCHIVE_UNSAFE_PATH", `files[${i}].path: ${e.message}`));
      continue;
    }
    const reserved = classifyReservedPath(rel);
    if (reserved) {
      plan.excluded.push({ path: rel, size: f.fileSize ?? 0, reason: reserved.reason });
      plan.warnings.push(reservedWarning(reserved, rel));
      continue;
    }
    const key = rel.toLowerCase();
    if (seen.has(key)) {
      plan.blockers.push(blocker("MRPACK_DUPLICATE_PATH", `files[${i}] duplicates ${seen.get(key)}`));
    }
    seen.set(key, rel);
    const env = (f.env && typeof f.env === "object") ? f.env : {};
    const cside = env.client ?? "required";
    const sside = env.server ?? "required";
    if (!SIDES.has(cside) || !SIDES.has(sside)) {
      plan.blockers.push(blocker("MRPACK_ENV_INVALID", `${rel}: invalid env ${JSON.stringify(env)}`));
      continue;
    }
    if (!f.env) {
      plan.warnings.push(warning("ENV_UNDECLARED", `${rel}: no env, treated as both sides`));
    }
    const hashes = f.hashes && typeof f.hashes === "object" ? f.hashes : {};
    const sha1 = typeof hashes.sha1 === "string" ? hashes.sha1.toLowerCase() : null;
    const sha512 = typeof hashes.sha512 === "string" ? hashes.sha512.toLowerCase() : null;
    if (!sha1 || sha1.length !== 40) {
      plan.blockers.push(blocker("HASH_MISSING", `${rel}: sha1 missing/invalid`));
      continue;
    }
    if (!sha512 || sha512.length !== 128) {
      plan.warnings.push(warning("HASH_WEAK", `${rel}: sha512 missing/invalid`));
    }
    const downloads = Array.isArray(f.downloads) ? f.downloads : [];
    if (downloads.length === 0 && sside !== "unsupported") {
      plan.blockers.push(blocker("DOWNLOAD_MISSING", `${rel}: no download URL`));
    }
    const cleanUrls = [];
    for (const u of downloads) {
      if (typeof u !== "string") {
        plan.blockers.push(blocker("DOWNLOAD_INVALID", `${rel}: non-string URL`));
        continue;
      }
      const parsed = parseDownloadUrl(u, allowedDownloadHosts);
      if (!parsed.ok) {
        plan.blockers.push(blocker("URL_NOT_ALLOWED", `${rel}: ${parsed.problem}`));
      } else {
        cleanUrls.push(parsed.url);
      }
    }
    let size = Number.isInteger(f.fileSize) && f.fileSize >= 0 ? f.fileSize : null;
    if (size === null) plan.warnings.push(warning("SIZE_MISSING", `${rel}: fileSize missing`));
    let action = "install";
    let reason = null;
    if (sside === "unsupported") {
      action = "skip";
      reason = "server-unsupported";
    } else if (sside === "optional") {
      action = "optional";
      reason = "server-optional";
    }
    if (reason) plan.skipped.push({ path: rel, reason });
    if (action === "install") {
      downloadBytes += size || 0;
      installBytes += size || 0;
    }
    plan.files.push({
      path: rel,
      env: { client: cside, server: sside },
      action,
      size,
      sha1,
      sha512,
      downloads: cleanUrls,
    });
    // Keep non-standard digest declarations local to this inspected plan.
    // Extra algorithms must not silently disappear when reusing bytes.
    if (Object.keys(hashes).some(key => key !== "sha1" && key !== "sha512")) {
      Object.defineProperty(plan.files.at(-1), "packHashes", { value: hashes });
    }
  }
  const baseSize = plan.overrides.base.reduce((n, o) => n + o.size, 0);
  const serverSize = plan.overrides.server.reduce((n, o) => n + o.size, 0);
  installBytes += baseSize + serverSize;
  plan.estimated = {
    downloadBytes,
    installBytes,
    diskRequired: Math.ceil(installBytes * 1.15) + ZIP_LIMITS.reserveBytes,
  };
  plan.status = plan.blockers.length ? "blocked" : "ready-for-confirmation";
  return plan;
}
