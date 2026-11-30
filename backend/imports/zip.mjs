/**
 * Safe ZIP primitives for server pack import (yauzl@3.4.0, MIT).
 *
 * Only central-directory metadata is trusted for limits; extraction re-checks
 * actual bytes. Symlinks, encrypted entries and unsafe paths are refused before
 * any write. Every stream is destroyed on cancel/limit and partial files are
 * removed by the caller.
 */

import { createHash } from "node:crypto";
import { constants as fsConstants, createReadStream } from "node:fs";
import { chmod, lstat, mkdir, open, rename, rm, statfs } from "node:fs/promises";
import { dirname, join, relative, resolve, sep } from "node:path";
import { pipeline } from "node:stream/promises";
import { Transform } from "node:stream";
import yauzl from "yauzl";

export const ZIP_LIMITS = Object.freeze({
  maxEntries: 20_000,
  maxFileUncompressed: 512 * 1024 * 1024,
  maxTotalUncompressed: 4 * 1024 * 1024 * 1024,
  maxTotalRatio: 200,
  maxPerFileRatio: 100,
  perFileRatioMinSize: 1024 * 1024,
  reserveBytes: 256 * 1024 * 1024,
});

export class ZipSafetyError extends Error {
  constructor(code, message, detail = undefined) {
    super(message);
    this.name = "ZipSafetyError";
    this.code = code;
    this.detail = detail;
  }
}

/** Normalise a ZIP/index path; throws ZipSafetyError for unsafe input. */
export function normaliseEntryPath(name) {
  if (typeof name !== "string" || name.length === 0) {
    throw new ZipSafetyError("ARCHIVE_UNSAFE_PATH", "empty path");
  }
  if (/[\u0000-\u001f]/.test(name)) {
    throw new ZipSafetyError("ARCHIVE_UNSAFE_PATH", `control character in path: ${name}`);
  }
  if (Buffer.byteLength(name, "utf8") > 1024) {
    throw new ZipSafetyError("ARCHIVE_UNSAFE_PATH", "path too long");
  }
  const raw = name.replace(/\\/g, "/");
  if (raw.startsWith("/")) {
    throw new ZipSafetyError("ARCHIVE_UNSAFE_PATH", `absolute path: ${name}`);
  }
  if (/^[a-zA-Z]:/.test(raw)) {
    throw new ZipSafetyError("ARCHIVE_UNSAFE_PATH", `drive-letter path: ${name}`);
  }
  if (raw.startsWith("~")) {
    throw new ZipSafetyError("ARCHIVE_UNSAFE_PATH", `home-relative path: ${name}`);
  }
  const norm = raw.normalize("NFC");
  const parts = norm.split("/").filter((p) => p !== "" && p !== ".");
  if (parts.some((p) => p === "..")) {
    throw new ZipSafetyError("ARCHIVE_UNSAFE_PATH", `path traversal: ${name}`);
  }
  if (parts.length === 0) {
    throw new ZipSafetyError("ARCHIVE_UNSAFE_PATH", `empty normalised path: ${name}`);
  }
  return parts.join("/");
}

export function isPathInside(root, target) {
  const rel = relative(resolve(root), resolve(target));
  return rel === "" || (!rel.startsWith(".." + sep) && rel !== ".." && !rel.startsWith(sep));
}

function entryMode(entry) {
  return (entry.externalFileAttributes >>> 16) & 0xffff;
}

export function entryIsSymlink(entry) {
  const mode = entryMode(entry);
  return mode !== 0 && (mode & 0xf000) === 0xa000;
}

export function entryIsDirectory(entry) {
  return entry.fileName.endsWith("/") || (entryMode(entry) & 0xf000) === 0x4000;
}

function openZip(zipPath, options = {}) {
  return new Promise((resolvePromise, reject) => {
    yauzl.open(zipPath, {
      lazyEntries: true,
      autoClose: true,
      decodeStrings: true,
      strictFileNames: false,
      ...options,
    }, (err, zip) => (err ? reject(err) : resolvePromise(zip)));
  });
}

/**
 * Read central-directory entries and enforce all pre-extraction limits.
 * Returns { entries, blockers, warnings, directories }.
 */
export async function listEntries(zipPath, limits = {}) {
  const lim = { ...ZIP_LIMITS, ...limits };
  const zip = await openZip(zipPath);
  const entries = [];
  const blockers = [];
  const warnings = [];
  const directories = new Set();
  const seen = new Map();
  let totalUncompressed = 0;
  let totalCompressed = 0;
  try {
    await new Promise((resolvePromise, reject) => {
      const fail = (err) => {
        try { zip.close(); } catch {}
        reject(err);
      };
      zip.on("error", fail);
      zip.on("entry", (entry) => {
        try {
          if (entryIsDirectory(entry)) {
            directories.add(entry.fileName);
            zip.readEntry();
            return;
          }
          if (entryIsSymlink(entry)) {
            blockers.push({
              code: "ARCHIVE_SYMLINK",
              message: `${entry.fileName}: symlink entry refused`,
            });
            zip.readEntry();
            return;
          }
          if (entry.generalPurposeBitFlag & 0x1) {
            blockers.push({
              code: "ARCHIVE_ENCRYPTED",
              message: `${entry.fileName}: encrypted entry refused`,
            });
            zip.readEntry();
            return;
          }
          if (entry.compressionMethod !== 0 && entry.compressionMethod !== 8) {
            blockers.push({
              code: "ARCHIVE_UNSUPPORTED_COMPRESSION",
              message: `${entry.fileName}: compression method ${entry.compressionMethod}`,
            });
            zip.readEntry();
            return;
          }
          const mode = entryMode(entry);
          const fileType = mode & 0xf000;
          // Many ZIP writers store only permission bits (type 0); treat that as
          // a regular file. Device/FIFO/socket and symlink types are refused.
          if (fileType !== 0 && fileType !== 0x8000 && fileType !== 0x4000) {
            blockers.push({
              code: "ARCHIVE_SPECIAL_FILE",
              message: `${entry.fileName}: special file refused (mode ${mode.toString(8)})`,
            });
            zip.readEntry();
            return;
          }
          let norm;
          try {
            norm = normaliseEntryPath(entry.fileName);
          } catch (e) {
            blockers.push({ code: e.code || "ARCHIVE_UNSAFE_PATH", message: e.message });
            zip.readEntry();
            return;
          }
          if (entry.uncompressedSize > lim.maxFileUncompressed) {
            blockers.push({
              code: "ARCHIVE_ENTRY_TOO_LARGE",
              message: `${entry.fileName}: ${entry.uncompressedSize} bytes > limit`,
            });
          }
          if (entry.uncompressedSize >= lim.perFileRatioMinSize) {
            const ratio = entry.uncompressedSize / Math.max(entry.compressedSize, 1);
            if (ratio > lim.maxPerFileRatio) {
              warnings.push({
                code: "ARCHIVE_HIGH_PER_FILE_RATIO",
                message: `${entry.fileName}: ratio ${ratio.toFixed(0)}:1`,
              });
            }
          }
          totalUncompressed += entry.uncompressedSize;
          totalCompressed += entry.compressedSize;
          const key = norm.toLowerCase();
          if (seen.has(key)) {
            blockers.push({
              code: "ARCHIVE_DUPLICATE_PATH",
              message: `${entry.fileName} collides with ${seen.get(key)} after NFC/casefold`,
            });
          } else {
            seen.set(key, entry.fileName);
          }
          entries.push({ entry, path: norm });
          if (entries.length + directories.size > lim.maxEntries) {
            blockers.push({
              code: "ARCHIVE_TOO_MANY_ENTRIES",
              message: `${entries.length + directories.size} entries > ${lim.maxEntries}`,
            });
            fail(new ZipSafetyError("ARCHIVE_TOO_MANY_ENTRIES", "entry limit exceeded"));
            return;
          }
          zip.readEntry();
        } catch (e) {
          fail(e);
        }
      });
      zip.on("end", resolvePromise);
      zip.readEntry();
    });
  } catch (e) {
    if (e instanceof ZipSafetyError) {
      return { entries: [], blockers, warnings, directories };
    }
    throw e;
  }
  if (totalUncompressed > lim.maxTotalUncompressed) {
    blockers.push({
      code: "ARCHIVE_TOO_LARGE",
      message: `total uncompressed ${totalUncompressed} > ${lim.maxTotalUncompressed}`,
    });
  }
  if (totalUncompressed > 10 * 1024 * 1024) {
    const ratio = totalUncompressed / Math.max(totalCompressed, 1);
    if (ratio > lim.maxTotalRatio) {
      blockers.push({
        code: "ARCHIVE_BOMB_SUSPECTED",
        message: `total compression ratio ${ratio.toFixed(0)}:1 > ${lim.maxTotalRatio}:1`,
      });
    }
  }
  return { entries, blockers, warnings, directories };
}

/** Read a single entry (e.g. modrinth.index.json) with a hard cap. */
export async function readEntryBuffer(zipPath, targetName, maxBytes = 8 * 1024 * 1024) {
  const zip = await openZip(zipPath);
  return await new Promise((resolvePromise, reject) => {
    let settled = false;
    const done = (fn, value) => {
      if (settled) return;
      settled = true;
      try { zip.close(); } catch {}
      fn(value);
    };
    zip.on("error", (e) => done(reject, e));
    zip.on("entry", (entry) => {
      if (entry.fileName !== targetName) {
        zip.readEntry();
        return;
      }
      if (entry.uncompressedSize > maxBytes) {
        done(reject, new ZipSafetyError("ARCHIVE_ENTRY_TOO_LARGE",
          `${targetName}: ${entry.uncompressedSize} > ${maxBytes}`));
        return;
      }
      zip.openReadStream(entry, (err, stream) => {
        if (err) return done(reject, err);
        const chunks = [];
        let total = 0;
        stream.on("data", (chunk) => {
          total += chunk.length;
          if (total > maxBytes) {
            stream.destroy(new ZipSafetyError("ARCHIVE_ENTRY_TOO_LARGE",
              `${targetName}: exceeds ${maxBytes}`));
            return;
          }
          chunks.push(Buffer.from(chunk));
        });
        stream.on("error", (e) => done(reject, e));
        stream.on("end", () => done(resolvePromise, Buffer.concat(chunks, total)));
      });
    });
    zip.on("end", () => done(reject,
      new ZipSafetyError("MRPACK_INDEX_MISSING", `${targetName} not found`)));
    zip.readEntry();
  });
}

async function ensureSafeParents(root, relPath) {
  const rootResolved = resolve(root);
  const parts = relPath.split("/");
  let current = rootResolved;
  for (let i = 0; i < parts.length - 1; i++) {
    current = join(current, parts[i]);
    try {
      const st = await lstat(current);
      if (st.isSymbolicLink()) {
        throw new ZipSafetyError("ARCHIVE_SYMLINK", `symlink parent refused: ${current}`);
      }
      if (!st.isDirectory()) {
        throw new ZipSafetyError("ARCHIVE_UNSAFE_PATH", `not a directory: ${current}`);
      }
    } catch (e) {
      if (e.code === "ENOENT") {
        await mkdir(current, { recursive: false });
      } else {
        throw e;
      }
    }
  }
  const dest = resolve(root, relPath);
  if (!isPathInside(rootResolved, dest) || dest === rootResolved) {
    throw new ZipSafetyError("ARCHIVE_UNSAFE_PATH", `path escapes staging: ${relPath}`);
  }
  return dest;
}

/**
 * Extract one entry into `root/relPath`. Caller owns the (fresh) staging root.
 * Enforces byte limits on the actual stream, not just the header.
 */
export async function extractEntryToFile(zipPath, targetName, root, relPath, {
  limits = {},
  signal,
  mode = 0o644,
} = {}) {
  const lim = { ...ZIP_LIMITS, ...limits };
  const dest = await ensureSafeParents(root, relPath);
  const tmp = `${dest}.partial-${process.pid}-${Date.now()}`;
  const zip = await openZip(zipPath);
  try {
    return await new Promise((resolvePromise, reject) => {
      let settled = false;
      const done = (fn, value) => {
        if (settled) return;
        settled = true;
        try { zip.close(); } catch {}
        fn(value);
      };
      zip.on("error", (e) => done(reject, e));
      zip.on("entry", (entry) => {
        if (entry.fileName !== targetName) {
          zip.readEntry();
          return;
        }
        if (entryIsSymlink(entry) || (entry.generalPurposeBitFlag & 0x1)) {
          return done(reject, new ZipSafetyError("ARCHIVE_SYMLINK", `${targetName}: unsafe entry`));
        }
        zip.openReadStream(entry, async (err, stream) => {
          if (err) return done(reject, err);
          let fh;
          try {
            fh = await open(tmp,
              fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL, 0o600);
            const sha1 = createHash("sha1");
            const sha256 = createHash("sha256");
            const sha512 = createHash("sha512");
            let total = 0;
            for await (const chunk of stream) {
              if (signal?.aborted) {
                throw new ZipSafetyError("CANCELED", "extraction canceled");
              }
              total += chunk.length;
              if (total > lim.maxFileUncompressed) {
                throw new ZipSafetyError("ARCHIVE_ENTRY_TOO_LARGE", `${targetName}: too large`);
              }
              if (total > entry.uncompressedSize) {
                throw new ZipSafetyError("ARCHIVE_CORRUPT", `${targetName}: exceeds declared size`);
              }
              sha1.update(chunk);
              sha256.update(chunk);
              sha512.update(chunk);
              await fh.write(chunk);
            }
            if (total !== entry.uncompressedSize) {
              throw new ZipSafetyError("ARCHIVE_CORRUPT", `${targetName}: size ${total} != ${entry.uncompressedSize}`);
            }
            await fh.chmod(mode);
            await fh.sync();
            await fh.close();
            fh = undefined;
            await rename(tmp, dest);
            done(resolvePromise, {
              path: dest,
              size: total,
              sha1: sha1.digest("hex"),
              sha256: sha256.digest("hex"),
              sha512: sha512.digest("hex"),
            });
          } catch (e) {
            if (fh) await fh.close().catch(() => {});
            await rm(tmp, { force: true }).catch(() => {});
            done(reject, e);
          }
        });
      });
      zip.on("end", () => done(reject,
        new ZipSafetyError("ARCHIVE_ENTRY_MISSING", `${targetName} not found`)));
      zip.readEntry();
    });
  } catch (e) {
    await rm(tmp, { force: true }).catch(() => {});
    throw e;
  }
}

/** Check free space for a planned install before writing. */
export async function assertDiskSpace(path, requiredBytes, reserveBytes = ZIP_LIMITS.reserveBytes) {
  const fsInfo = await statfs(path);
  const free = Number(fsInfo.bavail) * Number(fsInfo.bsize);
  const need = requiredBytes + reserveBytes;
  if (free < need) {
    throw new ZipSafetyError("DISK_INSUFFICIENT",
      `free ${free} < required ${need}`, { free, required: need });
  }
  return { free, required: need };
}
