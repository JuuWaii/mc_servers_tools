/**
 * Content-addressed artifact cache (R11).
 *
 * Invariants:
 *  - Objects are keyed by their sha256 and are read-only (0444) once stored.
 *  - Only immutable artifacts are shared; mutable instance files are copied by
 *    the importer and never hard-linked from here.
 *  - Writes go to a temp file, are hashed/size-checked, then atomically renamed.
 *  - Metadata is a separate read-only JSON record next to the object.
 */

import { createHash } from "node:crypto";
import { chmod, copyFile, mkdir, mkdtemp, open, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { constants as fsConstants } from "node:fs";
import { dirname, join } from "node:path";

const SHA256_RE = /^[0-9a-f]{64}$/;

function assertSha256(sha256) {
  if (!SHA256_RE.test(String(sha256))) {
    throw new Error(`invalid sha256: ${sha256}`);
  }
}

export function artifactDir(root, sha256) {
  assertSha256(sha256);
  return join(root, sha256);
}

export function artifactPath(root, sha256) {
  return join(artifactDir(root, sha256), "blob");
}

export function metadataPath(root, sha256) {
  return join(artifactDir(root, sha256), "meta.json");
}

export async function hashFile(path) {
  const h = createHash("sha256");
  const fh = await open(path, "r");
  try {
    for await (const chunk of fh.createReadStream()) h.update(chunk);
  } finally {
    await fh.close();
  }
  return h.digest("hex");
}

/**
 * Store a verified temp file as an immutable cache object.
 * Re-verifies sha256/size here so a caller bug cannot poison the cache.
 */
export async function storeArtifact({
  root,
  tmpPath,
  sha256,
  size,
  metadata = {},
}) {
  assertSha256(sha256);
  const st = await stat(tmpPath);
  if (!st.isFile()) throw new Error("tmpPath is not a file");
  if (size !== undefined && st.size !== size) {
    throw new Error(`size ${st.size} != expected ${size}`);
  }
  const actual = await hashFile(tmpPath);
  if (actual !== sha256) throw new Error(`sha256 ${actual} != expected ${sha256}`);
  const dir = artifactDir(root, sha256);
  const dest = artifactPath(root, sha256);
  try {
    const existing = await verifyCached(root, sha256, { size: st.size });
    await rm(tmpPath, { force: true });
    return {
      path: existing.path,
      metadata: await readMetadata(root, sha256).catch(() => ({
        sha256, size: existing.size, immutable: true,
      })),
    };
  } catch (e) {
    if (e.code !== "ENOENT") throw e;
  }
  await mkdir(root, { recursive: true });
  const stage = await mkdtemp(join(root, '.partial-'));
  const record = {
    sha256,
    size: st.size,
    storedAt: new Date().toISOString(),
    immutable: true,
    ...metadata,
  };
  try {
    await chmod(tmpPath, 0o444);
    await rename(tmpPath, join(stage, 'blob'));
    await writeFile(join(stage, 'meta.json'), JSON.stringify(record, null, 2) + "\n", { mode: 0o444, flag: 'wx' });
    // Some macOS releases require owner-write on a directory during rename.
    // Keep the private staging directory writable. Both files are already
    // read-only when the pair becomes visible in one atomic rename. Seal only
    // the original directory via its descriptor, never a substituted path.
    const directory = await open(stage, fsConstants.O_RDONLY | fsConstants.O_DIRECTORY | fsConstants.O_NOFOLLOW);
    try {
      try {
        await rename(stage, dir);
      } catch (cause) {
        // On macOS a read-only winner can yield EACCES instead of ENOTEMPTY.
        // A missing winner is a genuine rename failure, not a cache miss.
        if (!["EEXIST", "ENOTEMPTY", "EACCES"].includes(cause.code)) throw cause;
        try {
          await verifyCached(root, sha256, { size: st.size });
          return { path: dest, metadata: await readMetadata(root, sha256) };
        } catch (error) {
          if (error.code === "ENOENT") throw cause;
          throw error;
        }
      }
      await directory.chmod(0o555);
      return { path: dest, metadata: record };
    } finally {
      await directory.close();
    }
  } finally {
    await rm(stage, { recursive: true, force: true });
  }
}

export async function verifyCached(root, sha256, { size } = {}) {
  const path = artifactPath(root, sha256);
  const st = await stat(path);
  if (!st.isFile()) throw new Error("cache object is not a file");
  if (size !== undefined && st.size !== size) {
    throw new Error(`cache size ${st.size} != expected ${size}`);
  }
  if ((st.mode & 0o222) !== 0) {
    throw new Error("cache object is writable; expected read-only 0444");
  }
  const actual = await hashFile(path);
  if (actual !== sha256) throw new Error(`cache hash ${actual} != ${sha256}`);
  return { path, size: st.size, sha256: actual };
}

/**
 * Copy a cached immutable blob into an instance-owned path. Never hard-links:
 * the instance may modify its copy without touching the shared cache (R11).
 */
export async function copyArtifactTo(root, sha256, dest) {
  const src = artifactPath(root, sha256);
  await mkdir(dirname(dest), { recursive: true });
  await copyFile(src, dest, fsConstants.COPYFILE_EXCL);
  await chmod(dest, 0o644);
  const actual = await hashFile(dest);
  if (actual !== sha256) {
    await rm(dest, { force: true });
    throw new Error(`copied artifact hash ${actual} != ${sha256}`);
  }
  return { path: dest, sha256, size: (await stat(dest)).size };
}

export async function readMetadata(root, sha256) {
  return JSON.parse(await readFile(metadataPath(root, sha256), "utf8"));
}

export async function removeCached(root, sha256) {
  const dir = artifactDir(root, sha256);
  await chmod(dir, 0o755).catch(() => {});
  await rm(dir, { recursive: true, force: true });
}
