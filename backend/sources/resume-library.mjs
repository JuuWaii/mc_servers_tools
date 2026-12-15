import { randomBytes } from 'node:crypto';
import { ApiError, ERRORS } from '../core/errors.js';
import { allowedHostsFor } from './catalog.mjs';
import { catalogFailure } from './catalog-feedback.mjs';
import { assertCoreLibraryIdle, coreLibraryPlan, startCoreLibrary } from './core-library.mjs';
import { artifactHashes } from './download.mjs';
import { validateUrl } from './http.mjs';
import { OperationQueueError } from './operations.mjs';
import { rangeKey } from './range-transfer.mjs';

const pending = new WeakMap();
const changed = () => ERRORS.CONFLICT('下载目标或断点已变化，请刷新后重新核对，或从资源库重新选择。');

// Reconstruct only the two global library requests. No endpoint accepts a
// caller-provided selection, URL, source policy, checksum or storage key.
async function resolve(entry, java, signal) {
  const { item: { kind, total, resumeKind }, choice, key } = entry;
  const isJava = resumeKind === 'java';
  if (isJava && (!java || !java.libraryOptions().architectures.includes(choice.architecture))) {
    throw ERRORS.CONFLICT('此 Java 断点与本机架构不匹配，请从资源库选择本机版。');
  }
  let plan;
  try {
    plan = isJava ? await java.libraryPlan(choice, signal) : await coreLibraryPlan(choice, signal);
  } catch (error) {
    if (signal.aborted || error.status === 502 || error.status === 504) {
      throw catalogFailure(new ApiError('RESUME_LOOKUP_FAILED', '暂时无法核对官方发行信息，请稍后重试。', { status: 502 }), error);
    }
    throw changed();
  }
  const asset = isJava ? plan : plan.artifact;
  const hashes = isJava ? { sha256: asset.sha256 } : artifactHashes(asset);
  const algorithm = isJava || choice.source !== 'mojang' ? 'sha256' : 'sha1';
  const digest = hashes[algorithm];
  const source = isJava ? 'adoptium' : choice.source;
  const policy = validateUrl(asset.url, [...allowedHostsFor([source])]);
  // The key includes the actual resolved URL, all hashes, file length and
  // [operation kind, null]. Even an otherwise valid instance download differs.
  if (!policy.ok || policy.url.search || policy.url.hash || asset.size !== total ||
      typeof digest !== 'string' || !/^[0-9a-f]+$/.test(digest) || digest.length !== (algorithm === 'sha1' ? 40 : 64) ||
      Object.entries(choice).some(([field, value]) => plan[field] !== value) ||
      rangeKey(asset.url, { size: total, hashes, ...(isJava && { maxBytes: 512 * 1024 ** 2 }) }, [kind, null]) !== key) {
    throw changed();
  }
  return { plan, algorithm, digest };
}

export async function resumeLibrary({ center, services, dataDir, session, requestId, id, fingerprint, signal, authorize }) {
  const { store } = center;
  const { javaProvisioner: java, operations } = services;
  const state = pending.get(center) ?? { active: new Set(), reviews: new Map() };
  pending.set(center, state);
  const { active, reviews } = state;
  const submitting = fingerprint !== undefined;
  const recheck = () => {
    authorize();
    if (signal.aborted || center.store !== store || operations !== services.operations || center.closing ||
        (submitting && (reviews.get(fingerprint)?.id !== id || reviews.get(fingerprint).session !== session.sessionId))) {
      throw changed();
    }
  };
  recheck();
  if (active.has(id)) throw ERRORS.CONFLICT('正在核对该断点，请稍后刷新。');
  if (active.size >= 2) throw ERRORS.RATE_LIMITED('正在核对其他下载，请稍后重试。');
  active.add(id);
  try {
    const entry = await store.libraryEntry(id);
    const { item: { resumeKind: kind, bytes, total, expiresAtMs }, choice } = entry;
    recheck();
    entry.check();
    // A 202 only admits one operation. A second confirmation for the same
    // library cannot start while it is busy. Avoid redundant official lookups
    // in that case; independent reviews remain possible. The real admission
    // guards below still run after the lookup and lease acquisition.
    if (submitting) {
      if (kind === 'core') assertCoreLibraryIdle(operations);
      if (kind === 'java' && java?.libraryOptions().operationId) {
        throw new ApiError('JAVA_PROVISION_BUSY', '已有全局 Java 安装任务。', { status: 409 });
      }
    }
    const { plan, algorithm, digest } = await resolve(entry, java, signal);
    const summary = { id, kind, bytes, total, expiresAtMs, algorithm, digest, [kind]: choice };
    const validate = () => {
      recheck();
      if (kind === 'java' && (services.javaProvisioner !== java || java.operations !== operations ||
          !java.libraryOptions().architectures.includes(choice.architecture))) throw changed();
    };
    validate();
    if (!submitting) {
      entry.check();
      // One-time receipts are private to this process and session. No URLs,
      // credentials or provider responses are kept while waiting for consent.
      const receipt = randomBytes(32).toString('hex');
      if (reviews.size >= 32) reviews.delete(reviews.keys().next().value);
      reviews.set(receipt, { id, session: session.sessionId, summary: JSON.stringify(summary) });
      return { plan: { ...summary, fingerprint: receipt } };
    }

    const { slot, check } = await store.libraryEntry(id, true);
    let op;
    try {
      // The slot excludes downloads, cleanup and concurrent confirmation.
      // No await between the final authorization/version checks and admission.
      validate();
      check();
      if (reviews.get(fingerprint).summary !== JSON.stringify(summary)) throw changed();
      const options = { actor: session.actor, resume: { plan, slot } };
      op = kind === 'java'
        ? java.startLibrary({ major: choice.major, architecture: choice.architecture, expectedSha256: digest, confirm: true },
          { ...options, requestId })
        : startCoreLibrary({ ...choice, expectedKey: plan.key, confirm: true }, { ...options, services, dataDir });
    } catch (error) {
      slot.release();
      if (error instanceof OperationQueueError) throw ERRORS.RATE_LIMITED('下载队列已满，请稍后重试。');
      throw error;
    }
    for (const [token, review] of reviews) if (review.id === id) reviews.delete(token);
    // The normal downloader releases its own slot. Also cover cancellation
    // in the source queue, pre-download failures and verified cache hits.
    op.done.then(() => slot.finishResume(op.state === 'succeeded'), slot.release);
    return { operation: operations.view(op) };
  } finally {
    active.delete(id);
  }
}
