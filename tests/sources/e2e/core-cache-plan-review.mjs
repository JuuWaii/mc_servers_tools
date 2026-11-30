// Test-only review of a future READ-ONLY core plan cache hit.
// No backend route change, no install/write, no arbitrary request cachePath.
import { createHash } from "node:crypto";
import { constants as fsConstants } from "node:fs";
import { lstat, open, readFile, readdir } from "node:fs/promises";
import { join } from "node:path";

export class CoreCachePlanError extends Error {
  constructor(code, message) { super(message); this.name = "CoreCachePlanError"; this.code = code; }
}
const fail = (code, message) => { throw new CoreCachePlanError(code, message); };
const SHA_RE = /^[0-9a-f]{64}$/;
function digest(buf) { return createHash("sha256").update(buf).digest("hex"); }
async function readBounded(path, size, max = 64 * 1024 * 1024) {
  const st = await lstat(path).catch(() => fail("CACHE_MISS", "cache object missing"));
  if (st.isSymbolicLink() || !st.isFile() || st.nlink !== 1) fail("CACHE_UNSAFE", "cache object unsafe");
  if (st.size !== size || st.size > max) fail("CACHE_DRIFT", "cache size drift");
  if ((st.mode & 0o222) !== 0) fail("CACHE_WRITABLE", "cache object is writable");
  const fh = await open(path, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW);
  try {
    const fst = await fh.stat();
    if (fst.dev !== st.dev || fst.ino !== st.ino || fst.size !== size) fail("CACHE_UNSAFE", "cache identity drift");
    const chunks = []; let total = 0;
    for await (const c of fh.createReadStream({ autoClose: false, highWaterMark: 1024 * 1024 })) { total += c.length; if (total > max) fail("CACHE_DRIFT", "cache growing"); chunks.push(c); }
    return Buffer.concat(chunks);
  } finally { await fh.close().catch(() => {}); }
}
function assertNoRequestPath(request) {
  if (!request || typeof request !== "object") return;
  for (const key of ["cachePath", "blobPath", "artifactPath", "path"]) {
    if (Object.prototype.hasOwnProperty.call(request, key)) fail("CACHE_PATH_NOT_ALLOWED", `request must not supply ${key}`);
  }
}
export async function evaluateVerifiedCachePlan({ cacheRoot, pins, source, gameVersion, request = {} }) {
  assertNoRequestPath(request);
  if (!cacheRoot || typeof cacheRoot !== "string") fail("CACHE_ROOT_INVALID", "mount cache root required");
  const pin = (pins?.pins ?? []).find((p) => p.source === source && p.gameVersion === gameVersion);
  if (!pin) fail("NO_AUTHORITATIVE_PIN", "no exact official pin for source/gameVersion; local authoritative plan absent");
  if (!SHA_RE.test(String(pin.artifactSha256)) || !Number.isInteger(pin.size) || pin.size <= 0 || typeof pin.url !== "string") {
    fail("NO_AUTHORITATIVE_PIN", "invalid pin");
  }
  const dir = join(cacheRoot, pin.artifactSha256);
  const blob = join(dir, "blob");
  const metaPath = join(dir, "meta.json");
  const bytes = await readBounded(blob, pin.size);
  if (digest(bytes) !== pin.artifactSha256) fail("CACHE_DRIFT", "cache hash differs from pin");
  let meta;
  try { meta = JSON.parse((await readFile(metaPath, "utf8"))); }
  catch { fail("CACHE_META_REQUIRED", "cache metadata required"); }
  if (meta.source !== pin.source || meta.url !== pin.url || meta.size !== pin.size ||
      meta.sha256 !== pin.artifactSha256) fail("CACHE_META_MISMATCH", "cache metadata differs from authoritative pin");
  if (meta.immutable !== true) fail("CACHE_META_MISMATCH", "cache metadata not immutable");
  return {
    cacheHit: true, readOnly: true, install: false,
    plan: {
      source, gameVersion, javaMajor: null,
      artifact: { sha256: pin.artifactSha256, sha1: pin.artifactSha1 ?? null, size: pin.size, url: pin.url },
      cache: { source: "mount-cache", verified: true, immutable: true, catalogId: pins.catalogId ?? null },
      requiresConfirmation: true, installReady: false,
      note: "read-only plan proposal only; no install/write; product route not implemented",
    },
  };
}
