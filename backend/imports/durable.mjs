/**
 * Durable/atomic helpers for import commits.
 *
 * These deliberately avoid following symlinks on archive/metadata files and
 * fsync files + directories before a staged instance is renamed into place.
 * They are best-effort against process crash / power loss on the same UID; they
 * are not a multi-tenant sandbox.
 */

import { createHash, randomUUID } from "node:crypto";
import { constants as fsConstants } from "node:fs";
import { open, readdir, readFile, rename, rm, stat } from "node:fs/promises";
import { dirname, join } from "node:path";

export async function fsyncFile(path) {
  const fh = await open(path, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW);
  try {
    await fh.sync();
  } finally {
    await fh.close().catch(() => {});
  }
}

export async function fsyncDir(path, { allowUnsupported = false, syncImpl = undefined } = {}) {
  const fh = await open(path, fsConstants.O_RDONLY);
  try {
    if (syncImpl) await syncImpl(fh);
    else await fh.sync();
  } catch (e) {
    if (!["EINVAL", "ENOTSUP", "EBADF", "EPERM"].includes(e.code)) throw e;
    const err = new Error(`directory fsync unsupported (${e.code})`);
    err.code = "DIR_FSYNC_UNSUPPORTED";
    err.errno = e.code;
    if (!allowUnsupported) throw err;
    return { ok: false, code: "DIR_FSYNC_UNSUPPORTED", errno: e.code };
  } finally {
    await fh.close().catch(() => {});
  }
  return { ok: true };
}

/** fsync all regular files and directories bottom-up; rejects symlinks. */
export async function fsyncTree(root, { fsyncFileImpl = fsyncFile, fsyncDirImpl = fsyncDir } = {}) {
  const dirs = [];
  async function walk(dir) {
    dirs.push(dir);
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      const abs = join(dir, entry.name);
      if (entry.isDirectory()) await walk(abs);
      else if (entry.isSymbolicLink()) throw Object.assign(
        new Error("symlink in staged tree"), { code: "ARCHIVE_SYMLINK" }
      );
      else if (entry.isFile()) await fsyncFileImpl(abs);
    }
  }
  await walk(root);
  const warnings = [];
  for (const dir of dirs.reverse()) {
    const res = await fsyncDirImpl(dir);
    if (res && res.ok === false) warnings.push(res);
  }
  return { ok: warnings.length === 0, warnings };
}

/** Write metadata with O_EXCL/O_NOFOLLOW, fsync file and parent dir. */
export async function writeFileDurable(path, data, { mode = 0o644 } = {}) {
  const fh = await open(
    path,
    fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_NOFOLLOW,
    mode
  );
  try {
    await fh.writeFile(data);
    await fh.sync();
  } finally {
    await fh.close().catch(() => {});
  }
  await fsyncDir(dirname(path));
}

/** Copy a regular source into a private O_EXCL/O_NOFOLLOW file, hashing bytes. */
export async function copyFileDurable(src, dest, {
  mode = 0o600,
  writeChunk = undefined,
  signal = undefined,
} = {}) {
  signal?.throwIfAborted();
  const srcFh = await open(src, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW);
  let dstFh;
  const sha256 = createHash("sha256");
  let size = 0;
  const writeOne = writeChunk || ((fh, buf, offset, length) => fh.write(buf, offset, length));
  try {
    const srcStat = await srcFh.stat();
    dstFh = await open(
      dest,
      fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_NOFOLLOW,
      mode
    );
    // Node can emit an unhandled error during stream construction if the
    // signal was aborted while the two file handles were being opened.
    signal?.throwIfAborted();
    for await (const chunk of srcFh.createReadStream({ autoClose: false, signal })) {
      let offset = 0;
      while (offset < chunk.length) {
        const result = await writeOne(dstFh, chunk, offset, chunk.length - offset);
        const n = Number(result?.bytesWritten ?? result);
        if (!Number.isInteger(n) || n <= 0 || n > chunk.length - offset) {
          const err = new Error("short write while copying archive");
          err.code = "SHORT_WRITE";
          err.detail = { expected: chunk.length, written: n };
          throw err;
        }
        offset += n;
      }
      size += chunk.length;
      sha256.update(chunk);
    }
    const dstStat = await dstFh.stat();
    if (dstStat.size !== size || size !== srcStat.size) {
      const err = new Error("copied size does not match source");
      err.code = "SHORT_WRITE";
      err.detail = { expected: srcStat.size, written: dstStat.size };
      throw err;
    }
    await dstFh.sync();
    return { sha256: sha256.digest("hex"), size };
  } catch (e) {
    // Do not turn a copy failure into a silent leftover.
    if (dstFh) {
      await dstFh.close().catch(() => {});
      dstFh = undefined;
      try {
        await rm(dest, { force: true });
      } catch {
        e.cleanupWarning = { code: "CLEANUP_FAILED" };
      }
    }
    throw e;
  } finally {
    await srcFh.close().catch(() => {});
    if (dstFh) await dstFh.close().catch(() => {});
  }
}

/** Atomically replace a JSON metadata file (O_EXCL temp + fsync + rename). */
export async function updateJsonFileAtomic(path, update, { mode = 0o644 } = {}) {
  const existing = JSON.parse(await readFile(path, "utf8"));
  const next = update(existing);
  const dir = dirname(path);
  const tmp = join(dir, `.tmp-${randomUUID()}`);
  let fh;
  try {
    fh = await open(
      tmp,
      fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_NOFOLLOW,
      mode
    );
    await fh.writeFile(JSON.stringify(next, null, 2) + "\n");
    await fh.sync();
    await fh.close();
    fh = undefined;
    await rename(tmp, path);
    await fsyncDir(dir);
    return next;
  } catch (e) {
    if (fh) await fh.close().catch(() => {});
    try { await rm(tmp, { force: true }); } catch { e.cleanupWarning = { code: "CLEANUP_FAILED" }; }
    throw e;
  }
}

/** Remove a staging tree without masking the caller's original error. */
export async function removeTreeReporting(path) {
  try {
    await rm(path, { recursive: true, force: true, maxRetries: 3 });
    return { ok: true };
  } catch (e) {
    return { ok: false, code: e.code || "CLEANUP_FAILED" };
  }
}

/** True only for a UUID-shaped runtime instance id (path component safe). */
export function isUuid(id) {
  return typeof id === "string" &&
    /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id);
}

export async function assertRegularFile(path) {
  const st = await stat(path);
  if (!st.isFile()) throw Object.assign(new Error("not a regular file"), { code: "ARCHIVE_INVALID" });
  return st;
}
