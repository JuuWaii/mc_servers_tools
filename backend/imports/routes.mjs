// Module routes: /api/v1/imports/*
// Inspect is read-only. Commit is intentionally NOT exposed here until the
// runtime instance lifecycle contract (create -> import into rootDir) is agreed:
// InstanceService creates an empty instance root before import, while the
// importer commits by renaming a staged directory. Exposing a half-contract
// would let callers create instance directories that have no DB record.

import { lstat, realpath, rm } from "node:fs/promises";
import { join, relative, resolve, sep } from "node:path";

import { STAGE_ID, privateDesktopImportRoot } from "./desktop-stages.mjs";
export { reapDesktopImportStages } from "./desktop-stages.mjs";
import { selectedPackFiles, packTitle } from "./pack-selection.mjs";
import { inspectMrpack } from "./mrpack.mjs";
import { inspectDirectory } from "./directory.mjs";
import { inspectServerZip } from "./serverzip.mjs";
import { putPlan, releasePlan, takePlan, PlanError } from "./plans.mjs";
import { buildImportSetupEnvelope } from "./setup-envelope.mjs";
import { InboxError, isValidInboxName, listInboxNames } from "./inbox.mjs";
import { commitImport, CommitError } from "./commit.mjs";
import { runOperation, OperationQueueError } from "../sources/operations.mjs";

const MAX_BODY = 16 * 1024;

class HttpError extends Error {
  constructor(status, code, message) {
    super(message);
    this.status = status;
    this.code = code;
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

function inside(root, target) {
  const rel = relative(resolve(root), resolve(target));
  return rel === "" || (!rel.startsWith(".." + sep) && rel !== ".." && !rel.startsWith(sep));
}

/**
 * Import inbox is <data>/imports. Only files there (or in the staging dir) may
 * be inspected, so a scoped session cannot read arbitrary host files.
 */
async function resolveInboxFile(config, raw) {
  if (typeof raw !== "string" || raw.length === 0) {
    throw new HttpError(400, "PATH_REQUIRED", "需要 path");
  }
  const dataDir = config.dataDir;
  const canonicalData = await realpath(dataDir);
  for (const tail of ["imports", join("instances", ".staging")]) {
    const root = join(canonicalData, tail);
    const configured = join(dataDir, tail);
    const childOf = parent => resolve(raw) !== resolve(parent) && inside(parent, raw);
    if (!childOf(root) && !childOf(configured)) continue;
    const rootInfo = await lstat(root).catch(() => null);
    if (!rootInfo?.isDirectory() || rootInfo.isSymbolicLink() || await realpath(root) !== root) continue;
    const file = await realpath(raw).catch(() => null);
    if (file === null) throw new HttpError(404, "FILE_NOT_FOUND", "导入文件不存在");
    if (file !== root && inside(root, file)) return file;
  }
  throw new HttpError(403, "PATH_FORBIDDEN", "只能检查导入收件箱内的文件");
}


/**
 * Inspect-only capability contract for creating a new instance via import.
 * Do not probe mutation to discover this; frontend should read this field.
 */
function commitNewInstanceCapability(session) {
  const scopes = Array.isArray(session?.scopes) ? session.scopes : [];
  const hasBothScopes = scopes.includes("admin") && scopes.includes("operate");
  const scopedInstanceList = Array.isArray(session?.instanceIds);
  const enabled = hasBothScopes && !scopedInstanceList;
  return {
    contract: "mc001.import-commit-new-instance/v1",
    version: 1,
    enabled,
    requiredScopes: ["admin", "operate"],
    target: "new-instance-only",
    instanceIdAccepted: false,
    scopedSessionAllowed: false,
    reason: enabled ? null : (!hasBothScopes ? "SCOPES_REQUIRED" : "SCOPED_SESSION_NOT_ALLOWED"),
  };
}

/** A private IPC caller may submit only a stage created by the native picker. */
export async function inspectDesktopImportDirectory({ dataDir, session, stageId, signal }) {
  if (!commitNewInstanceCapability(session).enabled || typeof session?.sessionId !== "string") {
    return { ok: false, reason: "FORBIDDEN" };
  }
  if (typeof stageId !== "string" || !STAGE_ID.test(stageId)) return { ok: false, reason: "DIRECTORY_STAGE_INVALID" };
  let stage;
  try {
    stage = join(await privateDesktopImportRoot(dataDir), stageId);
    const info = await lstat(stage);
    if (!info.isDirectory() || info.isSymbolicLink() || info.uid !== process.getuid?.()
        || (info.mode & 0o777) !== 0o700 || await realpath(stage) !== stage) {
      return { ok: false, reason: "DIRECTORY_STAGE_INVALID" };
    }
    const inspected = await inspectDirectory(stage, { signal });
    inspected.source.kind = "desktop-directory";
    const plan = putPlan(inspected, {
      owner: session.sessionId,
      dispose: () => rm(stage, { recursive: true, force: true }),
    });
    // Pass counts and bounded diagnostic codes only. The absolute source and
    // per-file contents remain private even for very large selections.
    return {
      ok: true,
      inspection: {
        planId: plan.planId,
        expiresAt: new Date(plan.expiresAtMs).toISOString(),
        plan: {
          format: plan.format, status: plan.status, game: plan.game,
          fileCount: plan.files.length, blockerCount: plan.blockers.length, warningCount: plan.warnings.length,
          blockerCodes: [...new Set(plan.blockers.map(item => item.code))].slice(0, 12),
        },
        setup: buildImportSetupEnvelope({ plan, phase: "pre-commit" }),
        meta: { readOnly: true, requiresConfirmation: true, commitNewInstance: commitNewInstanceCapability(session) },
      },
    };
  } catch {
    return { ok: false, reason: "IMPORT_INSPECT_FAILED" };
  }
}

async function handleInspect(req, res, session, config) {
  requireScope(session, "operate");
  const body = await readJson(req);
  let file;
  if (Object.hasOwn(body, 'inboxName')) {
    const name = body.inboxName;
    if (!isValidInboxName(name) || body.path !== undefined || body.archivePath !== undefined) {
      throw new HttpError(400, 'IMPORT_INBOX_NAME_INVALID', '只接受导入收件箱中单个文件或目录的名称');
    }
    const inbox = join(await realpath(config.dataDir), 'imports');
    const requested = join(inbox, name);
    try {
      const item = await lstat(requested);
      if (item.isSymbolicLink() || !(item.isDirectory() || (item.isFile() && item.nlink === 1)) || await realpath(inbox) !== inbox || await realpath(requested) !== requested) {
        throw new HttpError(403, 'PATH_FORBIDDEN', '只允许正式导入收件箱中的原始文件或目录');
      }
    } catch (error) {
      if (error instanceof HttpError) throw error;
      if (error?.code === 'ENOENT') throw new HttpError(404, 'FILE_NOT_FOUND', '导入收件箱未找到此名称');
      throw new HttpError(403, 'PATH_FORBIDDEN', '无法核实正式导入收件箱');
    }
    file = await resolveInboxFile(config, requested);
  } else {
    file = await resolveInboxFile(config, body.path ?? body.archivePath);
  }
  const st = await import("node:fs/promises").then((m) => m.stat(file));
  let inspected;
  if (st.isDirectory()) {
    inspected = await inspectDirectory(file);
  } else {
    inspected = await inspectMrpack(file);
    const onlyMissingIndex = inspected.blockers?.length > 0 &&
      inspected.blockers.every((b) => b.code === "MRPACK_INDEX_MISSING");
    if (onlyMissingIndex) inspected = await inspectServerZip(file);
  }
  const plan = putPlan(inspected);
  const commitNewInstance = commitNewInstanceCapability(session);
  // Plan is metadata only; no download, no write, no EULA acceptance.
  send(res, 200, {
    plan,
    planId: plan.planId,
    expiresAt: new Date(plan.expiresAtMs).toISOString(),
    setup: buildImportSetupEnvelope({ plan, phase: "pre-commit" }),
    meta: {
      readOnly: true,
      requiresConfirmation: true,
      commitNewInstance,
      ...(plan.format === "modrinth-mrpack" && commitNewInstance.enabled
        ? { autoPort: true } : {}),
      note: "commit 需要 planId + confirm=true；EULA 状态已隔离，不会复制 eula.txt",
    },
  });
}

async function handleCommit(req, res, session, config, services) {
  requireScope(session, "operate");
  const body = await readJson(req);
  if (body.confirm !== true) {
    throw new HttpError(400, "IMPORT_CONFIRMATION_REQUIRED", "需要 confirm=true");
  }
  if (typeof body.planId !== "string" || !body.planId) {
    throw new HttpError(400, "PLAN_ID_REQUIRED", "需要 planId（先 inspect）");
  }
  let plan;
  try {
    plan = takePlan(body.planId, session?.sessionId);
  } catch (e) {
    if (e instanceof PlanError) throw new HttpError(409, e.code, e.message);
    throw e;
  }
  const port = body.port === undefined || body.port === null ? null : Number(body.port);
  const includeOptional = new Set(Array.isArray(body.includeOptional) ? body.includeOptional : []);
  const instanceId = typeof body.instanceId === "string" ? body.instanceId : undefined;
  // Only an explicit new-pack request can initialise network properties.
  // Legacy imports and existing directory configurations retain their meaning.
  const autoPort = body.autoPort === true;
  if ((body.autoPort !== undefined && typeof body.autoPort !== "boolean") ||
      (autoPort && (plan.format !== "modrinth-mrpack" || body.instanceId !== undefined || port !== null))) {
    releasePlan(plan);
    throw new HttpError(400, "IMPORT_AUTO_PORT_INVALID", "自动分配端口仅用于未指定端口的新整合包实例");
  }
  if (autoPort && !commitNewInstanceCapability(session).enabled) {
    releasePlan(plan);
    throw new HttpError(403, "INSTANCE_FORBIDDEN", "自动分配端口需要有新建实例权限的管理员");
  }
  if (plan.source?.kind === "desktop-directory" && instanceId) {
    releasePlan(plan);
    throw new HttpError(400, "IMPORT_NEW_INSTANCE_REQUIRED", "桌面目录导入只创建新实例");
  }
  if (session?.instanceIds && (!instanceId || !session.instanceIds.includes(instanceId))) {
    releasePlan(plan);
    throw new HttpError(403, "INSTANCE_FORBIDDEN", "scoped session cannot create a new instance");
  }
  if (!services?.operations) {
    releasePlan(plan);
    throw new HttpError(409, "OPERATIONS_UNAVAILABLE", "runtime operation service unavailable");
  }
  let op;
  try {
    const selected = plan.status === "ready-for-confirmation" && !plan.blockers?.length
      ? selectedPackFiles(plan, includeOptional) : [];
    op = runOperation({
      services,
      kind: "import.commit",
      queuedPack: selected.length ? { files: selected, label: packTitle(plan) } : null,
      instanceId: instanceId ?? null,
      run: async ({ signal, progress, beginCommit }) => {
        const result = await commitImport({
          plan,
          services,
          instanceId,
          confirmed: true,
          session,
          name: typeof body.name === "string" ? body.name : undefined,
          managedLaunch: autoPort,
          port,
          includeOptional,
          mcVersion: typeof body.mcVersion === "string" ? body.mcVersion : undefined,
          core: typeof body.core === "string" ? body.core : undefined,
          loader: typeof body.loader === "string" ? body.loader : undefined,
          loaderVersion: typeof body.loaderVersion === "string" ? body.loaderVersion : undefined,
          downloadImpl: services?.imports?.downloadImpl,
          beginCommit,
          signal,
          onProgress: (p) => progress({
            phase: p.phase ?? "working",
            // Never expose file paths (absolute or relative) in HTTP/SSE progress.
            done: p.done ?? 0,
            total: p.total ?? 0,
            bytes: p.bytes ?? 0,
            fileTotalBytes: p.fileTotalBytes,
            attempt: p.attempt,
            ...(Array.isArray(p.warnings) && p.warnings.length ? { warningCount: Math.min(p.warnings.length, 1000) } : {}),
          }),
        });
        return result;
      },
    });
  } catch (e) {
    releasePlan(plan);
    if (e instanceof OperationQueueError) {
      throw new HttpError(e.code === "OPERATION_QUEUE_FULL" ? 429 : 503, e.code, e.message);
    }
    throw e;
  }
  if (op.done) void op.done.then(() => releasePlan(plan), () => releasePlan(plan));
  send(res, 202, {
    ok: true,
    meta: true,
    planId: plan.planId,
    operation: services.operations.view(op),
    setup: buildImportSetupEnvelope({
      plan,
      core: typeof body.core === "string" ? body.core : undefined,
      mcVersion: typeof body.mcVersion === "string" ? body.mcVersion : undefined,
      loader: typeof body.loader === "string" ? body.loader : undefined,
      loaderVersion: typeof body.loaderVersion === "string" ? body.loaderVersion : undefined,
      phase: "accepted-not-completed",
      instanceId: typeof body.instanceId === "string" ? body.instanceId : undefined,
    }),
    note: "async import started; poll /api/v1/operations/{id}; import creates selection/manifest only, not a receipt or readiness",
  });
}

export async function handle({ req, res, url, session, parts, config, services }) {
  try {
    if (parts[2] !== "imports") return false;
    const tail = parts.slice(3);
    if (req.method === "GET" && tail.length === 1 && tail[0] === "inbox") {
      requireScope(session, "operate");
      const listing = await listInboxNames(config.dataDir);
      send(res, 200, { ...listing, readOnly: true, root: "imports" });
      return true;
    }
    if (req.method === "POST" && tail.length === 1 && tail[0] === "inspect") {
      await handleInspect(req, res, session, config);
      return true;
    }
    if (req.method === "POST" &&
        (tail.length === 0 || (tail.length === 1 && (tail[0] === "commit" || tail[0] === "execute")))) {
      await handleCommit(req, res, session, config, services);
      return true;
    }
    return false;
  } catch (e) {
    if (e instanceof HttpError) {
      send(res, e.status, { ok: false, meta: false, error: { code: e.code, message: e.message } });
      return true;
    }
    if (e instanceof InboxError) {
      send(res, e.code === "INBOX_UNSAFE" ? 409 : 503, { ok: false, meta: false, error: { code: e.code, message: e.message } });
      return true;
    }
    if (e instanceof CommitError) {
      const status = e.code === "IMPORT_LIFECYCLE_UNSUPPORTED" ? 409
        : e.code === "INSTANCE_FORBIDDEN" ? 403
        : e.code === "IMPORT_PLAN_NOT_FOUND" || e.code === "IMPORT_PLAN_EXPIRED" ? 409
        : 400;
      send(res, status, {
        ok: false,
        meta: false,
        error: { code: e.code, message: e.message, detail: e.detail },
      });
      return true;
    }
    send(res, e.code === "MRPACK_INDEX_MISSING" ? 422 : 500, {
      ok: false,
      meta: false,
      error: { code: e.code || "IMPORT_INSPECT_FAILED", message: e.message },
    });
    return true;
  }
}
