import { randomUUID } from "node:crypto";
import { join } from "node:path";

import { commitImport } from "../imports/commit.mjs";
import { inspectMrpack } from "../imports/mrpack.mjs";
import { catalogDetails, catalogFailure, invalidCatalog } from "./catalog-feedback.mjs";
import { MetadataHttpError } from "./http.mjs";
import { downloadArtifact } from "./download.mjs";
import { runOperation } from "./operations.mjs";
import { requireMarketplaceAttempts } from "./marketplace-attempts.mjs";
import {
  abbreviatedVersions, getVersions, pluginLoadersFor, resolveComponent, searchProjects, serverJarReleases,
} from "./providers/modrinth.mjs";

const MOD_LOADERS = new Set(["fabric", "forge", "neoforge", "quilt"]);
const PACK_LOADERS = { "fabric-loader": "fabric", "quilt-loader": "quilt", forge: "forge", neoforge: "neoforge" };
const IMPORTED_CORES = new Set(["vanilla", "fabric", "forge", "neoforge"]);
const PACK_FILTER_LOADERS = new Set(["fabric", "forge", "neoforge"]);
const PROJECT_ID = /^[a-z0-9]{8}$/i;
const SHA1 = /^[a-f0-9]{40}$/i;
const SHA512 = /^[a-f0-9]{128}$/i;
const MC_VERSION = /^\d+\.\d+(?:\.\d+)?$/;
const ID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const LIMIT = 20;
const VERSION_LIMIT = 32;

export class MarketplaceError extends Error {
  constructor(status, code, message) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

function fail(status, code, message) {
  throw new MarketplaceError(status, code, message);
}

function permitsPackImport(session) {
  return session.scopes.includes("operate") && session.scopes.includes("admin") && !Array.isArray(session.instanceIds);
}

function selectInstance(instanceId, { services, session, optional }) {
  if (instanceId == null && optional) return null;
  if (typeof instanceId !== "string" || !ID.test(instanceId)) {
    fail(400, "MARKETPLACE_INSTANCE_REQUIRED", "请选择用于兼容筛选的实例");
  }
  if (session.instanceIds && !session.instanceIds.includes(instanceId)) {
    fail(403, "INSTANCE_FORBIDDEN", "无权访问该实例");
  }
  const instance = services.instanceService.getOrThrow(instanceId);
  return {
    id: instance.id, name: instance.name, state: instance.state, gameVersion: instance.mcVersion,
    core: instance.core.type,
    loader: String(instance.core.loader ?? instance.core.type).replace(/-loader$/, ""),
  };
}

function packFilters({ kind, target, gameVersion, loader }) {
  if (gameVersion == null && loader == null) return {};
  if (kind !== "modpack" || target ||
      (gameVersion != null && (typeof gameVersion !== "string" || !MC_VERSION.test(gameVersion))) ||
      (loader != null && !PACK_FILTER_LOADERS.has(loader))) {
    fail(400, "MARKETPLACE_FILTERS_INVALID", "仅浏览无目标实例的服务端整合包时可选 Minecraft 版本和加载器");
  }
  return { gameVersion: gameVersion ?? undefined, loader: loader ?? undefined };
}

function verifiedHit({ projectType = "mod", projectStatus, ...hit }, versions, kind, loaders, gameVersion) {
  if (!["mod", "plugin"].includes(projectType) || !["required", "optional"].includes(hit.serverSide) ||
      (projectStatus !== undefined && projectStatus !== "approved")) return null;
  if (abbreviatedVersions(versions)) {
    // Legacy facet-only replies have no publication metadata or CDN URL.
    // Retain their old hint only. Never fabricate selectable version details.
    const compatible = versions.find(row => typeof row.id === "string" && PROJECT_ID.test(row.id) &&
      Array.isArray(row.game_versions) && row.game_versions.includes(gameVersion) &&
      Array.isArray(row.loaders) && row.loaders.some(loader => loaders.includes(loader)) &&
      Array.isArray(row.files) && row.files.length === 1 && row.files.every(file =>
        typeof file?.filename === "string" && /\.jar$/i.test(file.filename) && file.url === undefined && file.size === undefined &&
        file.env?.server !== "unsupported" && SHA1.test(file.hashes?.sha1 ?? "") && SHA512.test(file.hashes?.sha512 ?? "")));
    return compatible ? { ...hit, compatibleVersionId: compatible.id } : null;
  }
  // Search has the project identity, type and server side. The existing
  // versions response is sufficient, so no extra per-project GET is needed.
  const project = { id: hit.id, project_type: projectType, server_side: hit.serverSide, status: projectStatus };
  const releases = serverJarReleases(project, versions, { kind, loaders, gameVersion, limit: VERSION_LIMIT + 1 });
  if (!releases.length) return null;
  const compatibleVersions = releases.slice(0, VERSION_LIMIT).map(({ resolved, time }) => ({
    id: resolved.version.id, version: resolved.version.versionNumber, channel: resolved.version.channel,
    publishedAt: new Date(time).toISOString(), size: resolved.artifact.size, sha512: resolved.artifact.hashes.sha512,
  }));
  return { ...hit, compatibleVersionId: compatibleVersions[0].id, compatibleVersions,
    versionsTruncated: releases.length > VERSION_LIMIT };
}

// Compare the actual catalog replies using the UI's default for a bare 429.
// Never report that default as an upstream Retry-After. A negative value
// means there is no instruction to stop, distinct from an explicit zero.
function cooldownMs(error) {
  if (!(error instanceof MetadataHttpError)) return -1;
  if (error.detail.status === 429) return error.retryAfterMs ?? 60_000;
  return error.detail.status === 503 ? error.retryAfterMs ?? -1 : -1;
}

async function matchedJarVersions(hits, kind, loaders, gameVersion, opts) {
  const matches = [];
  let checkedCount = 0;
  let failure;
  // A project's search facets can come from different releases. Verify an
  // individual server JAR before offering it in the instance install dialog.
  for (let start = 0; start < hits.length; start += 4) {
    if (opts.signal.aborted || cooldownMs(failure) >= 0) break;
    const entries = hits.slice(start, start + 4);
    const batch = await Promise.allSettled(entries.map(async hit => {
      if (typeof hit.id !== "string" || !PROJECT_ID.test(hit.id)) {
        throw invalidCatalog("modrinth", "search", "MARKETPLACE_RELEASES_INVALID");
      }
      const versions = await getVersions(hit.id, { loaders, gameVersions: [gameVersion], opts });
      if (!Array.isArray(versions)) throw invalidCatalog("modrinth", "versions", "MARKETPLACE_RELEASES_INVALID");
      return verifiedHit(hit, versions, kind, loaders, gameVersion);
    }));
    for (const checked of batch) {
      if (checked.status === "rejected") {
        // Drain this wave, selecting one whole report, never mixing replies.
        if (!catalogDetails(failure) || cooldownMs(checked.reason) > cooldownMs(failure)) failure = checked.reason;
      } else {
        // A valid listing with no compatible JAR is still a completed check.
        checkedCount++;
        if (checked.value) matches.push(checked.value);
      }
    }
  }
  if (hits.length > 0 && !checkedCount) {
    throw catalogFailure(new MarketplaceError(502, "MARKETPLACE_RELEASES_UNAVAILABLE", "暂时无法核对发行文件，请重试搜索"), failure);
  }
  const verificationIssue = catalogDetails(failure);
  return { results: matches, incomplete: checkedCount < hits.length, ...(verificationIssue && { verificationIssue }) };
}

export async function findMarketplaceProjects({ url, session, services, opts = services?.marketplaceModrinthOptions }) {
  const kind = url.searchParams.get("kind");
  if (!["mod", "plugin", "modpack"].includes(kind)) fail(400, "MARKETPLACE_KIND_INVALID", "资源类型无效");
  const query = url.searchParams.get("q")?.trim() ?? "";
  const offset = Number(url.searchParams.get("offset") ?? 0);
  if (query.length > 120 || !Number.isSafeInteger(offset) || offset < 0 || offset > 1000) {
    fail(400, "MARKETPLACE_SEARCH_INVALID", "搜索词或页码超出允许范围");
  }
  const target = selectInstance(url.searchParams.get("instanceId"), { services, session, optional: kind === "modpack" });
  const selected = packFilters({ kind, target, gameVersion: url.searchParams.get("gameVersion"), loader: url.searchParams.get("loader") });
  const verifyRelease = url.searchParams.get("verifyRelease") === "1" && kind !== "modpack";
  const hasMatchingLoader = MOD_LOADERS.has(target?.core) && target.loader === target.core;
  const modLoader = selected.loader ?? (hasMatchingLoader ? target.loader : null);
  const loaders = kind === "plugin" ? pluginLoadersFor(target.core) : modLoader ? [modLoader] : [];
  const gameVersion = target?.gameVersion ?? selected.gameVersion;
  const canInstall = kind === "modpack" ? permitsPackImport(session) : session.scopes.includes("operate") && target.state === "stopped";
  const response = { source: "modrinth", kind, target, canInstall, limit: LIMIT, offset };
  if (kind !== "modpack" && loaders.length === 0) {
    return { ...response, canInstall: false, results: [], totalHits: 0, incompatibility: `当前实例的 ${target.core} 核心不支持此类资源` };
  }
  // Modrinth v2 also indexes Bukkit-compatible plugins under project_type:mod.
  const projectTypes = kind === "plugin" ? ["plugin", "mod"] : [kind];
  const filters = [
    projectTypes.map(type => `project_type:${type}`),
    ["server_side:required", "server_side:optional"],
    ...(gameVersion ? [[`versions:${gameVersion}`]] : []),
    ...(loaders.length ? [loaders.map(loader => `categories:${loader}`)] : []),
  ];
  const upstreamOptions = verifyRelease ? { ...opts, signal: opts?.signal
    ? AbortSignal.any([opts.signal, AbortSignal.timeout(15_000)]) : AbortSignal.timeout(15_000) } : opts;
  const { hits, totalHits } = await searchProjects({
    query, filters, limit: LIMIT, offset, opts: upstreamOptions, includeProjectMetadata: verifyRelease,
  });
  if (!verifyRelease) return { ...response, results: hits, totalHits, incompatibility: null };
  const verified = await matchedJarVersions(hits.slice(0, LIMIT), kind, loaders, gameVersion, upstreamOptions);
  const nextOffset = offset + LIMIT <= 1000 && offset + LIMIT < totalHits ? offset + LIMIT : null;
  return { ...response, ...verified, totalHits, nextOffset, incompatibility: null };
}

async function resolvePack({ projectId, versionId, gameVersion, loader, opts }) {
  if (typeof projectId !== "string" || !PROJECT_ID.test(projectId) ||
      (versionId != null && (typeof versionId !== "string" || !PROJECT_ID.test(versionId)))) {
    fail(400, "MARKETPLACE_PROJECT_INVALID", "Modrinth 项目或版本 ID 无效");
  }
  const resolved = await resolveComponent({
    projectIdOrSlug: projectId, versionId, gameVersion, loader, fileExtension: ".mrpack", opts,
  });
  const { artifact, project } = resolved;
  if (project.id !== projectId || project.projectType !== "modpack") {
    fail(409, "MARKETPLACE_PACK_REQUIRED", "请选择带 .mrpack 文件的 Modrinth 整合包");
  }
  if (!["required", "optional"].includes(resolved.fileEnv.server)) {
    fail(409, "MARKETPLACE_SERVER_UNSUPPORTED", "Modrinth 未声明该整合包支持服务端");
  }
  const reviewedGameVersion = gameVersion ?? resolved.gameVersion;
  if (!MC_VERSION.test(reviewedGameVersion ?? "") || !resolved.gameVersions.includes(reviewedGameVersion) ||
      (loader && !resolved.loaders.includes(loader))) {
    fail(409, "MARKETPLACE_PACK_INCOMPATIBLE", "整合包版本与筛选条件不符");
  }
  let url;
  try { url = new URL(artifact.url); } catch {
    fail(409, "MARKETPLACE_ARTIFACT_INVALID", "缺少正式 Modrinth 下载地址");
  }
  if (url.origin !== "https://cdn.modrinth.com" || url.username || url.password || url.search || url.hash ||
      !url.pathname.startsWith(`/data/${projectId}/versions/${resolved.version.id}/`) ||
      !SHA1.test(artifact.hashes?.sha1 ?? "") || !SHA512.test(artifact.hashes?.sha512 ?? "") ||
      !Number.isSafeInteger(artifact.size) || artifact.size < 1) {
    fail(409, "MARKETPLACE_ARTIFACT_INVALID", "官方整合包的下载地址、大小或校验值无效");
  }
  return { ...resolved, gameVersion: reviewedGameVersion };
}

export async function reviewMarketplacePack({ body, session, services, opts }) {
  if (!body || typeof body !== "object" || Array.isArray(body)) fail(400, "MARKETPLACE_PROJECT_INVALID", "请选择 Modrinth 整合包");
  const target = selectInstance(body.instanceId, { services, session, optional: true });
  const selected = packFilters({ kind: "modpack", target, gameVersion: body.gameVersion, loader: body.loader });
  const loader = selected.loader ?? (MOD_LOADERS.has(target?.loader) ? target.loader : undefined);
  const { artifact, project, gameVersion, loaders, version, fileEnv, warnings } = await resolvePack({
    projectId: body.projectId, gameVersion: target?.gameVersion ?? selected.gameVersion, loader, opts,
  });
  return {
    project, version: { id: version.id, name: version.name, versionNumber: version.versionNumber },
    artifact: { url: artifact.url, fileName: artifact.fileName, size: artifact.size, hashes: artifact.hashes },
    gameVersion, loaders, loader: loader ?? null, serverSide: fileEnv.server,
    target: "new-instance", canImport: permitsPackImport(session), warnings,
  };
}

function validatePackImport(body, session) {
  if (!permitsPackImport(session)) fail(403, "MARKETPLACE_PACK_IMPORT_FORBIDDEN", "导入为新实例需要未限定实例范围的管理员权限");
  if (!body || typeof body !== "object" || Array.isArray(body)) fail(400, "MARKETPLACE_CONFIRMATION_REQUIRED", "请明确确认导入");
  if (Object.hasOwn(body, "instanceId")) fail(400, "MARKETPLACE_PACK_NEW_INSTANCE", "整合包安装目标必须是新实例");
  const name = typeof body.name === "string" ? body.name.trim() : "";
  if (typeof body.versionId !== "string" || !PROJECT_ID.test(body.versionId) ||
      typeof body.expectedSha512 !== "string" || !SHA512.test(body.expectedSha512) ||
      typeof body.gameVersion !== "string" || !MC_VERSION.test(body.gameVersion) || name.length < 1 || name.length > 80 || body.confirm !== true ||
      (body.loader != null && !MOD_LOADERS.has(body.loader))) {
    fail(400, "MARKETPLACE_CONFIRMATION_REQUIRED", "请确认已审查的整合包版本、官方 SHA-512 和新实例名称");
  }
}

async function preparePackImport(body, opts) {
  const resolved = await resolvePack({
    projectId: body.projectId, versionId: body.versionId, gameVersion: body.gameVersion, loader: body.loader, opts,
  });
  if (resolved.artifact.hashes.sha512 !== body.expectedSha512.toLowerCase()) {
    fail(409, "MARKETPLACE_PLAN_STALE", "官方校验值已变化，请重新查看整合包版本");
  }
  return resolved;
}

async function commitMarketplacePack({ resolved, config, services, session, body, signal, progress, beginCommit }) {
  const archive = await downloadArtifact({
    artifact: resolved.artifact, allowedHosts: ["cdn.modrinth.com"],
    cacheRoot: join(config.dataDir, "cache", "artifacts"),
    downloadsRoot: join(config.dataDir, "cache", "downloads"),
    signal, onProgress: (bytes, total, attempt) => progress({ phase: "pack-download", bytes, total, attempt }),
  });
  progress({ phase: "pack-inspect", bytes: 0, total: undefined, attempt: undefined });
  const plan = await inspectMrpack(archive.cachePath);
  if (plan.blockers.length) fail(409, "MARKETPLACE_PACK_BLOCKED", plan.blockers.map(({ code }) => code).slice(0, 12).join(", "));
  const core = PACK_LOADERS[plan.loader?.kind] ?? plan.loader?.kind;
  const requiredLoader = body.loader ?? (core === "vanilla" ? null : core);
  if (plan.archive.sha256 !== archive.sha256 || plan.game.minecraft !== resolved.gameVersion ||
      !IMPORTED_CORES.has(core) || (requiredLoader && (requiredLoader !== core || !resolved.loaders.includes(core)))) {
    fail(409, "MARKETPLACE_PACK_MANIFEST_MISMATCH", "整合包清单与已审查的 Minecraft 版本或加载器不符");
  }
  return commitImport({
    plan: { ...plan, planId: randomUUID() }, confirmed: true, name: body.name.trim(), services, session, signal, beginCommit,
    managedLaunch: true,
    onProgress: ({ phase, done, total, bytes, fileTotalBytes, attempt }) =>
      progress({ phase, done, total, bytes, fileTotalBytes, attempt }),
  });
}

export async function importMarketplacePack({ body, session, config, services, opts, key }) {
  const args = { config, services, session, body };
  if (key !== undefined) {
    return requireMarketplaceAttempts(services).submit({
      key, session, kind: "import.commit", body,
      validate: () => validatePackImport(body, session),
      run: async ctx => commitMarketplacePack({
        ...args, ...ctx, resolved: await preparePackImport(body, { ...opts, signal: ctx.signal }),
      }),
    });
  }
  validatePackImport(body, session);
  const resolved = await preparePackImport(body, opts);
  return runOperation({
    services, kind: "import.commit", remoteFile: true,
    run: ctx => commitMarketplacePack({ ...args, ...ctx, resolved }),
  });
}
