import { randomUUID } from "node:crypto";
import { mkdir, rm } from "node:fs/promises";
import { join } from "node:path";

import { downloadWithRetries } from "./verified-transfer.mjs";
import { SOURCE_CATALOG, allowedHostsFor } from "./catalog.mjs";
import { downloadVerified, throwIfSourceAborted } from "./http.mjs";
import { storeArtifact } from "./cache.mjs";

export function artifactHashes(artifact) {
  return { ...(artifact.sha256 && { sha256: artifact.sha256 }), ...artifact.hashes };
}

/**
 * Download one resolved artifact and store it in the immutable content cache.
 * - upstream hashes (sha1/sha256/md5) are always verified when present;
 * - sha256 is computed locally and becomes the cache key;
 * - no file is executed; no EULA is touched.
 */
export async function downloadArtifact({
  artifact,
  cacheRoot,
  downloadsRoot,
  allowedHosts = undefined,
  signal = undefined,
  onProgress = undefined,
  beforeStore = undefined,
  librarySelection,
  resumeSlot,
  requestImpl = undefined,
  resolver = undefined,
  timeoutMs,
  idleTimeoutMs = undefined,
  maxBytes = undefined,
  retries,
  retryDelayMs = 250,
  downloadImpl = downloadVerified,
}) {
  if (!artifact?.url) {
    const err = new Error("artifact.url is required");
    err.code = "ARTIFACT_MISSING";
    throw err;
  }
  const hosts = allowedHosts || [...allowedHostsFor([artifact.source])];
  if (!hosts.length) {
    const err = new Error(`no allowed hosts for source ${artifact.source}`);
    err.code = "NO_ALLOWLIST";
    throw err;
  }
  throwIfSourceAborted(signal);
  await mkdir(downloadsRoot, { recursive: true });
  const tmpDest = join(downloadsRoot, `${randomUUID()}.download`);
  const upstream = Object.hasOwn(SOURCE_CATALOG, artifact.source) && allowedHostsFor([artifact.source]);
  const adaptive = !!upstream && [...hosts].every(host => upstream.has(host));
  try {
    const result = await downloadWithRetries(artifact.url, {
      dest: tmpDest, allowedHosts: hosts,
      hashes: artifactHashes(artifact),
      librarySelection, resumeSlot,
      size: artifact.size ?? undefined,
      signal, onProgress, requestImpl, resolver, maxBytes,
      timeoutMs, idleTimeoutMs,
      adaptive, retries, retryDelayMs, downloadImpl,
      displayName: adaptive ? artifact.fileName : undefined,
    });
    const sha256 = result.hashes.sha256;
    if (artifact.sha256 && artifact.sha256 !== sha256) {
      const err = new Error(`sha256 ${sha256} != expected ${artifact.sha256}`);
      err.code = "HASH_MISMATCH";
      throw err;
    }
    throwIfSourceAborted(signal);
    beforeStore?.();
    const stored = await storeArtifact({
      root: cacheRoot,
      tmpPath: tmpDest,
      sha256,
      size: result.size,
      metadata: {
        source: artifact.source,
        url: result.finalUrl,
        urlChain: result.chain,
        fileName: artifact.fileName || null,
        hashes: result.hashes,
        upstreamHashes: artifact.hashes || {},
        license: artifact.license || null,
        trust: artifact.trust || null,
        upstream: artifact.upstream || null,
        verifiedAt: result.verifiedAt,
      },
    });
    return {
      ...artifact,
      sha256,
      size: result.size,
      hashes: { ...artifact.hashes, ...result.hashes },
      unverified: false,
      verified: true,
      cachePath: stored.path,
      cacheMetadata: stored.metadata,
      finalUrl: result.finalUrl,
      verifiedAt: result.verifiedAt,
      attempts: result.attempts,
    };
  } catch (e) {
    await rm(tmpDest, { force: true }).catch(() => {});
    throw e;
  }
}

/** Download every artifact in a resolved component (sequential by default). */
export async function downloadResolved(resolved, opts) {
  const artifacts = resolved.artifacts || (resolved.artifact ? [resolved.artifact] : []);
  const out = [];
  for (const artifact of artifacts) {
    out.push(await downloadArtifact({ ...opts, artifact }));
  }
  return { ...resolved, artifacts: out, artifact: out[0] || null, status: "downloaded-verified" };
}
