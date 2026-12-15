/**
 * Final core-write segment. Download/verification stays outside the lock; only
 * jar + metadata publication is serialized against start/config/storage.
 *
 * Sequence (strict):
 *   acquire core-write lock -> revalidate -> stage temp jar+meta (fsync)
 *   -> OperationService.beginCommit() -> backup old jar -> rename jar/meta
 *   -> core receipt commit -> late durability warning (no rollback).
 * Cancellation before beginCommit must leave no backup/jar/meta change.
 */

import { randomUUID } from "node:crypto";
import { copyFile, lstat, mkdir, readFile, realpath, rename, rm, stat, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, sep } from "node:path";

import { fsyncDir, fsyncFile } from "../imports/durable.mjs";
import { hashFile } from "./cache.mjs";

function inside(root, path) {
  const rel = relative(root, path);
  return !!rel && !rel.startsWith("..") && !isAbsolute(rel);
}

async function lstatOrNull(path) {
  try { return await lstat(path); } catch (e) {
    if (e.code === "ENOENT") return null;
    throw e;
  }
}

async function assertSafeDir(root, dir, code = "INSTANCE_PATH_SYMLINK") {
  const rel = relative(root, dir);
  if (!rel || rel.startsWith("..") || isAbsolute(rel)) {
    throw Object.assign(new Error("directory outside instance root"), { code: "INSTANCE_PATH_ESCAPE" });
  }
  let cur = root;
  for (const part of rel.split(sep)) {
    cur = join(cur, part);
    const st = await lstatOrNull(cur);
    if (st?.isSymbolicLink()) throw Object.assign(new Error(`symlink path: ${cur}`), { code });
    if (st && !st.isDirectory()) throw Object.assign(new Error(`not a directory: ${cur}`), { code: "INSTANCE_PATH_INVALID" });
    if (!st) break;
  }
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const real = await realpath(dir);
  if (!inside(root, real)) {
    throw Object.assign(new Error("directory escapes instance root"), { code: "INSTANCE_PATH_ESCAPE" });
  }
  return real;
}

function coreMeta({ source, resolved, artifact, downloaded, officialMirror }) {
  return {
    schemaVersion: 1,
    source,
    gameVersion: resolved.gameVersion,
    loader: resolved.loader ?? null,
    javaMajor: resolved.javaMajor ?? null,
    artifact: {
      url: officialMirror ? artifact.url : downloaded.finalUrl,
      fileName: artifact.fileName ?? "server.jar",
      sha256: downloaded.sha256,
      size: downloaded.size,
      upstreamHashes: artifact.hashes ?? {},
      license: artifact.license ?? null,
      cachePath: downloaded.cachePath ?? null,
      ...(downloaded.cacheHit ? { cacheHit: true } : {}),
      ...(officialMirror ? { mirror: officialMirror } : {}),
    },
    artifactSha256: downloaded.sha256,
    artifactSource: source,
    artifactGameVersion: resolved.gameVersion,
    artifactCachePath: downloaded.cachePath ?? null,
    capabilities: resolved.capabilities ?? null,
    regionThreading: resolved.capabilities?.regionThreading === true,
    metrics: {
      tps: null,
      mspt: null,
      reason: resolved.capabilities?.regionThreading
        ? "region-threaded; no comparable TPS/MSPT source" : "no-source",
    },
    launchPlan: {
      jarRelative: "server/server.jar",
      core: source,
      requiresEula: true,
      note: "start requires a verified launch plan plus user-created eula.txt/consent; never auto-signs",
    },
    installedAt: new Date().toISOString(),
    status: "installed-not-started",
  };
}

export async function writeCoreArtifact({
  instanceId, root, services, source, resolved, artifact, downloaded,
  operationId = null, signal = null,
  beginCommit = null, commitWarning = null,
  verifyCurrent = null, officialMirror = null,
  writeMetaImpl = writeFile, fsyncDirImpl = fsyncDir,
  restoreCopyImpl = copyFile,
  commitReceiptImpl = null, publishNew = null,
} = {}) {
  if (!root) throw Object.assign(new Error("instance root missing"), { code: "INSTANCE_ROOT_MISSING" });
  if (!services?.instanceLocks?.withLock) {
    throw Object.assign(new Error("instance lock service unavailable"), { code: "LOCK_UNAVAILABLE" });
  }
  if (!services?.instanceService?.getOrThrow) {
    throw Object.assign(new Error("instance service unavailable"), { code: "INSTANCE_SERVICE_UNAVAILABLE" });
  }
  if (typeof beginCommit !== "function") {
    throw Object.assign(new Error("commit barrier unavailable"), { code: "COMMIT_BARRIER_REQUIRED" });
  }
  const receiptCommit = commitReceiptImpl || services?.coreReceipts?.commitCoreInstall?.bind(services.coreReceipts);
  if (typeof receiptCommit !== "function") {
    throw Object.assign(new Error("core receipt service unavailable"), { code: "CORE_RECEIPT_SERVICE_UNAVAILABLE" });
  }
  let meta;
  await services.instanceLocks.withLock(instanceId, {
    purpose: "core-write", waitMs: 0, operationId, signal,
  }, async (lockCtx) => {
    const current = services.instanceService.getOrThrow(instanceId);
    if (current.state !== "stopped") {
      throw Object.assign(new Error("instance is running"), { code: "INSTANCE_RUNNING" });
    }
    verifyCurrent?.(current);
    const capturedRoot = await realpath(root);
    const authoritativeRoot = current.isolation?.rootDir ?? current.rootDir;
    if (!authoritativeRoot || await realpath(authoritativeRoot) !== capturedRoot) {
      throw Object.assign(new Error("instance root changed"), { code: "INSTANCE_ROOT_CHANGED" });
    }
    const commit = () => receiptCommit({
      instanceId, lockToken: lockCtx.ownerToken, source,
      instanceCore: current.core?.type ?? current.core,
      gameVersion: resolved.gameVersion,
      artifactSha256: downloaded.sha256,
      artifactSha1: downloaded.sha1 ?? null,
      artifactSize: downloaded.size,
      artifactPathRelative: "server/server.jar",
      artifactSourceUrl: officialMirror ? artifact.url : downloaded.finalUrl,
      operationId, launchFlags: [],
    });
    if (publishNew) {
      // A fresh offline target must never enter the replace/backup path.
      // Use the same authoritative lock, metadata and receipt mapping.
      meta = coreMeta({ source, resolved, artifact, downloaded, officialMirror });
      await publishNew({ root: capturedRoot, meta, beginCommit, commit });
      return;
    }
    const serverDir = await assertSafeDir(capturedRoot, join(capturedRoot, "server"));
    const dest = join(serverDir, "server.jar");
    const metaPath = join(capturedRoot, ".mc-core.json");
    const destStat = await lstatOrNull(dest);
    if (destStat?.isSymbolicLink()) {
      throw Object.assign(new Error("core jar must not be a symlink"), { code: "INSTANCE_PATH_SYMLINK" });
    }
    if (destStat && !destStat.isFile()) {
      throw Object.assign(new Error("core jar path is not a file"), { code: "INSTANCE_PATH_INVALID" });
    }
    const metaStat = await lstatOrNull(metaPath);
    if (metaStat?.isSymbolicLink()) {
      throw Object.assign(new Error("core metadata must not be a symlink"), { code: "INSTANCE_PATH_SYMLINK" });
    }
    if (metaStat && !metaStat.isFile()) {
      throw Object.assign(new Error("core metadata path is not a file"), { code: "INSTANCE_PATH_INVALID" });
    }
    const oldMeta = metaStat?.isFile() ? await readFile(metaPath) : null;

    const tmp = join(serverDir, `.server.jar.partial-${process.pid}-${randomUUID()}`);
    const metaTmp = join(capturedRoot, `.mc-core.json.partial-${process.pid}-${randomUUID()}`);
    let backupPath = null;
    let backupMetaPath = null;
    let jarReplaced = false;
    let metaReplaced = false;
    let receiptCommitted = false;
    try {
      // Stage both selected files and fsync BEFORE the commit barrier.
      await copyFile(downloaded.cachePath, tmp);
      const officialSha256 = String(artifact.hashes?.sha256 ?? "").toLowerCase();
      if (officialMirror && (
        !/^[a-f0-9]{64}$/.test(officialSha256) ||
        officialSha256 !== downloaded.sha256 || await hashFile(tmp) !== downloaded.sha256
      )) {
        throw Object.assign(new Error("mirror bytes do not match the official SHA-256"), { code: "HASH_MISMATCH" });
      }
      await fsyncFile(tmp);
      meta = coreMeta({ source, resolved, artifact, downloaded, officialMirror });
      await writeMetaImpl(metaTmp, JSON.stringify(meta, null, 2) + "\n", { mode: 0o644 });
      await fsyncFile(metaTmp);

      // Synchronous commit barrier: cancellation before this point leaves no
      // backup/jar/meta change. We only create the visible backup after it.
      beginCommit();
      const backupDir = await assertSafeDir(capturedRoot, join(capturedRoot, ".mc-backups", "core"));
      if (destStat?.isFile()) {
        backupPath = join(backupDir, new Date().toISOString().replace(/[:.]/g, "-"), "server.jar");
        const backupParent = dirname(backupPath);
        const parentStat = await lstatOrNull(backupParent);
        if (parentStat?.isSymbolicLink()) {
          throw Object.assign(new Error("backup path must not be a symlink"), { code: "INSTANCE_PATH_SYMLINK" });
        }
        await mkdir(backupParent, { recursive: true, mode: 0o700 });
        await copyFile(dest, backupPath);
        await fsyncFile(backupPath);
        if (oldMeta) {
          backupMetaPath = join(backupParent, ".mc-core.json");
          await writeFile(backupMetaPath, oldMeta, { mode: 0o644 });
          await fsyncFile(backupMetaPath);
        }
      }

      await rename(tmp, dest);
      jarReplaced = true;
      await fsyncDirImpl(serverDir);
      await rename(metaTmp, metaPath);
      metaReplaced = true;

      await commit();
      receiptCommitted = true;

      // Late durability only: receipt + new pair are committed, never roll back.
      try {
        await fsyncDirImpl(capturedRoot);
      } catch (e) {
        const code = /^[A-Z][A-Z0-9_]{2,63}$/.test(String(e.code ?? "")) ? e.code : "DIR_FSYNC_FAILED";
        meta.durabilityWarning = { code };
        if (typeof commitWarning === "function") {
          try {
            commitWarning({ code });
          } catch {
            // Observing/recording a late warning must not turn a committed pair
            // into a failed operation; the safe code stays in the result.
            meta.durabilityWarning.dispatchFailed = true;
          }
        }
      }
    } catch (e) {
      await rm(tmp, { force: true }).catch(() => {});
      await rm(metaTmp, { force: true }).catch(() => {});
      if (receiptCommitted) throw e; // never roll back after receipt/DB commit
      let restoreOk = true;
      if (jarReplaced) {
        try {
          if (backupPath) {
            // Copy (not rename) so the last-known-good backup survives even if
            // a later step or this restore fails.
            await restoreCopyImpl(backupPath, dest);
            await fsyncDirImpl(serverDir);
          } else {
            await rm(dest, { force: true });
          }
        } catch (restoreError) {
          restoreOk = false;
          e.restoreError = { code: restoreError.code || "RESTORE_FAILED" };
          e.pairInconsistent = true;
        }
      }
      if (metaReplaced && restoreOk) {
        try {
          if (oldMeta) {
            if (backupMetaPath) {
              const restoreTmp = join(capturedRoot, `.mc-core.json.restore-${process.pid}-${randomUUID()}`);
              await writeFile(restoreTmp, await readFile(backupMetaPath), { mode: 0o644 });
              await fsyncFile(restoreTmp);
              await rename(restoreTmp, metaPath);
            } else {
              const restoreTmp = join(capturedRoot, `.mc-core.json.restore-${process.pid}-${randomUUID()}`);
              await writeFile(restoreTmp, oldMeta, { mode: 0o644 });
              await fsyncFile(restoreTmp);
              await rename(restoreTmp, metaPath);
            }
          } else {
            await rm(metaPath, { force: true });
          }
          await fsyncDirImpl(capturedRoot);
        } catch (restoreError) {
          restoreOk = false;
          e.restoreError = { code: restoreError.code || "RESTORE_FAILED" };
          e.pairInconsistent = true;
        }
      }
      if (!restoreOk) {
        // Safe, path-free recovery marker. The preserved backup directory is
        // the operator's last-known-good pair; never delete it here.
        e.recovery = {
          code: "CORE_RECOVERY_BACKUP_PRESERVED",
          backupPreserved: true,
          reconcileRequired: true,
        };
      } else if (backupPath) {
        await rm(dirname(backupPath), { recursive: true, force: true }).catch((cleanupError) => {
          e.backupCleanupWarning = { code: cleanupError.code || "CLEANUP_FAILED" };
        });
      }
      throw e;
    }
  });
  return meta;
}
