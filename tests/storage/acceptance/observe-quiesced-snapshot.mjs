// Round48 test-only quiesced-snapshot observer (Round45 hot issue).
//
// It wraps ONE actual core-save adapter for ONE instance and ONE snapshot
// operation, hashes the live world before/after while save-off is still active,
// samples region files (bounded), then compares the final snapshot bytes.
// It never starts/stops a game, never enables the public hot route, and NEVER
// accepts a snapshot as restore/hot authority. Evidence is diagnostic only.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { snapshotDir } from '../../../backend/storage/paths.js';

export const QUIESCED_OBSERVATION_SCHEMA = 'mc001.quiesced-snapshot-observation.v1';
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const O_NOFOLLOW = fs.constants.O_NOFOLLOW ?? 0;
const DEFAULT_CAPS = Object.freeze({ maxFiles: 10000, maxFileBytes: 512 * 1024 * 1024, maxTotalBytes: 8 * 1024 * 1024 * 1024, maxDepth: 32 });
function fail(code, message) { return Object.assign(new Error(message), { code }); }
function sha(b) { return createHash('sha256').update(b).digest('hex'); }
function safeRel(rel) {
  if (typeof rel !== 'string' || !rel || rel.startsWith('/') || rel.includes('\\') || rel.includes('\0')) return false;
  for (const p of rel.split('/')) if (!p || p === '.' || p === '..') return false;
  return true;
}
function hashFd(fd, size) {
  const h = createHash('sha256');
  const buf = Buffer.allocUnsafe(1024 * 1024);
  let pos = 0;
  while (pos < size) {
    const n = fs.readSync(fd, buf, 0, Math.min(buf.length, size - pos), pos);
    if (n <= 0) throw fail('QUIESCED_OBSERVE_READ_INCOMPLETE', 'file ended early');
    h.update(buf.subarray(0, n));
    pos += n;
  }
  if (fs.readSync(fd, buf, 0, 1, size) > 0) throw fail('QUIESCED_OBSERVE_GROWTH', 'file grew while hashing');
  return { sha256: h.digest('hex'), size: pos };
}
function walk(root, caps) {
  const out = [];
  const dirs = [];
  const stack = [[root, '', 0]];
  while (stack.length) {
    const [abs, rel, depth] = stack.pop();
    if (depth > caps.maxDepth) throw fail('QUIESCED_OBSERVE_DEPTH_CAP', 'depth cap');
    for (const ent of fs.readdirSync(abs, { withFileTypes: true })) {
      const childAbs = path.join(abs, ent.name);
      const childRel = rel ? `${rel}/${ent.name}` : ent.name;
      if (!safeRel(childRel)) throw fail('QUIESCED_OBSERVE_PATH', 'unsafe path');
      const st = fs.lstatSync(childAbs);
      if (st.isSymbolicLink()) throw fail('QUIESCED_OBSERVE_SYMLINK', 'symlink in world');
      if (st.isDirectory()) { dirs.push(childRel); stack.push([childAbs, childRel, depth + 1]); }
      else if (st.isFile()) {
        if (!Number.isSafeInteger(st.size) || st.size > caps.maxFileBytes) throw fail('QUIESCED_OBSERVE_FILE_CAP', 'file cap');
        out.push({ rel: childRel, size: st.size });
        if (out.length > caps.maxFiles) throw fail('QUIESCED_OBSERVE_FILE_CAP', 'file count cap');
      } else throw fail('QUIESCED_OBSERVE_TYPE', 'unsupported world entry');
    }
  }
  out.sort((a, b) => (a.rel < b.rel ? -1 : a.rel > b.rel ? 1 : 0));
  dirs.sort();
  const totalBytes = out.reduce((s, f) => s + f.size, 0);
  if (totalBytes > caps.maxTotalBytes) throw fail('QUIESCED_OBSERVE_TOTAL_CAP', 'total cap');
  return { dirs, files: out, totalBytes };
}
function digestWorld(root, caps) {
  const walked = walk(root, caps);
  const entries = [];
  for (const file of walked.files) {
    const abs = path.join(root, file.rel);
    const pre = fs.lstatSync(abs);
    if (!pre.isFile() || pre.isSymbolicLink() || pre.nlink !== 1) throw fail('QUIESCED_OBSERVE_LINK', 'world file must be single-link regular');
    const fd = fs.openSync(abs, fs.constants.O_RDONLY | O_NOFOLLOW);
    try {
      const opened = fs.fstatSync(fd);
      if (!opened.isFile() || opened.dev !== pre.dev || opened.ino !== pre.ino || opened.size !== pre.size) throw fail('QUIESCED_OBSERVE_RACE', 'world file changed before hash');
      const h = hashFd(fd, pre.size);
      entries.push([file.rel, h.size, h.sha256]);
    } finally { fs.closeSync(fd); }
  }
  const emptyRegions = entries.filter(([rel, size]) => size === 0 && rel.split('/').includes('region')).map(([rel]) => rel);
  return { entries, fileCount: entries.length, totalBytes: entries.reduce((s, e) => s + e[1], 0), emptyRegions, treeSha256: sha(JSON.stringify(entries)) };
}
async function readIdentityValue(readIdentity) {
  if (typeof readIdentity !== 'function') throw fail('QUIESCED_OBSERVE_IDENTITY_REQUIRED', 'readIdentity callback required');
  const id = await readIdentity();
  if (!id || !Number.isInteger(id.pid) || typeof id.startText !== 'string' || !id.startText) throw fail('QUIESCED_OBSERVE_IDENTITY_INVALID', 'readIdentity must return {pid,startText}');
  return { pid: id.pid, startText: id.startText };
}
function sameIdentity(a, b) { return Boolean(a && b && a.pid === b.pid && a.startText === b.startText); }

/**
 * @param {{
 *   service: any,                 // StorageService or SnapshotService
 *   instanceId: string,
 *   worldRoot: string,            // absolute live world root, canonical/no symlink
 *   readIdentity: () => ({pid:number,startText:string}),
 *   adapterFor?: (instanceId:string)=>any, // actual adapter factory; default service.runtime.adapterFor
 *   runSnapshot?: (options:object)=>Promise<object>, // optional actual public operation driver
 *   caps?: Partial<typeof DEFAULT_CAPS>,
 *   sampleIntervalMs?: number,
 *   maxSamples?: number,
 *   sampleMaxDurationMs?: number,
 *   now?: ()=>number,
 * }} opts
 */
export async function observeQuiescedSnapshot({
  service, instanceId, worldRoot, readIdentity, adapterFor = null, runSnapshot = null,
  caps: capOverrides = {}, sampleIntervalMs = 100, maxSamples = 64, sampleMaxDurationMs = 15000, now = Date.now,
} = {}) {
  if (!service || typeof service !== 'object') throw fail('QUIESCED_OBSERVE_SERVICE_REQUIRED', 'service required');
  const snapService = service.snapshots ?? service;
  if (typeof snapService.create !== 'function' && typeof service.createSnapshot !== 'function') throw fail('QUIESCED_OBSERVE_SERVICE_REQUIRED', 'snapshot service required');
  if (typeof instanceId !== 'string' || !UUID_RE.test(instanceId)) throw fail('QUIESCED_OBSERVE_INSTANCE_INVALID', 'instanceId must be exact UUID');
  if (typeof worldRoot !== 'string' || !path.isAbsolute(worldRoot)) throw fail('QUIESCED_OBSERVE_WORLD_PATH', 'worldRoot must be absolute');
  if (typeof readIdentity !== 'function') throw fail('QUIESCED_OBSERVE_IDENTITY_REQUIRED', 'readIdentity required');
  const caps = { ...DEFAULT_CAPS, ...capOverrides };
  for (const [k, v] of Object.entries(caps)) if (!Number.isSafeInteger(v) || v <= 0) throw fail('QUIESCED_OBSERVE_CAPS_INVALID', `invalid cap ${k}`);
  if (!Number.isSafeInteger(sampleIntervalMs) || sampleIntervalMs < 10 || !Number.isSafeInteger(maxSamples) || maxSamples < 1 || maxSamples > 1000) throw fail('QUIESCED_OBSERVE_SAMPLE_CONFIG', 'invalid sample config');

  let rootReal;
  try { rootReal = fs.realpathSync(worldRoot); } catch { throw fail('QUIESCED_OBSERVE_WORLD_MISSING', 'worldRoot missing'); }
  if (rootReal !== path.resolve(worldRoot)) throw fail('QUIESCED_OBSERVE_WORLD_LINK', 'worldRoot must be canonical/no symlink');
  if (!fs.lstatSync(rootReal).isDirectory()) throw fail('QUIESCED_OBSERVE_WORLD_ROOT', 'worldRoot must be directory');

  const runtime = service.runtime ?? snapService.runtime;
  if (!runtime || typeof runtime.adapterFor !== 'function' && typeof adapterFor !== 'function') throw fail('QUIESCED_OBSERVE_RUNTIME_REQUIRED', 'runtime.adapterFor required');
  const actualFactory = adapterFor ?? runtime.adapterFor.bind(runtime);
  const actual = actualFactory(instanceId);
  if (!actual || typeof actual.capability !== 'function' || typeof actual.quiesce !== 'function' || typeof actual.release !== 'function') throw fail('QUIESCED_OBSERVE_ADAPTER_REQUIRED', 'actual adapter missing protocol');
  if (actual.capability() !== 'hot') throw fail('QUIESCED_OBSERVE_HOT_UNSUPPORTED', 'actual adapter capability is not hot; no production enable');
  const identityBefore = await readIdentityValue(readIdentity);

  const observation = {
    schema: QUIESCED_OBSERVATION_SCHEMA,
    status: 'observed',
    instanceId,
    identity: { before: identityBefore, afterQuiesce: null, afterCopyBeforeRelease: null, afterRelease: null },
    quiesced: { pre: null, post: null, prePostEqual: null, sampleCount: 0, samples: [], sampleTruncated: false },
    snapshot: null,
    comparison: null,
    classification: null,
    acceptanceReason: null,
    hotAccepted: false,
    restoreAccepted: false,
  };
  let pre = null;
  let post = null;
  let sampler = null;
  let sampleTimer = null;
  let sampleStartMs = 0;
  let sampleTruncated = false;
  let captureError = null;
  let actualReleaseError = null;
  let releaseCalled = false;

  const sampleRegionSizes = () => {
    if (!pre) return;
    if (observation.quiesced.samples.length >= maxSamples) { sampleTruncated = true; return; }
    const regionEntries = [];
    let empty = 0;
    for (const [rel, size] of pre.entries) {
      if (!rel.split('/').includes('region')) continue;
      let st;
      try { st = fs.statSync(path.join(rootReal, rel)); } catch { regionEntries.push({ path: rel, missing: true }); continue; }
      if (st.size === 0) empty += 1;
      regionEntries.push({ path: rel, size: st.size, mtimeMs: st.mtimeMs });
    }
    observation.quiesced.samples.push({ atMs: now(), emptyRegionCount: empty, regions: regionEntries });
    observation.quiesced.sampleCount = observation.quiesced.samples.length;
    if (sampleTruncated) observation.quiesced.sampleTruncated = true;
    if (now() - sampleStartMs >= sampleMaxDurationMs) stopSampler();
  };
  const stopSampler = () => {
    if (sampleTimer) { clearInterval(sampleTimer); sampleTimer = null; }
  };

  const wrapped = {
    capability() { return actual.capability(); },
    async quiesce(...args) {
      const result = await actual.quiesce(...args);
      observation.identity.afterQuiesce = await readIdentityValue(readIdentity);
      if (!sameIdentity(identityBefore, observation.identity.afterQuiesce)) throw fail('QUIESCED_OBSERVE_IDENTITY_CHANGED', 'process identity changed during quiesce');
      pre = digestWorld(rootReal, caps);
      observation.quiesced.pre = { fileCount: pre.fileCount, totalBytes: pre.totalBytes, treeSha256: pre.treeSha256, emptyRegions: pre.emptyRegions };
      sampleStartMs = now();
      sampleRegionSizes();
      sampleTimer = setInterval(sampleRegionSizes, sampleIntervalMs);
      sampleTimer.unref?.();
      return result;
    },
    async release(...args) {
      if (releaseCalled) return actual.release(...args);
      releaseCalled = true;
      stopSampler();
      try {
        if (pre) {
          post = digestWorld(rootReal, caps);
          observation.quiesced.post = { fileCount: post.fileCount, totalBytes: post.totalBytes, treeSha256: post.treeSha256, emptyRegions: post.emptyRegions };
          observation.quiesced.prePostEqual = pre.treeSha256 === post.treeSha256;
          observation.identity.afterCopyBeforeRelease = await readIdentityValue(readIdentity);
        }
      } catch (error) {
        captureError = error;
      }
      try {
        await actual.release(...args);
      } catch (error) {
        actualReleaseError = error;
      } finally {
        try { observation.identity.afterRelease = await readIdentityValue(readIdentity); } catch { /* best effort */ }
      }
      if (actualReleaseError) throw actualReleaseError;
      if (captureError) throw captureError;
    },
  };

  const originalAdapterFor = runtime.adapterFor;
  runtime.adapterFor = function scopedAdapterFor(id) {
    if (id === instanceId) return wrapped;
    return typeof originalAdapterFor === 'function' ? originalAdapterFor.call(runtime, id) : null;
  };
  let snapshot;
  try {
    const options = { kind: 'manual', mode: 'hot', clone: false, reusePreviousManifest: false };
    if (runSnapshot) snapshot = await runSnapshot(options);
    else if (typeof service.createSnapshot === 'function') snapshot = await service.createSnapshot(instanceId, options);
    else snapshot = await snapService.create(instanceId, options);
  } finally {
    runtime.adapterFor = originalAdapterFor;
    stopSampler();
  }
  observation.snapshot = { id: snapshot?.id ?? null, consistency: snapshot?.consistency ?? null, manifestHash: snapshot?.manifest?.manifestHash ?? null };
  if (!snapshot?.id) throw fail('QUIESCED_OBSERVE_SNAPSHOT_ID', 'snapshot result missing id');
  if (!pre || !post) throw fail('QUIESCED_OBSERVE_CAPTURE_MISSING', 'pre/post quiesced source capture missing');

  const snapshotDataRoot = path.join(snapshotDir(snapService.layoutFor(instanceId).layout, snapshot.id), 'data');
  const snapshotTree = digestWorld(snapshotDataRoot, caps);
  const verify = typeof service.verifySnapshot === 'function'
    ? await service.verifySnapshot(instanceId, snapshot.id, { sample: null })
    : await snapService.verify(instanceId, snapshot.id, { sample: null });
  observation.snapshot = {
    ...observation.snapshot,
    verifyOk: verify?.ok === true,
    checkedCount: verify?.checkedCount ?? null,
    fileCount: snapshotTree.fileCount,
    totalBytes: snapshotTree.totalBytes,
    treeSha256: snapshotTree.treeSha256,
    emptyRegions: snapshotTree.emptyRegions,
    snapshotVsPreEqual: snapshotTree.treeSha256 === pre.treeSha256,
    snapshotVsPostEqual: snapshotTree.treeSha256 === post.treeSha256,
  };
  observation.comparison = {
    prePostEqual: pre.treeSha256 === post.treeSha256,
    snapshotVsPreEqual: snapshotTree.treeSha256 === pre.treeSha256,
    snapshotVsPostEqual: snapshotTree.treeSha256 === post.treeSha256,
    preEmptyRegions: pre.emptyRegions,
    postEmptyRegions: post.emptyRegions,
    snapshotEmptyRegions: snapshotTree.emptyRegions,
  };
  if (!observation.identity.afterRelease) observation.identity.afterRelease = null;
  const stableAfter = sameIdentity(identityBefore, observation.identity.afterRelease);
  const stableCopy = sameIdentity(identityBefore, observation.identity.afterCopyBeforeRelease);
  observation.identity.stable = stableAfter && stableCopy;
  if (!observation.identity.stable) {
    observation.classification = 'identity-changed';
    observation.acceptanceReason = 'live process identity changed during quiesced observation';
  } else if (verify?.ok !== true || verify.checkedCount !== snapshotTree.fileCount || verify.fileCount !== snapshotTree.fileCount) {
    observation.classification = 'snapshot-verify-failed';
    observation.acceptanceReason = 'snapshot full verify failed';
  } else if (!observation.quiesced.prePostEqual) {
    observation.classification = 'source-changed-while-quiesced';
    observation.acceptanceReason = 'live world changed between quiesce and post-copy while save-off was held';
  } else if (!observation.snapshot.snapshotVsPreEqual) {
    observation.classification = 'copy-mismatch';
    observation.acceptanceReason = 'snapshot bytes differ from stable quiesced source';
  } else if (pre.emptyRegions.length > 0) {
    observation.classification = 'source-empty-regions';
    observation.acceptanceReason = 'stable quiesced source already contains zero-length region files; not restore authority';
  } else {
    observation.classification = 'stable-source-equal';
    observation.acceptanceReason = 'diagnostic only; manual review required; no automatic hot/restore acceptance';
  }
  observation.status = observation.classification === 'stable-source-equal' ? 'observed-stable' : 'observed-rejected';
  // Deliberate: never auto accept restore/hot, even when bytes match.
  observation.hotAccepted = false;
  observation.restoreAccepted = false;
  observation.finishedAtMs = now();
  observation.bounded = { sampleIntervalMs, maxSamples, sampleMaxDurationMs, sampleCount: observation.quiesced.samples.length, sampleTruncated };
  assert.equal(observation.hotAccepted, false);
  return observation;
}
