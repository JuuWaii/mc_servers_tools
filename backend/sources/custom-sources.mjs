import { createHash, randomUUID } from "node:crypto";
import { lookup } from "node:dns/promises";
import { BlockList } from "node:net";
import { join } from "node:path";

import { inspectJar } from "../components/jar.mjs";
import { installComponent } from "../components/install.mjs";
import { preflightComponent } from "../components/preflight.mjs";
import { withComponentLock } from "../components/routes.mjs";
import { isUuid } from "../core/ids.js";
import { commitImport } from "../imports/commit.mjs";
import { inspectMrpack } from "../imports/mrpack.mjs";
import { writeCoreArtifact } from "./core-write.mjs";
import { downloadArtifact } from "./download.mjs";
import { fetchJson, isPublicAddress, pinnedHttpsRequest, SourcePolicyError, validateUrl } from "./http.mjs";
import { resolveComponent } from "./index.mjs";
import { requireMarketplaceAttempts } from "./marketplace-attempts.mjs";

const KINDS = ["core", "mod", "plugin", "modpack"];
const MOD_LOADERS = ["fabric", "forge", "neoforge"];
const PACK_LOADERS = [...MOD_LOADERS, "vanilla"];
const CORE_PROVIDERS = ["paper", "folia"];
const PACK_LOADER = { "fabric-loader": "fabric", forge: "forge", neoforge: "neoforge", vanilla: "vanilla" };
const MC_VERSION = /^\d+\.\d+(?:\.\d+)?$/;
const ENTRY_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const SHA256 = /^[a-f0-9]{64}$/;
const MAX_MANIFEST_BYTES = 512 * 1024;
const MAX_ENTRIES = 256;
const MAX_SOURCES = 32;
const MIB = 1024 * 1024;
const LIMITS = { core: 256 * MIB, mod: 64 * MIB, plugin: 64 * MIB, modpack: 256 * MIB };

const GLOBAL_IPV6 = new BlockList();
GLOBAL_IPV6.addSubnet("2000::", 3, "ipv6");
const SPECIAL_IPV6 = new BlockList();
SPECIAL_IPV6.addSubnet("2001::", 23, "ipv6");
SPECIAL_IPV6.addSubnet("2002::", 16, "ipv6");
SPECIAL_IPV6.addSubnet("3fff::", 20, "ipv6");

export class CustomSourceError extends Error {
  constructor(status, code, message, detail) {
    super(message);
    this.status = status;
    this.code = code;
    this.detail = detail;
  }
}

function fail(status, code, message, detail) {
  throw new CustomSourceError(status, code, message, detail);
}

const has = (session, scope) => session?.scopes?.includes(scope);
const canManage = session => has(session, "admin") && has(session, "operate") && !Array.isArray(session.instanceIds);
const record = value => value !== null && typeof value === "object" && !Array.isArray(value);

function plainText(value, max) {
  return typeof value === "string" && value.length <= max && !/[\u0000-\u001f\u007f]/u.test(value) ? value.trim() : "";
}

function requireManage(session) {
  if (!canManage(session)) fail(403, "CUSTOM_SOURCE_ADMIN_REQUIRED", "管理自定义来源和导入新实例需要不受实例范围限制的管理员会话");
}

function sourceDb(services) {
  const db = services.instances?.db;
  if (!db) fail(503, "CUSTOM_SOURCE_UNAVAILABLE", "自定义来源服务暂不可用");
  return db;
}

function sanitizedUrl(raw, exactHost) {
  if (typeof raw !== "string" || raw.length > 2048 || /[\u0000-\u0020\u007f?#]/u.test(raw)) return null;
  let url;
  try { url = new URL(raw); } catch { return null; }
  const host = url.hostname;
  if (!/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(host) ||
      !validateUrl(raw, [exactHost ?? host]).ok || (exactHost && host !== exactHost)) return null;
  return url;
}

function transport(host, injected = {}) {
  const request = injected.requestImpl ?? pinnedHttpsRequest;
  const resolve = injected.resolver ?? lookup;
  return {
    allowedHosts: [host],
    resolver: async (hostname, options) => {
      const addresses = await resolve(hostname, options);
      if (!Array.isArray(addresses) || addresses.some(({ address }) => !isPublicAddress(address) ||
        (address.includes(":") && (!GLOBAL_IPV6.check(address, "ipv6") || SPECIAL_IPV6.check(address, "ipv6"))))) {
        throw new SourcePolicyError("PRIVATE_ADDRESS_BLOCKED", "custom source address is not public");
      }
      return addresses;
    },
    requestImpl(url, options) {
      if (!sanitizedUrl(url, host)) {
        throw new SourcePolicyError("URL_NOT_ALLOWED", "custom source redirects must use plain HTTPS on the configured host");
      }
      return request(url, options);
    },
  };
}

function viewSource(row, session) {
  return {
    id: row.id,
    name: row.name,
    host: new URL(row.manifest_url).hostname,
    kinds: JSON.parse(row.kinds_json),
    enabled: row.enabled === 1,
    ...(canManage(session) ? { manifestUrl: row.manifest_url } : {}),
  };
}

function selectedSource(db, id, enabled = true) {
  const row = isUuid(id) ? db.prepare("SELECT * FROM custom_source WHERE id=?").get(id) : null;
  if (!row || (enabled && row.enabled !== 1)) fail(404, "CUSTOM_SOURCE_NOT_FOUND", "自定义来源不存在或已停用");
  return row;
}

function sourceInput(body) {
  const name = plainText(body?.name, 80);
  const url = sanitizedUrl(body?.manifestUrl);
  const kinds = body?.kinds;
  if (!name || !url || !Array.isArray(kinds) || !kinds.length ||
      !kinds.every(kind => KINDS.includes(kind)) || new Set(kinds).size !== kinds.length) {
    fail(400, "CUSTOM_SOURCE_INVALID", "请提供来源名称、公开的 HTTPS 清单地址和至少一种资源类型");
  }
  return { name, manifest_url: url.href, kinds_json: JSON.stringify(kinds) };
}

function normalizeEntry(raw, host) {
  if (!record(raw) || typeof raw.id !== "string" || !ENTRY_ID.test(raw.id) || !KINDS.includes(raw.kind)) return null;
  const { id, kind, gameVersion, size, fileName } = raw;
  const name = plainText(raw.name, 120);
  const version = plainText(raw.version, 80);
  const url = sanitizedUrl(raw.url, host);
  const sha256 = typeof raw.sha256 === "string" ? raw.sha256.toLowerCase() : "";
  const ext = kind === "modpack" ? "mrpack" : "jar";
  if (!name || !version || !url || typeof gameVersion !== "string" || gameVersion.length > 24 ||
      !MC_VERSION.test(gameVersion) || !SHA256.test(sha256) ||
      !Number.isSafeInteger(size) || size < 1 || size > LIMITS[kind] ||
      typeof fileName !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,119}$/.test(fileName) ||
      !fileName.endsWith(`.${ext}`)) return null;
  const loader = kind === "mod" || kind === "modpack" ? raw.loader : null;
  if ((kind === "mod" && !MOD_LOADERS.includes(loader)) ||
      (kind === "modpack" && !PACK_LOADERS.includes(loader))) return null;
  const provider = kind === "core" ? raw.provider : null;
  const build = kind === "core" ? raw.build : null;
  if (kind === "core" && (!CORE_PROVIDERS.includes(provider) ||
      typeof build !== "string" || !/^[1-9]\d{0,9}$/.test(build))) return null;
  const license = raw.license == null ? null : plainText(raw.license, 80);
  if (raw.license != null && !license) return null;
  return { id, name, kind, version, gameVersion, loader, provider, build, license,
    foliaCompatible: kind === "plugin" && raw.foliaCompatible === true,
    file: { fileName, size, sha256 }, url: url.href };
}

async function readManifest(row, services, signal) {
  const host = new URL(row.manifest_url).hostname;
  let manifest;
  try {
    ({ json: manifest } = await fetchJson(row.manifest_url, {
      ...transport(host, services.customSourceTransport), signal, maxBytes: MAX_MANIFEST_BYTES,
      timeoutMs: 10_000, retryMetadata: false, headers: { accept: "application/json" },
    }));
  } catch (error) {
    if (signal?.aborted) throw error;
    fail(502, "CUSTOM_SOURCE_MANIFEST_FETCH_FAILED", "无法读取来源清单，请检查地址、HTTPS、安全重定向和文件大小");
  }
  if (!record(manifest) || manifest.schemaVersion !== 1 ||
      !Array.isArray(manifest.entries) || manifest.entries.length > MAX_ENTRIES) {
    fail(422, "CUSTOM_SOURCE_MANIFEST_INVALID", "清单必须为 MC-001 JSON v1，且最多有 256 条资源");
  }
  const ids = new Set();
  return manifest.entries.map((raw, index) => {
    const entry = normalizeEntry(raw, host);
    const key = entry && `${entry.kind}:${entry.id}`;
    if (!entry || ids.has(key)) {
      fail(422, "CUSTOM_SOURCE_MANIFEST_INVALID", "清单资源缺少有效字段、违反来源限制或 ID 重复", { entryNumber: index + 1 });
    }
    ids.add(key);
    return entry;
  });
}

function targetFor(kind, id, session, services) {
  if (kind === "modpack") {
    if (id != null) fail(400, "CUSTOM_PACK_NEW_INSTANCE", "整合包须安装到新实例");
    return null;
  }
  if (typeof id !== "string" || !isUuid(id)) fail(400, "CUSTOM_SOURCE_INSTANCE_REQUIRED", "请选择安装目标实例");
  if (session.instanceIds && !session.instanceIds.includes(id)) fail(403, "INSTANCE_FORBIDDEN", "无权访问该实例");
  try {
    return services.instanceService.getOrThrow(id);
  } catch (error) {
    if (error.code === "INSTANCE_NOT_FOUND") fail(404, error.code, "安装目标实例不存在");
    throw error;
  }
}

function targetFacts(instance) {
  if (!instance) return null;
  const core = instance.core?.type ?? instance.core;
  return {
    id: instance.id, name: instance.name, state: instance.state, core, mcVersion: instance.mcVersion,
    loader: String(instance.core?.loader ?? core).replace(/-loader$/, ""),
  };
}

function compatibility(entry, target) {
  if (!target) return { blockers: [], warnings: [] };
  const { gameVersion, kind, loader, provider, file, license, foliaCompatible } = entry;
  if (kind === "core") return {
    blockers: [
      ...(provider !== target.core ? [{ code: "CORE_MISMATCH", message: "必须与实例现有核心类型一致" }] : []),
      ...(gameVersion !== target.mcVersion ? [{ code: "GAME_VERSION_MISMATCH", message: "必须与实例 Minecraft 版本一致" }] : []),
    ],
    warnings: [],
  };
  const result = preflightComponent({
    kind, instance: { ...target, loader: kind === "mod" ? target.loader : null }, file,
    project: { loaders: loader ? [loader] : undefined, gameVersions: [gameVersion], foliaCompatible,
      license: license ? { id: license } : null },
    env: { server: "required" },
  });
  if (kind === "mod" && !MOD_LOADERS.includes(target.core)) {
    result.blockers.push({ code: "CORE_MISMATCH", message: "模组需要支持的 Fabric、Forge 或 NeoForge 实例" });
  }
  return result;
}

function listSources(db, session) {
  const rows = db.prepare("SELECT * FROM custom_source WHERE enabled=1 OR ?=1 ORDER BY name,id").all(Number(canManage(session)));
  return { sources: rows.map(row => viewSource(row, session)), canManage: canManage(session),
    canInstall: Boolean(has(session, "operate")), canImport: canManage(session) };
}

function selectKind(row, kind) {
  if (!KINDS.includes(kind) || !JSON.parse(row.kinds_json).includes(kind)) {
    fail(400, "CUSTOM_SOURCE_KIND_UNSUPPORTED", "此来源未启用该资源类型");
  }
}

function visibleEntry(entry) {
  const { url, ...result } = entry;
  return result;
}

async function search(db, id, query, session, services) {
  const row = selectedSource(db, id);
  const kind = query.get("kind");
  selectKind(row, kind);
  const target = targetFacts(targetFor(kind, query.get("instanceId"), session, services));
  const text = plainText(query.get("q") ?? "", 100).toLowerCase();
  const gameVersion = query.get("gameVersion");
  const loader = query.get("loader");
  if ((gameVersion != null || loader != null) &&
      (kind !== "modpack" || (gameVersion != null && (gameVersion.length > 24 || !MC_VERSION.test(gameVersion))) ||
        (loader != null && !PACK_LOADERS.includes(loader)))) {
    fail(400, "CUSTOM_SOURCE_FILTER_INVALID", "整合包筛选的 Minecraft 版本或加载器无效");
  }
  const entries = await readManifest(row, services);
  return { source: viewSource(row, session), target, results: entries
    .filter(entry => entry.kind === kind && (!text || [entry.name, entry.id, entry.version].some(value => value.toLowerCase().includes(text))))
    .filter(entry => !compatibility(entry, target).blockers.length &&
      (!gameVersion || entry.gameVersion === gameVersion) && (!loader || entry.loader === loader))
    .map(visibleEntry) };
}

async function officialCore(entry, services, signal) {
  let resolved;
  try {
    resolved = await resolveComponent({
      source: entry.provider, gameVersion: entry.gameVersion, build: entry.build,
      opts: { ...services.customSourceOfficialOptions, signal },
    });
  } catch (error) {
    if (signal?.aborted) throw error;
    fail(502, "CUSTOM_CORE_OFFICIAL_METADATA_UNAVAILABLE", "无法核对官方核心构建");
  }
  const artifact = resolved.artifact;
  if (resolved.gameVersion !== entry.gameVersion ||
      String(artifact?.upstream?.build) !== entry.build ||
      artifact?.hashes?.sha256?.toLowerCase() !== entry.file.sha256 ||
      (Number.isSafeInteger(artifact.size) && artifact.size !== entry.file.size)) {
    fail(409, "CUSTOM_CORE_OFFICIAL_HASH_MISMATCH", "此文件与精确官方构建的 SHA-256 或大小不符");
  }
  return resolved;
}

function sourceRevision(row) {
  return [row.id, row.name, row.manifest_url, row.kinds_json];
}

function sameSource(db, row) {
  const current = selectedSource(db, row.id);
  if (JSON.stringify(sourceRevision(row)) !== JSON.stringify(sourceRevision(current))) {
    fail(409, "CUSTOM_SOURCE_REVIEW_STALE", "来源配置已变化，请重新预检");
  }
}

async function prepare(db, id, body, session, services, signal) {
  const row = selectedSource(db, id);
  const { kind, entryId, instanceId } = body;
  selectKind(row, kind);
  const instance = targetFor(kind, instanceId, session, services);
  const target = targetFacts(instance);
  const root = instance?.isolation?.rootDir;
  const entry = (await readManifest(row, services, signal)).find(item => item.kind === kind && item.id === entryId);
  if (!entry) fail(404, "CUSTOM_SOURCE_ENTRY_NOT_FOUND", "来源中找不到这条资源");
  const { blockers, warnings } = compatibility(entry, target);
  if (target && (target.state !== "stopped" || !root)) {
    blockers.push({ code: "INSTANCE_NOT_STOPPED", message: "安装需要具有有效目录的已停止实例" });
  }
  if (!has(session, "operate") || (kind === "modpack" && !canManage(session))) {
    blockers.push({ code: "FORBIDDEN", message: "当前会话无权向此目标安装" });
  }
  const resolved = kind === "core" && !blockers.length ? await officialCore(entry, services, signal) : null;
  const reviewId = createHash("sha256").update(JSON.stringify([
    "mc001.custom-source.review.v1", sourceRevision(row), entry, target, root ?? null, resolved?.artifact?.url ?? null,
  ])).digest("hex");
  return {
    row, root, entry, target, resolved,
    plan: {
      sourceId: row.id, sourceName: row.name, host: new URL(row.manifest_url).hostname, kind, entryId,
      name: entry.name, version: entry.version, gameVersion: entry.gameVersion, loader: entry.loader,
      provider: entry.provider, build: entry.build, license: entry.license,
      file: entry.file, target, reviewId, blockers, warnings, installable: !blockers.length,
      verification: resolved ? "official-sha256-matched" : "source-sha256-required",
    },
  };
}

function validatePayload(body) {
  if (!record(body) || !KINDS.includes(body.kind) || typeof body.entryId !== "string" || !ENTRY_ID.test(body.entryId)) {
    fail(400, "CUSTOM_SOURCE_INSTALL_INVALID", "请选择来源资源与安装目标");
  }
}

function ensureTargetStillMatches(entry, expected, current) {
  const facts = targetFacts(current);
  if (facts.core !== expected.core || facts.loader !== expected.loader || facts.mcVersion !== expected.mcVersion ||
      compatibility(entry, facts).blockers.length) {
    fail(409, "CUSTOM_SOURCE_REVIEW_STALE", "实例核心、版本或加载器已变化，请重新预检");
  }
}

async function performInstall({ db, prepared, body, config, services, session, ctx }) {
  const { row, root, entry, target, resolved, plan } = prepared;
  const { signal, progress, operationId, beginCommit, commitWarning } = ctx;
  const { kind, file, gameVersion } = entry;
  sameSource(db, row);
  let downloaded;
  try {
    progress({ phase: "download", bytes: 0, total: file.size });
    downloaded = await downloadArtifact({
      artifact: { ...file, url: entry.url, source: "custom", hashes: { sha256: file.sha256 } },
      cacheRoot: join(config.dataDir, "cache", "artifacts"),
      downloadsRoot: join(config.dataDir, "cache", "downloads"),
      ...transport(plan.host, services.customSourceTransport), retries: 0,
      maxBytes: file.size, timeoutMs: 120_000, signal,
      onProgress: (bytes, total) => progress({ phase: "download", bytes, total }),
    });
  } catch (error) {
    if (signal.aborted) throw error;
    const mismatch = ["HASH_MISMATCH", "SIZE_MISMATCH"].includes(error?.code);
    fail(409, mismatch ? "CUSTOM_SOURCE_ARTIFACT_MISMATCH" : "CUSTOM_SOURCE_DOWNLOAD_FAILED", mismatch
      ? "下载文件与已审文件大小或 SHA-256 不符" : "下载未通过 HTTPS、安全重定向或内容限制");
  }
  const commit = () => {
    sameSource(db, row);
    beginCommit();
  };
  if (kind === "modpack") {
    progress({ phase: "pack-inspect" });
    const unpacked = await inspectMrpack(downloaded.cachePath);
    const loader = PACK_LOADER[unpacked.loader?.kind];
    if (unpacked.blockers.length || unpacked.archive.sha256 !== file.sha256 ||
        unpacked.game.minecraft !== gameVersion || loader !== entry.loader) {
      fail(409, "CUSTOM_PACK_MANIFEST_MISMATCH", "整合包未通过安全预检，或实际 Minecraft 版本与加载器不符");
    }
    return commitImport({
      plan: { ...unpacked, planId: randomUUID() }, confirmed: true, name: body.name.trim(), services, session,
      signal, beginCommit: commit, managedLaunch: true, onProgress: progress,
    });
  }
  if (kind === "core") {
    const artifact = resolved.artifact;
    await writeCoreArtifact({
      instanceId: target.id, root, services, source: entry.provider, resolved, artifact, downloaded,
      operationId, signal, beginCommit: commit, commitWarning,
      verifyCurrent: current => ensureTargetStillMatches(entry, target, current),
      officialMirror: { sourceId: row.id, host: plan.host },
    });
    return { instanceId: target.id };
  }
  let descriptor;
  try { descriptor = await inspectJar(downloaded.cachePath); } catch { /* refuse unrecognized JARs below */ }
  if (!descriptor || descriptor.kind !== kind || (kind === "mod" &&
      (descriptor.loader !== entry.loader || !descriptorHasServerSide(descriptor)))) {
    fail(409, "CUSTOM_SOURCE_JAR_MISMATCH", "JAR 元数据与已审资源类型、加载器或服务端环境不符");
  }
  return withComponentLock(services, target.id, {
    operationId, signal, expectedRoot: root, dataDir: config.dataDir,
  }, async () => {
    ensureTargetStillMatches(entry, target, services.instanceService.getOrThrow(target.id));
    commit();
    await installComponent({
      instanceRoot: root, kind, sourcePath: downloaded.cachePath, ...file,
      component: {
        source: "custom",
        project: { id: `${row.id}:${kind}:${entry.id}`, name: entry.name },
        version: { id: entry.id, versionNumber: entry.version },
        license: entry.license ? { id: entry.license } : null,
        descriptor,
        artifact: { fileName: file.fileName, size: file.size, hashes: { sha256: file.sha256 } },
      },
    });
    return { instanceId: target.id };
  });
}

function descriptorHasServerSide(descriptor) {
  return descriptor.loader !== "fabric" || ["*", "server"].includes(descriptor.environment);
}

async function startInstall(db, id, body, req, session, services, config) {
  validatePayload(body);
  const target = targetFor(body.kind, body.instanceId, session, services);
  if (body.kind === "modpack") {
    requireManage(session);
    if (!plainText(body.name, 80)) fail(400, "CUSTOM_PACK_NAME_REQUIRED", "请填写新实例名称");
  }
  if (!has(session, "operate")) fail(403, "FORBIDDEN", "安装需要 operate 权限");
  if (body.confirm !== true || body.trustConfirmed !== true || typeof body.reviewId !== "string" ||
      !SHA256.test(body.reviewId) || typeof body.expectedSha256 !== "string" || !SHA256.test(body.expectedSha256)) {
    fail(428, "CUSTOM_SOURCE_CONFIRMATION_REQUIRED", "请先审查文件 SHA-256，并明确确认信任来源与本次安装");
  }
  const kind = body.kind === "modpack" ? "import.commit" : body.kind === "core" ? "core.install" : "components.install";
  return requireMarketplaceAttempts(services).submit({
    key: req.headers["idempotency-key"], session, kind, instanceId: target?.id ?? null,
    body: { ...body, customSource: id },
    run: async ctx => {
      const prepared = await prepare(db, id, body, session, services, ctx.signal);
      if (prepared.plan.reviewId !== body.reviewId || prepared.entry.file.sha256 !== body.expectedSha256) {
        fail(409, "CUSTOM_SOURCE_REVIEW_STALE", "来源、目标或文件已变化，请重新预检");
      }
      if (!prepared.plan.installable) fail(409, "CUSTOM_SOURCE_PREFLIGHT_BLOCKED", "目标未通过自定义来源安装预检");
      try {
        return await performInstall({ db, prepared, body, config, services, session, ctx });
      } catch (error) {
        if (error instanceof CustomSourceError || ctx.signal.aborted) throw error;
        const safe = /^[A-Z][A-Z0-9_]{2,63}$/.test(error?.code ?? "") ? error.code : "CUSTOM_SOURCE_INSTALL_FAILED";
        fail(409, safe, "自定义来源事务未完成，请查看安装任务或重新核对目标状态");
      }
    },
  });
}

export async function handleCustomSources({ req, res, url, session, tail, services, config, send, readJson }) {
  if (!has(session, "read")) fail(403, "FORBIDDEN", "需要 read 权限");
  const db = sourceDb(services);
  const [id, action] = tail;
  const method = req.method;
  if (method === "GET" && tail.length === 0) return send(res, 200, listSources(db, session)), true;
  if (method === "POST" && tail.length === 0) {
    requireManage(session);
    const body = await readJson(req);
    if (body?.trustConfirmed !== true) fail(428, "CUSTOM_SOURCE_TRUST_REQUIRED", "请明确确认信任该来源清单");
    const input = sourceInput(body);
    await readManifest(input, services);
    const newId = randomUUID();
    if (db.prepare("SELECT 1 FROM custom_source WHERE manifest_url=?").get(input.manifest_url)) {
      fail(409, "CUSTOM_SOURCE_EXISTS", "此清单地址已登记");
    }
    if (db.prepare("SELECT COUNT(*) AS total FROM custom_source").get().total >= MAX_SOURCES) {
      fail(409, "CUSTOM_SOURCE_LIMIT", "最多登记 32 个自定义来源");
    }
    db.prepare("INSERT INTO custom_source (id,name,manifest_url,kinds_json,enabled) VALUES (?,?,?,?,1)")
      .run(newId, input.name, input.manifest_url, input.kinds_json);
    return send(res, 201, { source: viewSource(selectedSource(db, newId), session) }), true;
  }
  if (tail.length === 1 && (method === "PATCH" || method === "DELETE")) {
    requireManage(session);
    const previous = selectedSource(db, id, false);
    if (method === "DELETE") {
      db.prepare("DELETE FROM custom_source WHERE id=?").run(id);
      return send(res, 200, { deleted: true }), true;
    }
    const body = await readJson(req);
    if (typeof body?.enabled === "boolean") {
      db.prepare("UPDATE custom_source SET enabled=? WHERE id=?").run(Number(body.enabled), id);
    } else {
      if (body?.trustConfirmed !== true) fail(428, "CUSTOM_SOURCE_TRUST_REQUIRED", "请明确确认信任该来源清单");
      const input = sourceInput(body);
      await readManifest(input, services);
      const current = selectedSource(db, id, false);
      if (JSON.stringify(sourceRevision(previous)) !== JSON.stringify(sourceRevision(current))) {
        fail(409, "CUSTOM_SOURCE_REVIEW_STALE", "来源配置已被更新，请重新加载");
      }
      if (db.prepare("SELECT 1 FROM custom_source WHERE manifest_url=? AND id<>?").get(input.manifest_url, id)) {
        fail(409, "CUSTOM_SOURCE_EXISTS", "此清单地址已登记");
      }
      db.prepare("UPDATE custom_source SET name=?,manifest_url=?,kinds_json=? WHERE id=?")
        .run(input.name, input.manifest_url, input.kinds_json, id);
    }
    return send(res, 200, { source: viewSource(selectedSource(db, id, false), session) }), true;
  }
  if (tail.length === 2 && method === "GET" && action === "search") {
    return send(res, 200, await search(db, id, url.searchParams, session, services)), true;
  }
  if (tail.length === 2 && method === "POST" && action === "plan") {
    const body = await readJson(req);
    validatePayload(body);
    return send(res, 200, { plan: (await prepare(db, id, body, session, services)).plan }), true;
  }
  if (tail.length === 2 && method === "POST" && action === "install") {
    return send(res, 202, await startInstall(db, id, await readJson(req), req, session, services, config)), true;
  }
  return false;
}
