/**
 * Commit orchestration for .mrpack import.
 *
 * Preferred runtime contract (implemented 2026-11-17):
 *   beginImport()  -> state=installing, instance_lock held, NO rootDir
 *   importMrpack() -> staging -> verify -> atomic rename to rootDir
 *   finalizeImport(state='stopped', journalPath) -> release lock, audit/SSE
 *   failImport()   -> state=unknown (start refused), release lock, keep journal
 *
 * Fallback for older runtimes: create({deferRoot:true}) + setState installing.
 * Never leaves a startable empty shell; never creates an instance row itself.
 */

import { lstat, mkdir, realpath, rm, stat, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";

import { hashFile } from "../sources/cache.mjs";
import { selectedPackFiles } from "./pack-selection.mjs";
import { importMrpack } from "./import.mjs";
import { importDirectory } from "./directory.mjs";
import { importServerZip } from "./serverzip.mjs";
import { updateJsonFileAtomic } from "./durable.mjs";

const SKELETON = ["server", "world", "plugins", "mods", "config", "logs", "cache", "backups", "tmp"];

export class CommitError extends Error {
  constructor(code, message, detail = undefined) {
    super(message);
    this.name = "CommitError";
    this.code = code;
    this.detail = detail;
  }
}

function coreForLoader(loader) {
  switch (loader?.kind) {
    case "fabric-loader": return "fabric";
    case "forge": return "forge";
    case "neoforge": return "neoforge";
    case "quilt-loader": return "quilt";
    default: return "vanilla";
  }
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

function journalPathFor(plan, journalDir, rootDir) {
  const dir = journalDir
    || (rootDir
      ? join(dirname(dirname(rootDir)), "imports", "journal")
      : null);
  if (!dir) return null;
  return join(dir, `${plan.planId}.json`);
}

async function writeJournal(plan, journalDir, payload, rootDir) {
  const path = journalPathFor(plan, journalDir, rootDir);
  if (!path) return null;
  await mkdir(dirname(path), { recursive: true }).catch(() => {});
  await writeFile(path, JSON.stringify(payload, null, 2) + "\n", { mode: 0o600 }).catch(() => {});
  return path;
}

async function verifyArchive(plan) {
  if (plan.format === "server-directory") {
    const st = await stat(plan.archive.path);
    if (!st.isDirectory()) throw new CommitError("ARCHIVE_CHANGED", "source directory missing");
    return;
  }
  const st = await stat(plan.archive.path);
  if (st.size !== plan.archive.size) {
    throw new CommitError("ARCHIVE_CHANGED", "archive size changed since inspect; re-inspect required");
  }
  if (await hashFile(plan.archive.path) !== plan.archive.sha256) {
    throw new CommitError("ARCHIVE_CHANGED", "archive hash changed since inspect; re-inspect required");
  }
}

async function attachDurabilityWarning(result, journalPath, onProgress, journalUpdateImpl) {
  const raw = result.durabilityWarning || result.meta?.durabilityWarning;
  if (!raw) return;
  const warning = {
    code: raw.code || "DURABILITY_WARNING",
    message: "导入已完成，但目录持久化降级；本操作不回滚已 rename 的实例",
  };
  const warnings = [...(result.warnings || [])];
  try {
    await journalUpdateImpl(journalPath, (journal) => ({ ...journal, durabilityWarning: warning }));
  } catch {
    // Journal write is best-effort after a successful rename; never fail the import.
    warnings.push({
      code: "JOURNAL_WRITE_FAILED",
      message: "导入成功但 durability warning 未能落盘；API 仍保留该警告",
    });
  }
  warnings.push(warning);
  result.warnings = warnings;
  onProgress?.({ phase: "durability-warning", warnings });
}

async function importAndFinalize({
  plan, instance, rootDir, instanceService, confirmed, includeOptional, reserveTarget,
  downloadImpl, onProgress, postRenameFsyncImpl, journalUpdateImpl, actor, requestId, finalize, signal, managedLaunch = false,
}) {
  if (!reserveTarget && await exists(rootDir)) {
    throw new CommitError("INSTANCE_ROOT_EXISTS", `instance root must not exist before import: ${rootDir}`);
  }
  let result;
  if (plan.format === "server-zip") {
    // A fresh data directory has no instances/ until the first import. Create
    // only the known child of the canonical data directory, never an instance.
    const instancesRoot = dirname(rootDir);
    const parentReal = await realpath(dirname(instancesRoot));
    const expectedRoot = join(parentReal, 'instances');
    if (join(instancesRoot, instance.id) !== rootDir || join(dirname(instancesRoot), 'instances') !== instancesRoot) {
      throw new CommitError('INSTANCE_ROOT_INVALID', 'import root is not an instance path');
    }
    await mkdir(instancesRoot, {mode:0o700}).catch(e => {if (e.code !== 'EEXIST') throw e;});
    const rootStat = await lstat(instancesRoot);
    if (!rootStat.isDirectory() || rootStat.isSymbolicLink() || await realpath(instancesRoot) !== expectedRoot) {
      throw new CommitError('INSTANCE_ROOT_INVALID', 'instances root is not the managed directory');
    }
    result = await importServerZip({
      plan,
      instancesRoot: dirname(rootDir),
      instanceId: instance.id,
      confirmed,
      signal,
      onProgress,
      ...(postRenameFsyncImpl ? { fsyncDirImpl: postRenameFsyncImpl } : {}),
    });
  } else if (plan.format === "server-directory") {
    result = await importDirectory({
      plan,
      instancesRoot: dirname(rootDir),
      instanceId: instance.id,
      confirmed,
      signal,
      onProgress,
    });
    await writeFile(join(result.instanceDir, ".mc-import.json"), JSON.stringify({
      schemaVersion: 1,
      importedAt: new Date().toISOString(),
      source: {
        kind: plan.source?.kind === "desktop-directory" ? "desktop-directory" : "directory",
        ...(plan.source?.kind !== "desktop-directory" ? { path: plan.archive.path } : {}),
        treeHash: plan.archive.treeHash,
      },
      eula: result.eula,
      excluded: result.excluded || [],
      warnings: plan.warnings || [],
      trust: plan.trust || "manual-unverified",
    }, null, 2) + "\n", { mode: 0o644 });
  } else {
    result = await importMrpack({
      plan,
      instancesRoot: reserveTarget ? join(instanceService.dataDir, "instances") : dirname(rootDir),
      instanceId: instance?.id,
      confirmed,
      includeOptional,
      ...(reserveTarget ? { reserveTarget } : managedLaunch ? { managedPort: instance.port } : {}),
      downloadImpl,
      onProgress,
      signal,
      ...(postRenameFsyncImpl ? { fsyncDirImpl: postRenameFsyncImpl } : {}),
    });
  }
  if (reserveTarget) rootDir = result.instanceDir;
  const journalPath = join(result.instanceDir, ".mc-import.json");
  for (const dir of SKELETON) {
    await mkdir(join(rootDir, dir), { recursive: true, mode: 0o700 });
  }
  await attachDurabilityWarning(result, journalPath, onProgress, journalUpdateImpl);
  await finalize(journalPath);
  return { result, journalPath };
}

/**
 * @param {object} opts
 * @param {object} opts.plan         plan with planId (from imports/plans.mjs)
 * @param {object} opts.services     { instanceService, instances, audit, bus }
 * @param {string} [opts.instanceId] optional UUID requested by the caller
 * @param {boolean} opts.confirmed
 * @param {string} [opts.name]
 * @param {number|null} [opts.port]
 */
export async function commitImport({
  plan,
  services,
  instanceId,
  confirmed = false,
  session = undefined,
  actor = session?.actor ?? "local-shell",
  requestId = null,
  name = undefined,
  port = null,
  includeOptional = new Set(),
  journalDir = undefined,
  downloadImpl = undefined,
  onProgress = undefined,
  beginCommit = undefined,
  signal = undefined,
  mcVersion = undefined,
  core = undefined,
  loader = undefined,
  loaderVersion = undefined,
  managedLaunch = false,
  postRenameFsyncImpl = undefined,
  journalUpdateImpl = updateJsonFileAtomic,
} = {}) {
  if (confirmed !== true) {
    throw new CommitError("IMPORT_CONFIRMATION_REQUIRED", "import commit requires confirm=true");
  }
  const isDirectory = plan?.format === "server-directory";
  if (!plan?.planId || !plan?.archive?.path || (!isDirectory && !plan?.archive?.sha256)) {
    throw new CommitError("IMPORT_PLAN_INVALID", "plan is missing planId/archive metadata");
  }
  if (instanceId && typeof instanceId !== "string") {
    throw new CommitError("INSTANCE_ID_INVALID", "instanceId must be a string");
  }
  if (session?.instanceIds && (!instanceId || !session.instanceIds.includes(instanceId))) {
    throw new CommitError("INSTANCE_FORBIDDEN", "scoped session cannot create a new instance");
  }
  if (plan.blockers?.length) {
    throw new CommitError("IMPORT_BLOCKED", "plan has blockers", { blockers: plan.blockers });
  }
  const { instanceService, instances } = services || {};
  if (!instanceService) {
    throw new CommitError("IMPORT_LIFECYCLE_UNSUPPORTED", "runtime instance service unavailable", {
      meta: false,
    });
  }
  if (managedLaunch && (plan.format !== "modrinth-mrpack" || typeof instanceService.beginImportWithPort !== "function")) {
    throw new CommitError("IMPORT_LIFECYCLE_UNSUPPORTED", "managed marketplace import requires runtime port allocation");
  }
  // New online packs can download into isolated staging before reserving
  // any instance, port or process lock. Older lifecycle adapters and other
  // formats keep the original commit point before the first mutation.
  const deferred = typeof beginCommit === "function" && !instanceId &&
    typeof instanceService.beginImport === "function" && typeof instanceService.dataDir === "string" &&
    instanceService.dataDir.length > 0 && selectedPackFiles(plan, includeOptional).length > 0;
  if (!deferred && typeof beginCommit === "function") beginCommit();
  await verifyArchive(plan);

  const game = plan.game || {};
  const planLoader = plan.loader || {};
  const createBody = {
    name: name || plan.name || `import-${Date.now()}`,
    mcVersion: mcVersion || game.minecraft,
    core: core || coreForLoader(planLoader),
    loader: loader !== undefined
      ? (loader || null)
      : (planLoader.kind === "vanilla" ? null : planLoader.kind),
    loaderVersion: loaderVersion !== undefined
      ? (loaderVersion || null)
      : (planLoader.version ?? null),
    port,
    planId: plan.planId,
  };

  if (!createBody.mcVersion) {
    throw new CommitError("MC_VERSION_REQUIRED", "plan has no Minecraft version; supply mcVersion for directory import");
  }
  // Preferred hooks.
  if (typeof instanceService.beginImport === "function") {
    const ctx = { actor, requestId };
    const input = { ...createBody, instanceId, planMeta: { archiveSha256: plan.archive.sha256, archiveSize: plan.archive.size } };
    let instance, rootDir;
    const reserve = async () => {
      if (deferred) {
        // The inbox may have changed while the transfer was paused.
        await verifyArchive(plan);
        signal?.throwIfAborted();
        beginCommit();
      }
      const begin = managedLaunch
        ? await instanceService.beginImportWithPort(input, ctx)
        : await instanceService.beginImport(input, ctx);
      if (!begin?.instance?.id || !begin.rootDir) {
        throw new CommitError("IMPORT_LIFECYCLE_INVALID", "beginImport must return {instance, rootDir}");
      }
      if (instanceId && begin.instance.id !== instanceId) {
        throw new CommitError("INSTANCE_ID_MISMATCH",
          `runtime created ${begin.instance.id}, not requested ${instanceId}`);
      }
      instance = begin.instance;
      rootDir = begin.rootDir;
      return { instanceId: instance.id, rootDir, managedPort: managedLaunch ? instance.port : undefined };
    };
    if (!deferred) await reserve();
    try {
      const { result, journalPath } = await importAndFinalize({
        plan, instance, rootDir, instanceService, confirmed: true, includeOptional, managedLaunch,
        reserveTarget: deferred ? reserve : undefined,
        downloadImpl, onProgress, postRenameFsyncImpl, journalUpdateImpl, actor, requestId, signal,
        finalize: (jp) => instanceService.finalizeImport(instance.id, { state: "stopped", journalPath: jp }, ctx),
      });
      return {
        ok: true, meta: true, instanceId: instance.id, rootDir, journalPath,
        eula: result.eula, warnings: result.warnings || [],
      };
    } catch (e) {
      // With no reservation the importer owns only its private staging tree.
      if (!instance) throw e;
      const journalPath = e.journalPath || (rootDir ? join(rootDir, ".mc-import.json") : null);
      if (!deferred && signal?.aborted && rootDir) {
        await rm(rootDir, { recursive: true, force: true }).catch(() => {});
      }
      try {
        await instanceService.failImport(instance.id, {
          error: { code: e.code || "IMPORT_FAILED", message: e.message },
          journalPath,
        }, ctx);
      } catch {}
      const path = await writeJournal(plan, journalDir, {
        planId: plan.planId,
        instanceId: instance.id,
        rootDir,
        error: { code: e.code || "IMPORT_FAILED", message: e.message },
        at: new Date().toISOString(),
      }, rootDir);
      e.detail = { ...(e.detail || {}), meta: false, journalPath: path };
      throw e;
    }
  }

  // Fallback: create({deferRoot:true}) then mark installing ourselves.
  if (typeof instanceService.create !== "function" || !instances) {
    throw new CommitError("IMPORT_LIFECYCLE_UNSUPPORTED",
      "runtime lacks beginImport and create(deferRoot); import commit is not wired", { meta: false });
  }
  let instance = null;
  let rootDir = null;
  try {
    instance = await instanceService.create(createBody, { deferRoot: true, requestId, actor });
    if (instanceId && instance.id !== instanceId) {
      throw new CommitError("INSTANCE_ID_MISMATCH",
        `runtime created ${instance.id}, not requested ${instanceId}`);
    }
    rootDir = instance.rootDir;
    if (!rootDir) throw new CommitError("IMPORT_LIFECYCLE_INVALID", "create(deferRoot) returned no rootDir");
    instances.setState(instance.id, "installing", "import-in-progress", Date.now());
    const { result, journalPath } = await importAndFinalize({
      plan, instance, rootDir, instanceService, confirmed: true, includeOptional,
      downloadImpl, onProgress, postRenameFsyncImpl, journalUpdateImpl, actor, requestId, signal,
      finalize: async () => {
        instances.setState(instance.id, "stopped", null, Date.now());
      },
    });
    return {
      ok: true, meta: true, instanceId: instance.id, rootDir, journalPath,
      eula: result.eula, warnings: result.warnings || [],
    };
  } catch (e) {
    if (rootDir && await exists(rootDir)) {
      await rm(rootDir, { recursive: true, force: true }).catch(() => {});
    }
    if (instance?.id) {
      try { instances.db.prepare("DELETE FROM instance WHERE id = ?").run(instance.id); } catch {
        try { instances.setState(instance.id, "installing", `import failed: ${e.code || e.message}`, Date.now()); } catch {}
      }
    }
    const path = await writeJournal(plan, journalDir, {
      planId: plan.planId, instanceId: instance?.id ?? null, rootDir,
      error: { code: e.code || "IMPORT_FAILED", message: e.message },
      at: new Date().toISOString(),
    }, rootDir);
    e.detail = { ...(e.detail || {}), meta: false, journalPath: path };
    throw e;
  }
}
