// Component routes (runtime delegates /api/v1/instances/{id}/components here).
// Mutations require the instance to be stopped; no JAR/script is executed.
// Large downloads/installs run as bounded async Operations (202 + operation id).

import { randomUUID } from "node:crypto";
import { readFile, realpath, stat } from "node:fs/promises";
import { join, relative, resolve, sep } from "node:path";

import { handlePluginSettingsTranslation, PluginSettingsTranslationError } from "../ai/plugin-settings-translation.mjs";
import { downloadArtifact } from "../sources/download.mjs";
import { hashFile } from "../sources/cache.mjs";
import { catalogDetails, catalogFailure } from "../sources/catalog-feedback.mjs";
import { runOperation, OperationQueueError } from "../sources/operations.mjs";
import { MarketplaceAttemptError, requireMarketplaceAttempts } from "../sources/marketplace-attempts.mjs";
import { pluginLoadersFor, resolveComponent as resolveModrinth } from "../sources/providers/modrinth.mjs";
import { preflightComponent } from "./preflight.mjs";
import { dependencyCheck } from "./dependencies.mjs";
import { inspectJar } from "./jar.mjs";
import { assertComponentJournalClear, clearPendingRemoval, readPendingRemoval, writeJournal, writePendingRemoval } from "./crash-journal.mjs";
import { importedModInventory } from "./imported-inventory.mjs";
import { ApiError } from "../core/errors.js";
import { PluginSettingsError, pluginSettingsTranslationInput, readPluginSettings, writePluginSettings } from "./plugin-settings.mjs";
import {
  ComponentError,
  installComponent,
  listComponents,
  listComponentsForDisplay,
  removeComponent,
  rollbackComponent,
  setComponentEnabled,
  upgradeLocalComponent,
} from "./install.mjs";

const MAX_BODY = 64 * 1024;

class HttpError extends Error {
  constructor(status, code, message, detail = undefined) {
    super(message);
    this.status = status;
    this.code = code;
    this.detail = detail;
  }
}

function send(res, status, body) {
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
    "referrer-policy": "no-referrer",
  });
  res.end(JSON.stringify(body));
}

function requireScope(session, scope) {
  if (!session?.scopes?.includes(scope)) {
    throw new HttpError(403, "FORBIDDEN", `需要 ${scope} 权限`);
  }
}

async function readJson(req) {
  let total = 0;
  const chunks = [];
  for await (const chunk of req) {
    total += chunk.length;
    if (total > MAX_BODY) throw new HttpError(413, "BODY_TOO_LARGE", "请求体过大");
    chunks.push(chunk);
  }
  if (total === 0) return {};
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw new HttpError(400, "BAD_JSON", "请求体不是合法 JSON");
  }
}

async function handleSettingsTranslation({ req, res, url, session, services, config, instanceId, rawComponentId }) {
  if (req.method !== "GET" && req.method !== "POST") {
    throw new HttpError(405, "METHOD_NOT_ALLOWED", "该接口不支持此请求方法");
  }
  const post = req.method === "POST";
  requireScope(session, post ? "operate" : "read");
  let componentId;
  try { componentId = decodeURIComponent(rawComponentId); }
  catch { throw new HttpError(400, "COMPONENT_ID_INVALID", "组件 ID 无效"); }
  const file = url.searchParams.get("file") ?? undefined;
  const ifMatch = req.headers["if-match"];
  if (post && typeof ifMatch !== "string") {
    throw new HttpError(428, "PLUGIN_TRANSLATION_PRECONDITION_REQUIRED", "请先读取当前插件配置。");
  }
  const request = post ? await readJson(req) : undefined;
  const input = await pluginSettingsTranslationInput({ services, instanceId, componentId, file, ifMatch });
  const controller = new AbortController();
  const onClose = () => controller.abort();
  res.once("close", onClose);
  if (res.destroyed) onClose();
  try {
    const result = await handlePluginSettingsTranslation({
      config, services, input, session, request, canOperate: session.scopes.includes("operate"), signal: controller.signal,
    });
    if (!res.destroyed) send(res, 200, result);
  } catch (error) {
    if (res.destroyed) return;
    if (error instanceof PluginSettingsTranslationError) throw new HttpError(error.status, error.code, error.message);
    throw error;
  } finally {
    res.off("close", onClose);
  }
}

function inside(root, target) {
  const rel = relative(resolve(root), resolve(target));
  return rel === "" || (!rel.startsWith(".." + sep) && rel !== ".." && !rel.startsWith(sep));
}

function loaderOf(instance) {
  const core = instance?.core?.type;
  const loader = instance?.core?.loader;
  if (loader) return String(loader).replace(/-loader$/, "");
  if (["fabric", "forge", "neoforge", "quilt"].includes(core)) return core;
  return null;
}

function javaMajorOf(instance) {
  const v = instance?.javaBinding?.version;
  if (!v) return null;
  const major = Number(String(v).split(".")[0]);
  return Number.isInteger(major) ? major : null;
}

function instanceForPreflight(instance) {
  return {
    core: instance?.core?.type,
    mcVersion: instance?.mcVersion,
    loader: loaderOf(instance),
    loaderVersion: instance?.core?.loaderVersion ?? null,
    javaMajor: javaMajorOf(instance),
  };
}

function assertStopped(instance) {
  if (instance.state !== "stopped") {
    throw new HttpError(
      409,
      "INSTANCE_MUST_BE_STOPPED",
      `组件变更要求实例 stopped；当前 ${instance.state}`,
      { restartRequired: true, state: instance.state }
    );
  }
}

async function resolveLocalFile(config, rawPath) {
  if (typeof rawPath !== "string" || !rawPath) {
    throw new HttpError(400, "PATH_REQUIRED", "本地组件需要 path");
  }
  const roots = [join(config.dataDir, "imports"), join(config.dataDir, "instances", ".staging")];
  let file;
  try {
    file = await realpath(rawPath);
  } catch {
    throw new HttpError(404, "FILE_NOT_FOUND", "本地组件文件不存在");
  }
  for (const root of roots) {
    let realRoot;
    try {
      realRoot = await realpath(root);
    } catch {
      continue;
    }
    if (inside(realRoot, file)) return file;
  }
  throw new HttpError(403, "PATH_FORBIDDEN", "本地组件只允许从导入收件箱读取");
}

function validateNewProject(body, action) {
  if (!Object.hasOwn(body ?? {}, "newProjectOnly")) return;
  const allowed = ["newProjectOnly", "source", "kind", "projectIdOrSlug", "versionId"];
  if (action === "install") allowed.push("expectedSha512", "confirm");
  const id = value => typeof value === "string" && /^[A-Za-z0-9]{8}$/.test(value);
  if (!action || body.newProjectOnly !== true || body.source !== "modrinth" ||
      !["plugin", "mod"].includes(body.kind) || !id(body.projectIdOrSlug) ||
      (body.versionId !== undefined && !id(body.versionId)) || Object.keys(body).some(k => !allowed.includes(k))) {
    throw new HttpError(400, "COMPONENT_PREREQUISITE_INVALID",
      "前置安装仅支持明确的 Modrinth 项目和版本，请从组件计划重新选择。");
  }
}

async function prepareModrinthInstall(body, instance, instanceRoot, { allowBlocked = false, opts, dataDir } = {}) {
  if (body.expectedSha512 !== undefined && body.confirm !== true) {
    throw new HttpError(400, "MARKETPLACE_CONFIRMATION_REQUIRED", "请明确确认安装已审查的组件");
  }
  const pluginLoaders = pluginLoadersFor(instance.core?.type);
  const prerequisite = body.newProjectOnly === true
    ? await (await import("./prerequisite.mjs")).resolvePrerequisite(body, instance, dataDir, opts)
    : null;
  const resolved = prerequisite?.resolved ?? await resolveModrinth({
    projectIdOrSlug: body.projectIdOrSlug ?? body.projectId ?? body.slug,
    kind: body.kind,
    gameVersion: instance.mcVersion,
    loader: body.loader ?? loaderOf(instance),
    ...((body.kind == null || body.kind === "plugin") && pluginLoaders.length ? { loaders: pluginLoaders } : {}),
    versionId: body.versionId ?? null,
    side: "server",
    fileExtension: ".jar",
    opts,
  }).catch(error => {
    if (error.code !== "VERSION_NOT_FOUND") throw error;
    const blocked = body.versionId != null
      ? new HttpError(409, "MARKETPLACE_PLAN_STALE", "无法核实所选项目、版本或兼容文件，请重新选择版本。")
      : new HttpError(409, "COMPONENT_RELEASE_NOT_FOUND", "没有可核实的兼容服务端版本，请核对游戏版本和加载器。");
    throw catalogFailure(blocked, error);
  });
  const kind = resolved.kind;
  if (!kind) {
    throw new HttpError(400, "COMPONENT_KIND_INVALID", "该 Modrinth 项目不是可安装的 mod/plugin/datapack");
  }
  if (body.kind != null && body.kind !== kind) {
    throw new HttpError(409, "COMPONENT_KIND_MISMATCH", "请求的组件类型与 Modrinth 项目类型不同");
  }
  if (body.versionId && /^[a-zA-Z0-9]{8}$/.test(body.projectIdOrSlug) &&
      ![resolved.project.id, resolved.project.slug].includes(body.projectIdOrSlug)) {
    throw new HttpError(409, "MARKETPLACE_PLAN_STALE", "官方版本所属的项目与所选项目不符，请重新查看。");
  }
  if (body.expectedSha512 !== undefined && (
    typeof body.expectedSha512 !== "string" || !/^[a-f0-9]{128}$/i.test(body.expectedSha512) ||
    body.versionId !== resolved.version.id || body.projectIdOrSlug !== resolved.project.id ||
    body.expectedSha512.toLowerCase() !== resolved.artifact.hashes.sha512
  )) {
    throw new HttpError(409, "MARKETPLACE_PLAN_STALE", "项目、版本或官方 SHA-512 已变化，请重新查看安装计划");
  }
  const target = instanceForPreflight(instance);
  if (kind === "plugin" && pluginLoaders.length) {
    if (!resolved.loaders.some(loader => pluginLoaders.includes(loader))) {
      throw new HttpError(409, "LOADER_MISMATCH", "该插件版本未声明支持当前服务端。");
    }
    target.loader = null; // The compatible Bukkit family was checked above.
  }
  const pre = preflightComponent({
    kind,
    instance: target,
    project: {
      id: resolved.project.id,
      slug: resolved.project.slug,
      loaders: resolved.loaders,
      gameVersions: resolved.gameVersions,
      license: resolved.project.license,
      foliaCompatible: resolved.loaders.includes("folia"),
    },
    file: {
      sha256: resolved.artifact.sha256 ?? null,
      sha1: resolved.artifact.hashes?.sha1 ?? null,
      sha512: resolved.artifact.hashes?.sha512 ?? null,
      size: resolved.artifact.size ?? null,
      fileName: resolved.artifact.fileName ?? null,
    },
    env: resolved.fileEnv,
  });
  const installed = prerequisite ? (await prerequisite.read()).index.components : await listComponents(instanceRoot);
  const deps = dependencyCheck({
    dependencies: resolved.version.dependencies,
    installed,
    selfProjectId: resolved.project.id,
  });
  const blockers = [...pre.blockers, ...deps.blockers];
  const warnings = [...pre.warnings, ...deps.warnings];
  if (blockers.length && !allowBlocked) {
    throw new HttpError(409, "COMPONENT_PREFLIGHT_FAILED", "组件预检未通过", {
      blockers, warnings, dependencies: deps.dependencies, autoInstall: false,
    });
  }
  return { resolved, kind, blockers, warnings, dependencies: deps.dependencies, prerequisite };
}

async function prepareLocalInstall(body, instance, instanceRoot, config, { allowBlocked = false } = {}) {
  if (body.trustConfirmed !== true) {
    throw new HttpError(
      403,
      "LOCAL_TRUST_CONFIRMATION_REQUIRED",
      "本地 JAR 需要 trustConfirmed=true；工具不会执行它，但你必须确认来源可信"
    );
  }
  const file = await resolveLocalFile(config, body.path);
  const st = await stat(file);
  if (!st.isFile() || st.size === 0) throw new HttpError(400, "FILE_INVALID", "组件文件无效");
  if (st.size > 64 * 1024 * 1024) {
    throw new HttpError(413, "COMPONENT_TOO_LARGE", "本地组件超过 64 MiB 上限");
  }
  const sha256 = await hashFile(file);
  const jar = await inspectJar(file);
  if (jar.format === "invalid") {
    throw new HttpError(409, "LOCAL_JAR_METADATA_INVALID", "本地 JAR 的组件元数据无法解析");
  }
  if (jar.format === "unknown" && body.unknownJarOverride !== true) {
    throw new HttpError(409, "LOCAL_JAR_METADATA_UNVERIFIED",
      "JAR 没有可识别的 loader/kind 元数据；默认不兼容。请确认来源并显式传 unknownJarOverride=true",
      { unverified: true, metadataFile: null, requiresExplicitOverride: true });
  }
  const kind = body.kind || jar.kind;
  if (!kind) {
    throw new HttpError(400, "COMPONENT_KIND_UNKNOWN",
      "无法从 JAR 元数据判断类型；请显式提供 kind（mod/plugin）并确认来源");
  }
  if (jar.kind && kind !== jar.kind) {
    throw new HttpError(409, "COMPONENT_KIND_MISMATCH",
      `JAR 元数据判定为 ${jar.kind}，请求为 ${kind}`);
  }
  const pre = preflightComponent({
    kind,
    instance: instanceForPreflight(instance),
    project: {
      id: `local:${sha256.slice(0, 16)}`,
      slug: null,
      loaders: jar.loader ? [jar.loader === "bukkit" ? "paper" : jar.loader] : null,
      gameVersions: null,
      license: { id: "unknown" },
    },
    file: { sha256, size: st.size, fileName: file.split("/").pop() },
    env: { server: jar.environment === "client" ? "unsupported" : "required" },
  });
  // A JAR's loader metadata is stronger than an extension; surface unknown jars.
  const warnings = [...pre.warnings];
  if (jar.format === "unknown") {
    warnings.push({
      code: "LOCAL_JAR_UNKNOWN_METADATA_OVERRIDE",
      message: "JAR 无可识别元数据；用户显式 unknownJarOverride=true，按 unverified 处理，仍不保证兼容/可加载",
    });
  }
  if (pre.blockers.length && !allowBlocked) {
    throw new HttpError(409, "COMPONENT_PREFLIGHT_FAILED", "组件预检未通过",
      { blockers: pre.blockers, warnings, dependencies: { required: [], missing: [], optional: [], incompatible: [], autoInstall: false } });
  }
  return {
    file, sha256, size: st.size, jar, kind, warnings, blockers: pre.blockers,
    unverified: jar.format === "unknown",
    dependencies: { required: [], missing: [], optional: [], incompatible: [], autoInstall: false },
  };
}

async function installFromResolved({
  services, dependencies, instanceId, instanceRoot, kind, artifact, fileName, sha256,
  component, cacheRoot, downloadsRoot, signal, progress, extraWarnings, operationId, dataDir, beginCommit,
  updateGuard, prerequisite, reauthorize,
}) {
  // Unbounded download stays outside the instance mutation lock.
  progress({ phase: "downloading", done: 0, total: artifact.size || 0, bytes: 0 });
  const downloaded = await downloadArtifact({
    artifact,
    cacheRoot,
    downloadsRoot,
    signal,
    requestImpl: services.marketplaceModrinthOptions?.requestImpl,
    resolver: services.marketplaceModrinthOptions?.resolver,
    onProgress: (bytes, total, attempt) => progress({
      phase: "downloading", done: bytes, total: total || artifact.size || 0, bytes, attempt,
    }),
  });
  const finalSha = sha256 || downloaded.sha256;
  progress({ phase: "installing", done: 0, total: 1, bytes: 0, attempt: undefined });
  return withComponentLock(services, instanceId, {
    operationId, signal, expectedRoot: instanceRoot, dataDir,
  }, async () => {
    const actual = await hashFile(downloaded.cachePath);
    if (actual !== finalSha) {
      throw new HttpError(409, "COMPONENT_SOURCE_CHANGED", "下载源文件在发布前发生变化");
    }
    // Remote verified receipt is authoritative: use the callback/inspected descriptor
    // and the downloaded bytes' final URL/size/hashes/upstream unconditionally; do
    // not let a caller/legacy component.artifact override verified evidence.
    let inspectedDescriptor = null;
    try { inspectedDescriptor = await inspectJar(downloaded.cachePath); } catch { inspectedDescriptor = null; }
    const artifactReceipt = {
      url: downloaded.finalUrl ?? artifact.url ?? null,
      fileName: fileName ?? downloaded.fileName ?? artifact.fileName ?? null,
      size: downloaded.size,
      hashes: downloaded.hashes,
      upstream: artifact.upstream ?? null,
    };
    if (artifactReceipt.size !== downloaded.size) {
      throw new HttpError(409, "COMPONENT_SOURCE_CHANGED", "verified receipt size mismatch");
    }
    if (artifactReceipt.hashes?.sha256 && artifactReceipt.hashes.sha256 !== finalSha) {
      throw new HttpError(409, "COMPONENT_SOURCE_CHANGED", "verified receipt sha256 mismatch");
    }
    const fresh = prerequisite ? await prerequisite.read(finalSha) : null;
    const installed = updateGuard
      ? await (await import("./updates.mjs")).recheckUpgrade({ services, dataDir, instanceId, signal, guard: updateGuard })
      : fresh?.index.components ?? await listComponents(instanceRoot);
    const current = dependencyCheck({ dependencies, installed, selfProjectId: component.project.id });
    if (current.blockers.length) {
      throw new HttpError(409, "COMPONENT_PREFLIGHT_FAILED", "下载完成后的依赖复核未通过", current);
    }
    reauthorize?.();
    beginCommit?.();
    const record = await installComponent({
      instanceRoot,
      kind,
      sourcePath: downloaded.cachePath,
      fileName,
      sha256: finalSha,
      size: downloaded.size,
      component: { ...component, descriptor: inspectedDescriptor, artifact: artifactReceipt },
      ...(fresh ? { newProject: { index: fresh.index, recheck: fresh.recheck, reauthorize } } : {}),
      ...(updateGuard ? { enable: updateGuard.enabled, expectedRevision: updateGuard.revision } : {}),
    });
    return { component: record, warnings: extraWarnings || [], restartRequired: false };
  });
}

async function handlePlan(req, res, session, services, config, instance, authorizeComponent) {
  requireScope(session, "operate");
  const body = await readJson(req);
  validateNewProject(body, "plan");
  if (body.newProjectOnly) authorizeComponent();
  const instanceRoot = instance.isolation?.rootDir;
  if (!instanceRoot) throw new HttpError(500, "INSTANCE_ROOT_MISSING", "实例缺少 rootDir");
  const source = body.source === "local" ? "local" : "modrinth";
  if (source === "local") {
    try {
      const local = await prepareLocalInstall(body, instance, instanceRoot, config, { allowBlocked: true });
      return send(res, 200, {
        plan: {
          source: "local", installable: local.blockers.length === 0,
          kind: local.kind, jar: local.jar, unverified: local.unverified === true,
          file: { sha256: local.sha256, size: local.size },
          blockers: local.blockers, warnings: local.warnings,
          dependencies: local.dependencies, autoInstall: false,
        },
        restartRequired: false,
      }), true;
    } catch (e) {
      if (e instanceof HttpError) {
        const blockers = e.detail?.blockers ?? [{ code: e.code, message: e.message }];
        return send(res, 200, {
          plan: {
            source: "local", installable: false, blockers,
            warnings: e.detail?.warnings ?? [],
            dependencies: e.detail?.dependencies ?? { required: [], missing: [], optional: [], incompatible: [], autoInstall: false },
            autoInstall: false,
          },
          restartRequired: false,
        }), true;
      }
      throw e;
    }
  }
  if (res.destroyed) return true;
  const abort = new AbortController();
  const disconnect = () => abort.abort();
  res.once?.("close", disconnect);
  let prepared;
  try {
    prepared = await prepareModrinthInstall(body, instance, instanceRoot, {
      allowBlocked: true, dataDir: config.dataDir, opts: { ...services.marketplaceModrinthOptions, signal: abort.signal },
    });
  } catch (e) {
    if (abort.signal.aborted) return true;
    if (body.newProjectOnly) authorizeComponent();
    if (e instanceof HttpError || (body.newProjectOnly && e instanceof ApiError && e.status === 409)) {
      return send(res, 200, {
        plan: {
          source: "modrinth", installable: false,
          ...(body.newProjectOnly ? { newProjectOnly: true } : {}),
          blockers: e.detail?.blockers ?? [{ code: e.code, message: e.message, details: catalogDetails(e) }],
          warnings: e.detail?.warnings ?? [], dependencies: e.detail?.dependencies ?? null,
          autoInstall: false,
        },
        restartRequired: false,
      }), true;
    }
    throw e;
  } finally { res.off?.("close", disconnect); }
  if (res.destroyed) return true;
  if (body.newProjectOnly) authorizeComponent();
  const r = prepared.resolved;
  return send(res, 200, {
    plan: {
      source: "modrinth", installable: prepared.blockers.length === 0,
      ...(prepared.prerequisite ? { newProjectOnly: true } : {}),
      kind: prepared.kind,
      project: r.project, version: r.version, gameVersions: r.gameVersions, loaders: r.loaders,
      file: {
        fileName: r.artifact.fileName, size: r.artifact.size,
        sha1: r.artifact.hashes?.sha1 ?? null, sha512: r.artifact.hashes?.sha512 ?? null,
        url: r.artifact.url, license: r.project.license,
      },
      blockers: prepared.blockers, warnings: prepared.warnings,
      dependencies: prepared.dependencies, autoInstall: false,
    },
    restartRequired: false,
  }), true;
}

async function handleInstall(req, res, session, services, config, instance, instanceId, authorizeComponent) {
  requireScope(session, "operate");
  const key = req.headers?.["idempotency-key"];
  if (key === undefined) assertStopped(instance);
  const body = await readJson(req);
  if (key === undefined && Object.hasOwn(body ?? {}, "newProjectOnly")) {
    throw new HttpError(400, "MARKETPLACE_IDEMPOTENCY_KEY_INVALID", "前置安装需要唯一的提交标识，请重新查看安装计划。");
  }
  const instanceRoot = instance.isolation?.rootDir;
  const cacheRoot = join(config.dataDir, "cache", "artifacts");
  const downloadsRoot = join(config.dataDir, "cache", "downloads");
  function requireRoot() {
    if (!instanceRoot) throw new HttpError(500, "INSTANCE_ROOT_MISSING", "实例缺少 rootDir");
  }
  const runModrinth = (prepared, ctx, beginCommit, reauthorize) => installFromResolved({
    services, dependencies: prepared.resolved.version.dependencies, instanceId, instanceRoot, kind: prepared.kind,
    artifact: prepared.resolved.artifact,
    fileName: prepared.resolved.artifact.fileName,
    component: {
      source: "modrinth",
      project: prepared.resolved.project,
      version: prepared.resolved.version.versionNumber,
      license: prepared.resolved.project.license,
    },
    cacheRoot, downloadsRoot, signal: ctx.signal, progress: ctx.progress, operationId: ctx.operationId,
    dataDir: config.dataDir, extraWarnings: prepared.warnings, beginCommit,
    prerequisite: prepared.prerequisite, reauthorize,
  });
  if (key !== undefined) {
    const target = body?.newProjectOnly ? JSON.stringify(instanceForPreflight(instance)) : null;
    const accepted = requireMarketplaceAttempts(services).submit({
      key, session, kind: "components.install", instanceId, body,
      validate: () => {
        validateNewProject(body, "install");
        if (body?.source !== "modrinth" || body.confirm !== true || !["mod", "plugin"].includes(body.kind) ||
            typeof body.projectIdOrSlug !== "string" || !/^[a-z0-9]{8}$/i.test(body.projectIdOrSlug) ||
            typeof body.versionId !== "string" || !/^[a-z0-9]{8}$/i.test(body.versionId) ||
            typeof body.expectedSha512 !== "string" || !/^[a-f0-9]{128}$/i.test(body.expectedSha512)) {
          throw new HttpError(400, "MARKETPLACE_CONFIRMATION_REQUIRED", "请确认要安装的 Modrinth 项目、版本和 SHA-512");
        }
        assertStopped(instance);
        requireRoot();
      },
      run: async ctx => {
        const current = services.instanceService.getOrThrow(instanceId);
        assertStopped(current);
        const reauthorize = body.newProjectOnly ? () => {
          authorizeComponent();
          const live = services.instanceService.getOrThrow(instanceId);
          assertStopped(live);
          if (live.isolation?.rootDir !== instanceRoot || JSON.stringify(instanceForPreflight(live)) !== target) {
            throw new HttpError(409, "MARKETPLACE_PLAN_STALE", "实例或核心设置已变化，请重新查看安装计划。");
          }
        } : undefined;
        reauthorize?.();
        const prepared = await prepareModrinthInstall(body, current, instanceRoot, {
          dataDir: config.dataDir, opts: { ...services.marketplaceModrinthOptions, signal: ctx.signal },
        });
        reauthorize?.();
        return runModrinth(prepared, ctx, ctx.beginCommit, reauthorize);
      },
    });
    return send(res, 202, { ...accepted, kind: "components.install", restartRequired: false });
  }
  requireRoot();
  const source = body.source === "local" ? "local" : "modrinth";

  if (source === "local") {
    const local = await prepareLocalInstall(body, instance, instanceRoot, config);
    const op = runOperation({
      services,
      kind: "components.install",
      instanceId,
      run: async ({ signal, progress, operationId }) => {
        return withComponentLock(services, instanceId, {
          operationId, signal, expectedRoot: instanceRoot, dataDir: config.dataDir,
        }, async () => {
          const actual = await hashFile(local.file);
          if (actual !== local.sha256) {
            throw new HttpError(409, "COMPONENT_SOURCE_CHANGED", "本地源文件在发布前发生变化");
          }
          const record = await installComponent({
            instanceRoot,
            kind: local.kind,
            sourcePath: local.file,
            fileName: local.file.split("/").pop(),
            sha256: local.sha256,
            size: local.size,
            component: {
              source: "local",
              project: { id: `local:${local.sha256.slice(0, 16)}`, slug: null, license: { id: "unknown" } },
              version: local.jar.version ?? null,
              license: { id: "unknown" },
              descriptor: local.jar,
              unverified: local.unverified === true,
            },
          });
          return { component: record, warnings: local.warnings, restartRequired: false };
        });
      },
    });
    return send(res, 202, { operation: services.operations.view(op), kind: "components.install", restartRequired: false });
  }

  const prepared = await prepareModrinthInstall(body, instance, instanceRoot, { opts: services.marketplaceModrinthOptions });
  const op = runOperation({
    services,
    kind: "components.install",
    instanceId, remoteFile: true,
    run: ctx => runModrinth(prepared, ctx),
  });
  return send(res, 202, {
    operation: services.operations.view(op),
    kind: "components.install",
    preflight: { blockers: [], warnings: prepared.warnings },
    restartRequired: false,
  });
}

export async function withComponentLock(services, instanceId, {
  operationId = null, signal = null, expectedRoot = null, dataDir = null, resumeRemovalFor = null,
} = {}, fn) {
  const locks = services?.instanceLocks;
  if (!locks || typeof locks.withLock !== "function") {
    throw new HttpError(503, "LOCK_UNAVAILABLE", "实例操作锁服务不可用，拒绝组件写操作");
  }
  return locks.withLock(instanceId, {
    purpose: "config-write", waitMs: 0, operationId, signal,
  }, async (lockState) => {
    // Same-instance durable lock stays held across gate/journal/FS/index.
    if (typeof locks.assertOwned === "function" && lockState?.ownerToken) {
      locks.assertOwned(instanceId, lockState.ownerToken, { purpose: "config-write" });
    }
    const current = services.instanceService.getOrThrow(instanceId);
    if (current.state !== "stopped") {
      throw new HttpError(409, "INSTANCE_RUNNING", `组件写要求实例 stopped；当前 ${current.state}`);
    }
    if (expectedRoot) {
      const currentRoot = current.isolation?.rootDir ?? current.rootDir;
      if (!currentRoot || await realpath(currentRoot) !== await realpath(expectedRoot)) {
        throw new HttpError(409, "INSTANCE_ROOT_CHANGED", "实例根在操作期间发生变化");
      }
    }
    let removal = null;
    if (dataDir) {
      try {
        ({ removal = null } = await assertComponentJournalClear({ dataDir, instanceId, resumeRemovalFor }));
      } catch (e) {
        if (e.code === "COMPONENT_JOURNAL_INCOMPLETE") {
          throw new HttpError(409, "COMPONENT_JOURNAL_INCOMPLETE",
            "存在未完成的组件检查点，请先完成恢复", { pending: e.detail?.pending ?? [] });
        }
        if (e.code === "COMPONENT_JOURNAL_UNSAFE") {
          throw new HttpError(409, "COMPONENT_JOURNAL_UNSAFE", "组件 journal 不可安全读取，拒绝新写", { cause: e.detail });
        }
        throw e;
      }
    }
    return fn(removal);
  });
}

// Keep only the target identity while a confirmed operation is in the bounded
// source queue, paused or running. Do not retain the submitter's credentials.
const pendingUpdates = new Set();

async function handleUpgrade(req, res, session, services, config, instance, instanceId, componentId, authorizeUpdate) {
  requireScope(session, "operate");
  assertStopped(instance);
  const body = await readJson(req);
  validateNewProject(body, null);
  const instanceRoot = instance.isolation?.rootDir;
  const { checkedUpgrade, checkComponentUpdates } = await import("./updates.mjs");
  if (checkedUpgrade(body)) {
    requireScope(session, "read");
    if (pendingUpdates.has(instanceId + "/" + componentId)) {
      throw new HttpError(409, "COMPONENT_UPDATE_PENDING", "此组件已有升级任务，请先查看原任务的结果。");
    }
    if (res.destroyed) return;
    const abort = new AbortController();
    const disconnect = () => abort.abort();
    res.once("close", disconnect);
    try {
      const result = await checkComponentUpdates({ services, dataDir: config.dataDir, instanceId,
        componentIds: [componentId], signal: abort.signal, authorize: authorizeUpdate, expected: body });
      if (res.destroyed) return;
      assertStopped(services.instanceService.getOrThrow(instanceId));
      authorizeUpdate();
      return enqueueUpgrade(res, services, config, instanceRoot, instanceId, result.previous,
        result.resolved, result.resolved.warnings, result.guard);
    } finally { res.off("close", disconnect); }
  }
  const installed = await listComponents(instanceRoot);
  const existing = installed[componentId];
  if (!existing) throw new HttpError(404, "COMPONENT_NOT_FOUND", "组件不存在");
  if (existing.source === "local") {
    if (typeof body.path !== "string" || !body.path) {
      throw new HttpError(400, "LOCAL_UPGRADE_PATH_REQUIRED", "本地升级需要 path 指向新 JAR");
    }
    const local = await prepareLocalInstall({ ...body, kind: existing.kind }, instance, instanceRoot, config);
    if (local.kind !== existing.kind) {
      throw new HttpError(409, "COMPONENT_KIND_MISMATCH", "本地升级不得改变组件类型");
    }
    const op = runOperation({
      services,
      kind: "components.upgrade",
      instanceId,
      run: async ({ signal, progress, operationId }) => {
        progress({ phase: "upgrading", done: 0, total: 1, bytes: 0 });
        return withComponentLock(services, instanceId, {
          operationId, signal, expectedRoot: instanceRoot, dataDir: config.dataDir,
        }, async () => {
          const actual = await hashFile(local.file);
          if (actual !== local.sha256) {
            throw new HttpError(409, "COMPONENT_SOURCE_CHANGED", "本地升级源文件在发布前发生变化");
          }
          const oldPath = join(instanceRoot, existing.path);
          const oldSha = await hashFile(oldPath);
          const oldSize = (await stat(oldPath)).size;
          const indexBeforeSha256 = await hashFile(join(instanceRoot, ".mc-components", "index.json")).catch(() => null);
          const intentTxnId = randomUUID();
          await writeJournal({
            dataDir: config.dataDir,
            journal: {
              txnId: intentTxnId, instanceId, componentId,
              kind: existing.kind, operationId, phase: "intent",
              old: { sha256: oldSha, size: oldSize, indexGeneration: 0 },
              new: { sha256: local.sha256, size: local.size, indexGeneration: 0 },
              indexBeforeSha256,
            },
          });
          const record = await upgradeLocalComponent({
            instanceRoot,
            id: componentId,
            sourcePath: local.file,
            fileName: local.file.split("/").pop(),
            sha256: local.sha256,
            size: local.size,
            descriptor: local.jar,
          });
          const newPath = join(instanceRoot, record.path);
          const newSha = await hashFile(newPath);
          const indexAfterSha256 = await hashFile(join(instanceRoot, ".mc-components", "index.json"));
          const finalIndex = JSON.parse(await readFile(join(instanceRoot, ".mc-components", "index.json"), "utf8"));
          const finalEntry = finalIndex.components?.[componentId];
          if (!finalEntry || finalEntry.sha256 !== newSha || finalEntry.path !== record.path ||
              finalEntry.enabled !== record.enabled) {
            throw new HttpError(409, "COMPONENT_JOURNAL_COMMIT_MISMATCH",
              "发布后的 index 与 record 不一致，拒绝写 committed checkpoint");
          }
          if (newSha !== local.sha256) {
            throw new HttpError(409, "COMPONENT_JOURNAL_COMMIT_MISMATCH",
              "发布后的文件 hash 与预期不一致，拒绝写 committed checkpoint");
          }
          await writeJournal({
            dataDir: config.dataDir,
            journal: {
              txnId: randomUUID(), intentTxnId, instanceId, componentId,
              kind: existing.kind, operationId, phase: "committed",
              old: { sha256: oldSha, size: oldSize, indexGeneration: 0 },
              new: { sha256: newSha, size: (await stat(newPath)).size, indexGeneration: 0 },
              indexBeforeSha256, indexAfterSha256,
            },
          });
          return { component: record, warnings: local.warnings, restartRequired: false };
        });
      },
    });
    return send(res, 202, {
      operation: services.operations.view(op),
      kind: "components.upgrade",
      previous: existing,
      restartRequired: false,
    }), true;
  }
  if (existing.source !== "modrinth" || !existing.project?.id) {
    throw new HttpError(409, "COMPONENT_UPGRADE_UNSUPPORTED", "仅支持 Modrinth 或 local 组件的升级");
  }
  const prepared = await prepareModrinthInstall({
    projectIdOrSlug: existing.project.id,
    versionId: body.versionId ?? null,
    kind: existing.kind,
    loader: body.loader,
  }, instance, instanceRoot, { opts: services.marketplaceModrinthOptions });
  return enqueueUpgrade(res, services, config, instanceRoot, instanceId, existing, prepared.resolved, prepared.warnings);
}

function enqueueUpgrade(res, services, config, instanceRoot, instanceId, existing, resolved, warnings, updateGuard) {
  const op = runOperation({
    services,
    kind: "components.upgrade",
    instanceId, remoteFile: true,
    run: async ({ signal, progress, operationId, beginCommit }) => installFromResolved({
      services, dependencies: resolved.version.dependencies, instanceId, instanceRoot, kind: existing.kind,
      artifact: resolved.artifact,
      fileName: resolved.artifact.fileName,
      component: {
        source: "modrinth",
        project: resolved.project,
        version: resolved.version.versionNumber,
        license: resolved.project.license,
      },
      cacheRoot: join(config.dataDir, "cache", "artifacts"),
      downloadsRoot: join(config.dataDir, "cache", "downloads"),
      signal, progress, operationId, dataDir: config.dataDir,
      extraWarnings: warnings, beginCommit, updateGuard,
    }),
  });
  if (updateGuard) {
    const key = instanceId + "/" + updateGuard.componentId;
    pendingUpdates.add(key);
    const release = () => pendingUpdates.delete(key);
    op.done.then(release, release);
  }
  return send(res, 202, {
    operation: services.operations.view(op),
    kind: "components.upgrade",
    previous: existing,
    restartRequired: false,
  });
}

async function handleAction(req, res, session, services, config, instance, instanceId, componentId, action) {
  requireScope(session, "operate");
  assertStopped(instance);
  const instanceRoot = instance.isolation?.rootDir;
  if (action === "remove") {
    const body = await readJson(req);
    if (body?.confirm !== true || typeof body.confirmRevision !== "string" || !/^[0-9a-f]{64}$/.test(body.confirmRevision)) {
      throw new HttpError(400, "COMPONENT_REMOVAL_CONFIRMATION_REQUIRED", "请确认移除所选的组件记录");
    }
    const context = { dataDir: config.dataDir, instanceId };
    return withComponentLock(services, instanceId, { ...context, expectedRoot: instanceRoot, resumeRemovalFor: componentId }, async (removal) => {
      const archive = await removeComponent({
        instanceRoot, instanceId, id: componentId, confirmRevision: body.confirmRevision, removal,
        persist: (record) => writePendingRemoval({ ...context, record }),
        clear: () => clearPendingRemoval(context),
      });
      return send(res, 200, { componentId, removedAt: archive.removedAt, backupPreserved: true, restartRequired: false });
    });
  }
  return withComponentLock(services, instanceId, { expectedRoot: instanceRoot, dataDir: config.dataDir }, async () => {
    if (action === "enable" || action === "disable") {
      const record = await setComponentEnabled({
        instanceRoot, id: componentId, enabled: action === "enable",
      });
      return send(res, 200, { component: record, restartRequired: false });
    }
    if (action === "rollback") {
      const installed = await listComponents(instanceRoot);
      const current = installed[componentId];
      if (!current) throw new HttpError(404, "COMPONENT_NOT_FOUND", "组件不存在");
      const diagnosticId = randomUUID();
      const journalRecord = (record, phase) => ({
        ...record,
        instanceId,
        componentId,
        kind: current.kind,
        operationId: diagnosticId,
        phase,
      });
      const journal = {
        intent: (record) => writeJournal({ dataDir: config.dataDir, journal: journalRecord(record, "intent") }),
        committed: (record) => writeJournal({ dataDir: config.dataDir, journal: journalRecord(record, "committed") }),
      };
      const record = await rollbackComponent({ instanceRoot, id: componentId, journal });
      return send(res, 200, { component: record, restartRequired: false });
    }
    throw new HttpError(404, "COMPONENT_ACTION_NOT_FOUND", `未知动作: ${action}`);
  });
}

export async function handle({ req, res, url, session, parts, services, config, requestId, authorizeUpdate, authorizeComponent }) {
  try {
    if (parts[2] !== "instances" || parts[4] !== "components") return false;
    const instanceId = parts[3];
    const tail = parts.slice(5);
    const keyedInstall = req.method === "POST" && tail.length === 0 && req.headers?.["idempotency-key"] !== undefined;
    if (!keyedInstall && session?.instanceIds && !session.instanceIds.includes(instanceId)) {
      throw new HttpError(403, "INSTANCE_FORBIDDEN", "无权访问该实例");
    }
    const instance = services.instanceService.getOrThrow(instanceId);
    const instanceRoot = instance.isolation?.rootDir;

    if (req.method === "GET" && tail.length === 0) {
      requireScope(session, "read");
      const removal = await readPendingRemoval({ dataDir: config.dataDir, instanceId });
      return send(res, 200, {
        components: await listComponentsForDisplay(instanceRoot, removal),
        restartRequired: false,
      }), true;
    }
    if (req.method === "GET" && tail.length === 2 && tail[0] === "imports" && tail[1] === "inventory") {
      requireScope(session, "read");
      return send(res, 200, { imported: await importedModInventory(instanceRoot) }), true;
    }
    if (tail.length === 3 && tail[1] === "settings" && tail[2] === "translation") {
      await handleSettingsTranslation({ req, res, url, session, services, config, instanceId, rawComponentId: tail[0] });
      return true;
    }
    if (req.method === "POST" && tail.length === 1 && tail[0] === "plan") {
      await handlePlan(req, res, session, services, config, instance, authorizeComponent);
      return true;
    }
    if (req.method === "POST" && tail.length === 0) {
      await handleInstall(req, res, session, services, config, instance, instanceId, authorizeComponent);
      return true;
    }
    if (req.method === "GET" && tail.length === 1) {
      requireScope(session, "read");
      const all = await listComponents(instanceRoot);
      const record = all[tail[0]];
      if (!record) throw new HttpError(404, "COMPONENT_NOT_FOUND", "组件不存在");
      return send(res, 200, { component: record }), true;
    }
    if (tail.length === 2 && tail[1] === "settings") {
      let componentId;
      try { componentId = decodeURIComponent(tail[0]); }
      catch { throw new HttpError(400, "COMPONENT_ID_INVALID", "组件 ID 无效"); }
      const file = url.searchParams.get("file") ?? undefined;
      if (req.method === "GET") {
        requireScope(session, "read");
        const canOperate = session.scopes.includes("operate");
        return send(res, 200, await readPluginSettings({ services, instanceId, componentId, file, canOperate })), true;
      }
      if (req.method === "PATCH") {
        requireScope(session, "operate");
        const body = await readJson(req);
        const result = await withComponentLock(services, instanceId, { expectedRoot: instanceRoot, dataDir: config.dataDir }, () =>
          writePluginSettings({ services, instanceId, componentId, file, ifMatch: req.headers["if-match"], changes: body?.changes, actor: session.actor, requestId }));
        return send(res, 200, result), true;
      }
      throw new HttpError(405, "METHOD_NOT_ALLOWED", "该接口不支持此请求方法");
    }
    if (req.method === "POST" && tail.length === 2) {
      let componentId;
      try { componentId = decodeURIComponent(tail[0]); }
      catch { throw new HttpError(400, "COMPONENT_ID_INVALID", "组件 ID 无效"); }
      if (tail[1] === "upgrade") {
        await handleUpgrade(req, res, session, services, config, instance, instanceId, componentId, authorizeUpdate);
      } else {
        await handleAction(req, res, session, services, config, instance, instanceId, componentId, tail[1]);
      }
      return true;
    }
    return false;
  } catch (e) {
    if (e instanceof PluginSettingsError || ((parts[5] === "plan" || ["settings", "upgrade"].includes(parts[6])) && e instanceof ApiError)) {
      send(res, e.status, { error: { code: e.code, message: e.message, requestId } });
      return true;
    }
    if (e instanceof HttpError || e instanceof MarketplaceAttemptError) {
      send(res, e.status, { ok: false, meta: false, error: { code: e.code, message: e.message, detail: e.detail, details: catalogDetails(e) } });
      return true;
    }
    if (e instanceof ComponentError) {
      const status = e.code === "COMPONENT_NOT_FOUND" ? 404
        : ["COMPONENT_NO_BACKUP", "COMPONENT_FILENAME_INVALID", "COMPONENT_STATE_DRIFT",
           "COMPONENT_ROLLBACK_AMBIGUOUS"].includes(e.code) ? 409
        : 400;
      send(res, status, { ok: false, meta: false, error: { code: e.code, message: e.message } });
      return true;
    }
    if (e instanceof OperationQueueError) {
      send(res, e.code === "OPERATION_QUEUE_FULL" ? 429 : 503, {
        ok: false, meta: false, error: { code: e.code, message: e.message },
      });
      return true;
    }
    if (["INSTANCE_BUSY", "LOCK_TIMEOUT", "INSTANCE_RUNNING", "OPERATION_COMMITTING"].includes(e.code)) {
      send(res, 409, { ok: false, meta: false, error: { code: e.code, message: e.message } });
      return true;
    }
    if (["COMPONENT_JOURNAL_INCOMPLETE", "COMPONENT_JOURNAL_UNSAFE"].includes(e.code)) {
      send(res, 409, { ok: false, meta: false, error: { code: e.code, message: e.message, detail: e.detail } });
      return true;
    }
    if (["LOCK_UNAVAILABLE", "LOCK_NOT_OWNED", "LOCK_LOST"].includes(e.code)) {
      send(res, e.code === "LOCK_UNAVAILABLE" ? 503 : 409, {
        ok: false, meta: false, error: { code: e.code, message: e.message },
      });
      return true;
    }
    send(res, e.code === "INSTANCE_NOT_FOUND" ? 404 : 500, {
      ok: false, meta: false, error: { code: e.code || "COMPONENT_ERROR", message: e.message, details: catalogDetails(e) },
    });
    return true;
  }
}
