import fs from 'node:fs';
import path from 'node:path';
import { SNAPSHOT_ID_RE } from './paths.js';
import { STORAGE_ERRORS } from './errors.js';
import { pendingProductionRestore } from './repo.js';
import { reconcileSwap, swapPaths } from './restore-swap.js';

export function restoreStartBlock(db, instanceId) {
  try {
    const job = pendingProductionRestore(db, instanceId);
    if (job) return { jobId: job.id, reason: job.errorCode ?? 'STORAGE_RESTORE_IN_PROGRESS' };
    return null;
  } catch {
    return { reason: 'STORAGE_RESTORE_STATE_UNAVAILABLE' };
  }
}

export function assertRestoreStartable(db, instanceId) {
  const block = restoreStartBlock(db, instanceId);
  if (block) throw STORAGE_ERRORS.RESTORE_RECOVERY_REQUIRED(block);
}

export function legacyArchivePaths(repo, instanceId) {
  return new Set(repo.legacyRestoreArchives(instanceId).filter(job => SNAPSHOT_ID_RE.test(job.id))
    .map(job => `${job.relPath}.old-${job.id}`));
}

function errorPatch(error) {
  return { errorCode: error.code, errorMessage: error.message };
}

export function markRestoreUncertain(repo, job) {
  const error = STORAGE_ERRORS.RESTORE_RECOVERY_REQUIRED({ jobId: job.id });
  const current = repo.getRestoreJob(job.instanceId, job.id);
  if (current.state !== 'done') repo.finishRestore(job, { state: 'swapping', finishedAtMs: null, ...errorPatch(error) });
  return error;
}

export function finishPublishedRestore(repo, job, paths, intent, now, recovered = false) {
  const oldWorldDir = intent.previous === null ? null : paths.old;
  return repo.finishRestore(job, {
    state: 'done', finishedAtMs: now(), errorCode: null, errorMessage: null,
    checksJson: JSON.stringify({ ...intent.checks, oldWorldDir, ...(recovered ? { recovered: true } : {}) }),
  });
}

export async function convergeRestoreSwap(repo, job, paths, intent, io, now, originalError = STORAGE_ERRORS.RESTORE_INTERRUPTED()) {
  if (await reconcileSwap(paths, intent, io) === 'published') {
    return finishPublishedRestore(repo, job, paths, intent, now, true);
  }
  return repo.finishRestore(job, { state: 'failed', finishedAtMs: now(), ...errorPatch(originalError) });
}

export async function recoverRestores({ repo, runtime, io, now, withInstanceLock, loadContext }) {
  const results = [];
  const pending = repo.restoresToRecover();
  // Boot always scans the ledger and reconciles orphan operations below.
  // Only pending jobs (including legacy failures) need the full storage stack.
  if (pending.length && loadContext) ({ runtime, io } = await loadContext());
  const unsafeLegacyFailures = new Set();
  for (const job of pending) {
    // A pre-upgrade failure could have left the old directory behind. Its
    // presence is a reason to block, never evidence for a filesystem mutation.
    if (!job.tracked && job.state === 'failed') {
      try {
        const instance = runtime.get(job.instanceId);
        if (instance.deletedAtMs != null) continue;
        const rel = repo.getWorld(job.instanceId, job.targetWorldId).relPath;
        const paths = swapPaths(instance.rootDir, rel, job.id);
        const old = `${paths.world}.old-${job.id}`;
        if (fs.lstatSync(old, { throwIfNoEntry: false })) unsafeLegacyFailures.add(job.id);
      } catch {
        // Existing terminal legacy failures without inspectable evidence stay
        // terminal. Unfinished jobs are handled by the fail-closed path below.
      }
    }
  }

  for (const job of pending) {
    if (job.state === 'failed' && !unsafeLegacyFailures.has(job.id)) continue;
    try {
      if (job.mode === 'sandbox' || (job.tracked && job.swapJson === null && job.state !== 'swapping')) {
        const cancelled = job.operationState === 'cancelled';
        const state = cancelled ? 'cancelled' : 'failed';
        const error = cancelled ? STORAGE_ERRORS.CANCELLED() : STORAGE_ERRORS.RESTORE_INTERRUPTED();
        repo.finishRestore(job, { state, finishedAtMs: now(), ...errorPatch(error) });
        results.push({ jobId: job.id, state });
        continue;
      }
      if (!job.tracked || job.state !== 'swapping' || typeof job.swapJson !== 'string' || job.swapJson.length > 65536) throw Error('missing restore evidence');
      if (pending.some(other => other.id !== job.id && other.instanceId === job.instanceId && other.mode === 'production' &&
          (other.state === 'swapping' || !other.tracked && (other.state !== 'failed' || unsafeLegacyFailures.has(other.id))))) {
        throw Error('multiple unresolved production restores');
      }
      const finish = await withInstanceLock(job.instanceId, async () => {
        const instance = runtime.get(job.instanceId);
        if (instance.deletedAtMs != null || runtime.isRunning?.(job.instanceId) ||
            (runtime.isRestoreStopped && !runtime.isRestoreStopped(job.instanceId))) throw Error('instance is not proven stopped');
        const intent = JSON.parse(job.swapJson);
        const { relPath } = repo.getWorld(job.instanceId, job.targetWorldId);
        if (intent?.rel !== relPath) throw Error('recorded world path changed');
        const paths = swapPaths(instance.rootDir, relPath, job.id);
        return convergeRestoreSwap(repo, job, paths, intent, io, now);
      });
      results.push({ jobId: job.id, state: finish.state });
    } catch {
      markRestoreUncertain(repo, job);
      results.push({ jobId: job.id, state: 'swapping' });
    }
  }
  repo.reconcileRestoreOperations(now());
  return results;
}
