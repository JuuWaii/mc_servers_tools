import fs from 'node:fs/promises';
import { SourcePolicyError } from './http.mjs';

// Active downloads may share a volume even when they have different stores.
// statfs already accounts for allocated blocks. Reserve only the bytes that
// each writer still has to supply, never the logical length of a sparse file.
const writers = new Set();

async function freeBytes(path) {
  try {
    const { bavail, bsize } = await fs.statfs(path, { bigint: true });
    if (bavail >= 0 && bsize > 0) return BigInt(bavail) * BigInt(bsize);
  } catch { /* No reliable estimate. Let the write decide. */ }
}

function unclaimed(free, dev) {
  for (const writer of writers) if (writer.dev === dev) free -= BigInt(writer.remaining());
  return free > 0n ? free : 0n;
}

export async function availableRangeBytes(path, dev) {
  const free = await freeBytes(path);
  if (free === undefined) return;
  const bytes = Number(unclaimed(free, dev));
  if (Number.isSafeInteger(bytes)) return bytes;
}

export async function reserveRangeSpace(path, dev, remaining) {
  const free = await freeBytes(path);
  // No await between counting the other writers and registering this one.
  if (free !== undefined && BigInt(remaining()) > unclaimed(free, dev)) {
    throw new SourcePolicyError('ENOSPC', '磁盘空间不足。');
  }
  const writer = { dev, remaining };
  writers.add(writer);
  return () => writers.delete(writer);
}
