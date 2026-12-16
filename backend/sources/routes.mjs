// Module routes: /api/v1/sources/*
// Mounted by backend/server/modules.js. No HTTP server, no port, no auth store:
// the backend authenticates and passes the session; this module enforces scopes
// (and instance ACL for artifact metadata, which is global/read-only here).

import { readFile } from "node:fs/promises";
import { dirname, join } from "node:path";

import { SOURCE_CATALOG, ENABLED_SOURCES } from "./catalog.mjs";
import { catalogDetails } from "./catalog-feedback.mjs";
import { PROVIDERS, resolveComponent } from "./index.mjs";
import { readMetadata } from "./cache.mjs";
import { instanceDownloadRecords } from "./download-records.mjs";
import { isUuid } from "../core/ids.js";
import { ApiError } from "../core/errors.js";
import { readGuestJson } from "../auth/watch-routes.js";
import { libraryProofs, offlineAvailable } from "./core-library-proof.mjs";
import { CORE_LIBRARY_OPERATION } from "../runtime/operations.js";
import { coreLibraryBuilds, coreLibraryPlan, downloadCoreArtifact, listCoreLibrary, startCoreLibrary, verifyCoreLibraryEntry } from "./core-library.mjs";
import { runOperation, OperationQueueError } from "./operations.mjs";
import { stageInstaller } from "./installers.mjs";
import {
  installManagedLoader, publicInstallerError, installerMatchesRelease, isForgeFamily, preferredLoaderBuild, registeredLoaderJava,
} from "./managed-loader.mjs";
import { managedLoaderSpec } from "../runtime/managed-loader-spec.js";
import { writeCoreArtifact } from "./core-write.mjs";
import { searchProjects } from "./providers/modrinth.mjs";
import { findMarketplaceProjects, importMarketplacePack, MarketplaceError, reviewMarketplacePack } from "./marketplace.mjs";
import { MarketplaceAttemptError, requireMarketplaceAttempts } from "./marketplace-attempts.mjs";
import { CustomSourceError, handleCustomSources } from "./custom-sources.mjs";

const MAX_BODY = 64 * 1024;
const CORE_SOURCES = new Set(["mojang", "paper", "purpur", "folia", "fabric"]);
const SHA256_RE = /^[0-9a-f]{64}$/;

class HttpError extends Error {
  constructor(status, code, message, detail = undefined) {
    super(message);
    this.status = status;
    this.code = code;
    this.detail = detail;
  }
}

function send(res, status, body) {
  const text = JSON.stringify(body);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
    "referrer-policy": "no-referrer",
  });
  res.end(text);
}

function requireScope(session, scope) {
  if (!session?.scopes?.includes(scope)) {
    throw new HttpError(403, "FORBIDDEN", `需要 ${scope} 权限`);
  }
}

async function readJson(req, limit = MAX_BODY) {
  let total = 0;
  const chunks = [];
  for await (const chunk of req) {
    total += chunk.length;
    if (total > limit) throw new HttpError(413, "BODY_TOO_LARGE", "请求体过大");
    chunks.push(chunk);
  }
  if (total === 0) return {};
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw new HttpError(400, "BAD_JSON", "请求体不是合法 JSON");
  }
}

function publicSource(src) {
  return {
    id: src.id,
    name: src.name,
    kinds: src.kinds,
    trust: src.trust,
    official: src.official,
    license: src.license,
    status: src.status,
    hashAlgos: src.hashAlgos,
    rateLimit: src.rateLimit,
    warnings: src.warnings || [],
    verifiedAt: src.verifiedAt,
  };
}

async function handleResolve(req, res, session) {
  requireScope(session, "read");
  const body = await readJson(req);
  const source = typeof body.source === "string" ? body.source : "";
  if (!Object.hasOwn(SOURCE_CATALOG, source)) {
    throw new HttpError(400, "UNSUPPORTED_SOURCE", "请选择支持的下载来源。");
  }
  if (source === "curseforge") {
    throw new HttpError(409, "SOURCE_DISABLED", "CurseForge 需要用户自备 API key，当前未启用");
  }
  if (!ENABLED_SOURCES.includes(source)) {
    throw new HttpError(400, "UNSUPPORTED_SOURCE", `来源未启用: ${source}`);
  }
  if (!PROVIDERS[source]) {
    throw new HttpError(501, "PROVIDER_NOT_IMPLEMENTED", `${source} provider 尚未实现`);
  }
  const resolved = await resolveComponent({
    source,
    gameVersion: typeof body.gameVersion === "string" ? body.gameVersion : "latest",
    loaderVersion: typeof body.loaderVersion === "string" ? body.loaderVersion : "latest",
    installerVersion: typeof body.installerVersion === "string" ? body.installerVersion : "latest",
    build: typeof body.build === "string" ? body.build : "latest",
  });
  // Never claim a download or a server: this endpoint is metadata only.
  send(res, 200, {
    source,
    status: resolved.status,
    gameVersion: resolved.gameVersion,
    javaMajor: resolved.javaMajor,
    loader: resolved.loader,
    artifact: resolved.artifact,
    artifacts: resolved.artifacts || [resolved.artifact],
    warnings: resolved.warnings || [],
    note: "metadata only; download and launch require separate confirmation/runtime",
  });
}

async function handleSearch(req, res, session, url) {
  requireScope(session, "read");
  const q = url.searchParams.get("q") ?? "";
  const projectType = url.searchParams.get("projectType") ?? "mod";
  const gameVersion = url.searchParams.get("gameVersion") ?? undefined;
  const loader = url.searchParams.get("loader") ?? undefined;
  const limit = Math.min(Math.max(Number(url.searchParams.get("limit") ?? 20), 1), 50);
  const offset = Math.max(Number(url.searchParams.get("offset") ?? 0), 0);
  const result = await searchProjects({
    query: q, projectType, gameVersion, loader, limit, offset,
  });
  send(res, 200, {
    results: result.hits,
    totalHits: result.totalHits,
    offset: result.offset,
    limit: result.limit,
    source: "modrinth",
    note: "license is per-project; installing requires components preflight/confirm",
  });
}

async function handleArtifact(req, res, session, config, sha256) {
  requireScope(session, "admin");
  if (session.instanceIds != null) throw new HttpError(403, "FORBIDDEN", "共享缓存需要不限实例范围的管理员权限");
  if (!SHA256_RE.test(sha256)) throw new HttpError(400, "BAD_SHA256", "sha256 格式无效");
  const root = join(config.dataDir, "cache", "artifacts");
  try {
    const meta = await readMetadata(root, sha256);
    send(res, 200, { artifact: meta });
  } catch {
    throw new HttpError(404, "ARTIFACT_NOT_FOUND", "缓存中没有该 artifact");
  }
}

function downloadCursor(raw) {
  if (raw === null) return null;
  try {
    if (!/^[a-z0-9_-]{1,160}$/i.test(raw)) throw new Error();
    const cursor = JSON.parse(Buffer.from(raw, "base64url").toString("utf8"));
    if (!isUuid(cursor?.id) || !Number.isSafeInteger(cursor.createdAtMs) || cursor.createdAtMs < 0) throw new Error();
    return cursor;
  } catch {
    throw new HttpError(400, "DOWNLOAD_RECORD_CURSOR_INVALID", "实例列表游标无效");
  }
}

async function handleDownloads(res, session, config, services, url, instanceId) {
  requireScope(session, "read");
  if (instanceId === undefined) {
    const { items, nextCursor } = services.instances.list({
      limit: 100, cursor: downloadCursor(url.searchParams.get("cursor")), allowedIds: session.instanceIds,
    });
    return send(res, 200, {
      sources: ENABLED_SOURCES.map(id => {
        const { id: sourceId, name, official, kinds, hashAlgos } = SOURCE_CATALOG[id];
        return { id: sourceId, name, official, kinds, hashAlgos };
      }),
      instances: items.map(({ id, name }) => ({ id, name })),
      nextCursor: nextCursor ? Buffer.from(JSON.stringify(nextCursor)).toString("base64url") : null,
    });
  }
  if (!isUuid(instanceId) || (session.instanceIds != null && !session.instanceIds.includes(instanceId))) {
    throw new HttpError(404, "DOWNLOAD_INSTANCE_NOT_FOUND", "实例下载记录不存在");
  }
  const instance = services.instances.get(instanceId);
  if (!instance || instance.deletedAtMs) throw new HttpError(404, "DOWNLOAD_INSTANCE_NOT_FOUND", "实例下载记录不存在");
  try {
    const records = await instanceDownloadRecords({ dataDir: config.dataDir, instance, coreReceipts: services.coreReceipts });
    return send(res, 200, records);
  } catch {
    throw new HttpError(503, "DOWNLOAD_RECORDS_UNAVAILABLE", "暂时无法读取实例下载记录");
  }
}

async function readCoreMeta(root) {
  try {
    return JSON.parse(await readFile(join(root, ".mc-core.json"), "utf8"));
  } catch (e) {
    if (e.code === "ENOENT") return null;
    throw e;
  }
}

function coreFabricVersionSelection(body, instance, source, gameVersion) {
  const importedLoader = source === "fabric" && instance.core?.type === "fabric" && gameVersion === instance.mcVersion
    ? instance.core.loaderVersion : null;
  return {
    loaderVersion: typeof body.loaderVersion === "string" ? body.loaderVersion : (importedLoader || "latest"),
    installerVersion: typeof body.installerVersion === "string" ? body.installerVersion : "latest",
  };
}

async function handleCore({ req, res, session, services, config, instanceId, tail }) {
  if (session?.instanceIds && !session.instanceIds.includes(instanceId)) {
    throw new HttpError(403, "INSTANCE_FORBIDDEN", "无权访问该实例");
  }
  const instance = services.instanceService.getOrThrow(instanceId);
  const root = instance.isolation?.rootDir;
  if (!root) throw new HttpError(500, "INSTANCE_ROOT_MISSING", "实例缺少 rootDir");
  if (req.method === "GET" && tail.length === 0) {
    requireScope(session, "read");
    return send(res, 200, { core: await readCoreMeta(root), instance: {
      id: instance.id, name: instance.name, state: instance.state,
      mcVersion: instance.mcVersion, core: instance.core,
    } }), true;
  }
  if (req.method === "POST" && tail.length === 1 && tail[0] === "plan") {
    requireScope(session, "operate");
    const body = await readJson(req);
    const source = typeof body.source === "string" ? body.source : "mojang";
    const gameVersion = typeof body.gameVersion === "string" ? body.gameVersion : instance.mcVersion;
    if (!/^\d+\.\d+(\.\d+)?$/.test(gameVersion)) {
      throw new HttpError(400, "MC_VERSION_INVALID", "gameVersion 需形如 1.21.4");
    }
    const resolved = await resolveComponent({
      source, gameVersion,
      build: preferredLoaderBuild(source, gameVersion, typeof body.build === "string" ? body.build : "latest"),
      ...coreFabricVersionSelection(body, instance, source, gameVersion),
    });
    const installer = isForgeFamily(source);
    const spec = managedLoaderSpec(source, resolved.gameVersion, resolved.loader?.version);
    const executableInstaller = process.platform === "darwin" && spec && installerMatchesRelease(resolved.artifact, spec);
    const javaMajor = executableInstaller ? spec.javaMajor : resolved.javaMajor ?? null;
    const bound = instance.javaBinding || null;
    const java = {
      requiredMajor: javaMajor,
      bound: bound ? {
        runtimeId: bound.runtimeId, absPath: bound.absPath,
        vendor: bound.vendor, version: bound.version, arch: bound.arch,
      } : null,
      compatible: bound && javaMajor != null ? Number(String(bound.version).split(".")[0]) === javaMajor : null,
      note: executableInstaller ? "安装与启动使用实例绑定的已登记 Java" : "start 使用实例下次启动的 Java 绑定",
    };
    return send(res, 200, {
      plan: {
        source,
        gameVersion: resolved.gameVersion,
        javaMajor,
        loader: resolved.loader,
        artifact: resolved.artifact,
        warnings: executableInstaller
          ? (resolved.warnings || []).filter(warning => warning.code !== "INSTALLER_NOT_RUN")
          : resolved.warnings || [],
        capabilities: resolved.capabilities ?? null,
        availableVersions: resolved.availableVersions ?? null,
        java,
        requiresConfirmation: true,
        executable: !installer || executableInstaller === true,
        requiresInstallerTrust: installer,
        note: executableInstaller ? "确认后隔离运行已校验的官方安装器" :
          installer ? "此构建支持下载并校验安装器" : "确认后下载安装 server.jar",
      },
    }), true;
  }
  if (req.method !== "POST" || tail.length !== 0) return false;
  requireScope(session, "operate");
  if (instance.state !== "stopped") {
    throw new HttpError(409, "INSTANCE_RUNNING",
      `核心安装要求实例 stopped；当前 ${instance.state}`, { restartRequired: true });
  }
  const locks = services?.instanceLocks;
  if (!locks || typeof locks.inspect !== "function" || typeof locks.acquire !== "function" ||
      typeof locks.withLock !== "function") {
    throw new HttpError(503, "LOCK_UNAVAILABLE", "实例操作锁服务不可用，拒绝写核心");
  }
  const holder = locks.inspect(instanceId);
  if (holder) {
    // A raw inspect row may be stale. Ask the provider's authoritative CAS to
    // distinguish active vs reclaimable; if reclaimable, release immediately and
    // let the operation acquire it at the actual commit point.
    let probe;
    try {
      probe = await locks.acquire(instanceId, { purpose: "core-write", waitMs: 0, operationId: null });
    } catch (e) {
      const code = e?.code === "INSTANCE_BUSY" || e?.code === "LOCK_TIMEOUT"
        ? "INSTANCE_BUSY" : "LOCK_UNAVAILABLE";
      throw new HttpError(code === "INSTANCE_BUSY" ? 409 : 503, code,
        code === "INSTANCE_BUSY" ? "实例有活跃写锁，核心安装被拒绝" : "实例操作锁预检失败",
        e?.details ?? e?.detail ?? (holder ? {
          holderPurpose: holder.purpose,
          holderPid: holder.owner_pid,
          holderOperationId: holder.operation_id,
        } : null));
    }
    try {
      await probe.release();
    } catch (e) {
      throw new HttpError(503, "LOCK_RELEASE_FAILED", "锁预检后释放失败，拒绝继续", {
        code: e?.code ?? null,
      });
    }
  }
  const body = await readJson(req);
  if (body.replaceExisting === true || body.candidate === true) {
    throw new HttpError(409, "USE_RUNTIME_MIGRATION",
      "替换已有实例根必须走 runtime migration 候选事务（prebackup+candidate），sources 不重复实现引擎",
      { migration: "runtime", prebackupRequired: true });
  }
  const source = typeof body.source === "string" ? body.source : "mojang";
  const gameVersion = typeof body.gameVersion === "string" ? body.gameVersion : instance.mcVersion;
  if (!/^\d+\.\d+(\.\d+)?$/.test(gameVersion)) {
    throw new HttpError(400, "MC_VERSION_INVALID", "gameVersion 需形如 1.21.4");
  }
  if (!CORE_SOURCES.has(source)) {
    if (!isForgeFamily(source)) {
      throw new HttpError(400, "CORE_SOURCE_UNSUPPORTED", "请选择支持的核心来源。");
    }
    if (body.installerTrusted !== true) {
      throw new HttpError(428, "INSTALLER_TRUST_REQUIRED", "需要明确信任官方安装器");
    }
    const build = typeof body.build === "string" ? body.build : "latest";
    if (body.downloadOnly !== true) {
      const spec = build === "latest" ? null : managedLoaderSpec(source, gameVersion, build);
      if (body.downloadOnly !== false || process.platform !== "darwin" || !spec) {
        throw new HttpError(409, "INSTALLER_EXECUTION_UNSUPPORTED", "此请求只支持下载并校验安装器");
      }
      if (body.confirm !== true || typeof body.expectedSha1 !== "string" || !/^[a-f0-9]{40}$/i.test(body.expectedSha1)) {
        throw new HttpError(428, "INSTALLER_CONFIRM_REQUIRED", "请先核对精确构建和官方校验值，再确认运行安装器");
      }
      if (body.expectedSha1.toLowerCase() !== spec.installerSha1) {
        throw new HttpError(409, "INSTALLER_PLAN_STALE", "审查的校验值与此官方构建不一致");
      }
      if ((instance.core?.type ?? instance.core) !== source || instance.mcVersion !== gameVersion) {
        throw new HttpError(409, "INSTALLER_INSTANCE_MISMATCH", "安装器来源或游戏版本与实例不匹配");
      }
      let reviewedJava;
      try {
        reviewedJava = registeredLoaderJava(services, instanceId, spec.javaMajor);
      } catch (e) {
        if (e.code === "INSTALLER_JAVA_REQUIRED") throw new HttpError(409, e.code, e.message);
        throw e;
      }
      const resolved = await resolveComponent({ source, gameVersion, build });
      if (!installerMatchesRelease(resolved.artifact, spec)) {
        throw new HttpError(409, "INSTALLER_PLAN_STALE", "官方安装器信息已变化，请重新生成计划");
      }
      const op = runOperation({
        services, kind: "core.installer.install", instanceId,
        run: (ctx) => installManagedLoader({
          ...ctx, services, dataDir: config.dataDir, instanceId, root, spec, artifact: resolved.artifact, reviewedJava, downloadImpl: downloadCoreArtifact,
        }).catch(error => { throw publicInstallerError(error); }),
      });
      return send(res, 202, { operation: services.operations.view(op), kind: "core.installer.install" }), true;
    }
    const resolved = await resolveComponent({ source, gameVersion, build });
    const op = runOperation({
      services,
      kind: "core.installer.download",
      instanceId,
      run: async ({ signal, progress }) => stageInstaller({
        artifact: resolved.artifact,
        instanceRoot: root,
        cacheRoot: join(config.dataDir, "cache", "artifacts"),
        downloadsRoot: join(config.dataDir, "cache", "downloads"),
        signal, progress, downloadImpl: downloadCoreArtifact,
      }),
    });
    return send(res, 202, {
      operation: services.operations.view(op),
      kind: "core.installer.download",
      note: "installer staged/verified only; no loader execution and no start",
    }), true;
  }
  const op = runOperation({
    services,
    kind: "core.install",
    instanceId,
    run: async ({ signal, progress, operationId, beginCommit, commitWarning }) => {
      progress({ phase: "resolve", done: 0, total: 1, bytes: 0 });
      const resolved = await resolveComponent({
        source, gameVersion,
        build: typeof body.build === "string" ? body.build : "latest",
        ...coreFabricVersionSelection(body, instance, source, gameVersion),
      });
      const artifact = resolved.artifact;
      if (!artifact?.url) throw Object.assign(new Error("provider returned no artifact"), { code: "ARTIFACT_MISSING" });
      progress({ phase: "download", done: 0, total: artifact.size || 0, bytes: 0 });
      const cacheRoot = join(config.dataDir, "cache", "artifacts");
      const downloadsRoot = join(config.dataDir, "cache", "downloads");
      const downloaded = await downloadCoreArtifact({
        artifact, cacheRoot, downloadsRoot, signal,
        onProgress: (bytes, total, attempt) => progress({
          phase: "download", done: bytes, total: total || artifact.size || 0, bytes, attempt,
        }),
      });
      if (!downloaded.verified || !downloaded.sha256) {
        throw Object.assign(new Error("artifact was not verified"), { code: "HASH_MISSING" });
      }
      const meta = await writeCoreArtifact({
        instanceId, root, services, source, resolved, artifact, downloaded,
        operationId, signal, beginCommit, commitWarning,
      });
      progress({ phase: "installed", done: 1, total: 1, bytes: downloaded.size });
      return { core: meta, instanceId, restartRequired: false };
    },
  });
  return send(res, 202, {
    operation: services.operations.view(op),
    kind: "core.install",
    note: "async install; start still requires eulaAccepted=true and trustJar=true",
  }), true;
}

async function handleCoreLibrary({ req, res, url, session, services, config, tail, authorizeOffline }) {
  requireScope(session, "admin");
  if (session.instanceIds !== null) throw new HttpError(403, "FORBIDDEN", "共享核心缓存需要不限实例范围的管理员权限");
  const cacheRoot = join(config.dataDir, "cache", "artifacts");
  if (req.method === "GET" && tail.length === 0) {
    const items = await listCoreLibrary(cacheRoot);
    const offline = authorizeOffline && offlineAvailable(services);
    if (offline) {
      authorizeOffline();
      libraryProofs(services.instances.db, config.dataDir).annotate(items);
    }
    return send(res, 200, { items, operationId: services.operations.activeLibraryOperation(CORE_LIBRARY_OPERATION),
      ...(offline && { canInstallOffline: true }) });
  }
  if (req.method === "GET" && tail.length === 1 && tail[0] === "builds") {
    const source = url.searchParams.get("source");
    const gameVersion = url.searchParams.get("gameVersion");
    return send(res, 200, { source, gameVersion, builds: await coreLibraryBuilds({ source, gameVersion }) });
  }
  if (req.method === "POST" && tail.length === 2 && tail[1] === "verify") {
    return send(res, 200, await verifyCoreLibraryEntry(cacheRoot, tail[0], AbortSignal.timeout(30_000)));
  }
  requireScope(session, "operate");
  if (req.method === "POST" && tail.length === 2 && tail[1] === "install-offline") {
    if (!authorizeOffline) throw new HttpError(403, "FORBIDDEN", "仅本机完整管理员可从资源库离线安装核心。");
    const key = tail[0];
    if (!SHA256_RE.test(key) || req.url !== "/api/v1/sources/core-library/" + key + "/install-offline" || req.headers["content-encoding"]) {
      throw new HttpError(400, "BAD_REQUEST", "请使用资源库中的核心记录，不能附加参数。");
    }
    // This flat confirmation has exactly three scalars and no literal colon
    // in any field. Do not let JSON.parse silently collapse duplicate keys.
    const body = await readGuestJson(req, Math.min(config.limits.maxBodyBytes ?? 512, 512),
      text => text.split(":").length === 4 ? JSON.parse(text) : null);
    if (Object.keys(body).length !== 3 || !isUuid(body.instanceId) || body.instanceId !== body.instanceId.toLowerCase() ||
        typeof body.expectedSha256 !== "string" || !SHA256_RE.test(body.expectedSha256) ||
        !Number.isSafeInteger(body.verifiedAtMs) || body.verifiedAtMs < 1) {
      throw new HttpError(400, "BAD_REQUEST", "请核对目标实例、核心摘要和核验时间。");
    }
    const { installOffline } = await import("./offline-core.mjs");
    if (res.destroyed) return;
    const op = installOffline({ services, dataDir: config.dataDir, key, body, authorize: authorizeOffline });
    return send(res, 202, { operation: services.operations.view(op) });
  }
  if (req.method === "POST" && tail.length === 1 && tail[0] === "plan") {
    return send(res, 200, { plan: await coreLibraryPlan(await readJson(req), AbortSignal.timeout(30_000)) });
  }
  if (req.method === "POST" && tail.length === 0) {
    const body = await readJson(req);
    const op = startCoreLibrary(body, { services, dataDir: config.dataDir, actor: session.actor });
    return send(res, 202, { operation: services.operations.view(op) });
  }
  throw new HttpError(404, "NOT_FOUND", "未知核心缓存入口");
}

/**
 * @returns {Promise<boolean>} true when a response was written
 */
export async function handle({ req, res, url, session, parts, services, config, authorizeOffline }) {
  try {
    // Core one-click install: /api/v1/instances/{id}/core (runtime delegates).
    if (parts[2] === "instances" && parts[4] === "core") {
      return await handleCore({
        req, res, session, services, config,
        instanceId: parts[3], tail: parts.slice(5),
      });
    }
    // parts: [api, v1, sources, ...]
    if (parts[2] !== "sources") return false;
    const tail = parts.slice(3);
    if (tail[0] === "core-library") {
      await handleCoreLibrary({ req, res, url, session, services, config, tail: tail.slice(1), authorizeOffline });
      return true;
    }

    if (tail[0] === "custom") {
      return await handleCustomSources({ req, res, url, session, tail: tail.slice(1), services, config, send, readJson });
    }

    if (req.method === "GET" && tail.length === 0) {
      requireScope(session, "read");
      send(res, 200, {
        sources: ENABLED_SOURCES.map((id) => publicSource(SOURCE_CATALOG[id])),
      });
      return true;
    }
    if (req.method === "GET" && tail.length === 1 && tail[0] === "search") {
      await handleSearch(req, res, session, url);
      return true;
    }
    if (req.method === "GET" && tail[0] === "downloads" && tail.length <= 2) {
      await handleDownloads(res, session, config, services, url, tail[1]);
      return true;
    }
    if (tail[0] === "marketplace") {
      if (req.method === "GET" && tail.length === 3 && tail[1] === "install-attempts") {
        requireScope(session, "operate");
        send(res, 200, requireMarketplaceAttempts(services).get(tail[2], session));
        return true;
      }
      requireScope(session, "read");
      if (req.method === "GET" && tail.length === 1) {
        if (res.destroyed) return true;
        const controller = new AbortController();
        const disconnect = () => controller.abort();
        res.once?.("close", disconnect);
        try {
          const opts = services.marketplaceModrinthOptions;
          const signal = opts?.signal ? AbortSignal.any([opts.signal, controller.signal]) : controller.signal;
          const page = await findMarketplaceProjects({ url, session, services, opts: { ...opts, signal } });
          if (!controller.signal.aborted) send(res, 200, page);
        } catch (error) {
          if (!controller.signal.aborted) throw error;
        } finally { res.off?.("close", disconnect); }
        return true;
      }
      if (req.method === "POST" && tail.length === 2 && tail[1] === "pack-plan") {
        send(res, 200, { plan: await reviewMarketplacePack({ body: await readJson(req), session, services }) });
        return true;
      }
      if (req.method === "POST" && tail.length === 2 && tail[1] === "pack-import") {
        requireScope(session, "operate");
        const key = req.headers?.["idempotency-key"];
        const accepted = await importMarketplacePack({
          body: await readJson(req), session, config, services, key, opts: services.marketplaceModrinthOptions,
        });
        send(res, 202, key === undefined ? { operation: services.operations.view(accepted) } : accepted);
        return true;
      }
      return false;
    }
    if (req.method === "GET" && tail.length === 1) {
      requireScope(session, "read");
      const src = SOURCE_CATALOG[tail[0]];
      if (!src || !ENABLED_SOURCES.includes(tail[0])) {
        throw new HttpError(404, "SOURCE_NOT_FOUND", "未知来源");
      }
      send(res, 200, { source: publicSource(src) });
      return true;
    }
    if (req.method === "POST" && tail.length === 1 && tail[0] === "resolve") {
      await handleResolve(req, res, session);
      return true;
    }
    if (req.method === "GET" && tail.length === 2 && tail[0] === "artifacts") {
      await handleArtifact(req, res, session, config, tail[1]);
      return true;
    }
    return false;
  } catch (e) {
    // Retain the old singular detail for existing clients. Only a built-in
    // catalog read can supply the additional structured API details.
    const details = catalogDetails(e);
    if (e instanceof HttpError || e instanceof MarketplaceError || e instanceof MarketplaceAttemptError || e instanceof ApiError || e instanceof CustomSourceError) {
      send(res, e.status, { error: { code: e.code, message: e.message, detail: e.detail, details } });
      return true;
    }
    if (e instanceof OperationQueueError) {
      send(res, e.code === "OPERATION_QUEUE_FULL" ? 429 : 503, { error: { code: e.code, message: e.message } });
      return true;
    }
    if (parts[2] === "sources" && parts[3] === "core-library" &&
        ((req.method === "GET" && parts.length === 4) || parts[5] === "install-offline")) {
      send(res, 503, { error: { code: "CORE_LIBRARY_UNAVAILABLE", message: "无法读取本机核心资源库，请检查数据目录和磁盘权限。" } });
      return true;
    }
    if (e.code === "VERSION_NOT_FOUND") {
      send(res, 404, {
        error: { code: "VERSION_NOT_FOUND", message: e.message, detail: e.detail ?? null, details },
      });
      return true;
    }
    send(res, 502, {
      error: { code: e.code || "SOURCE_ERROR", message: e.message || "来源请求失败", detail: e.detail ?? null, details },
    });
    return true;
  }
}
