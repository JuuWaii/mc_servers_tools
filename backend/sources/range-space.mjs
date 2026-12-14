import fs from 'node:fs/promises';
import { SourcePolicyError } from './http.mjs';

// Active downloads may share a volume even when they have different stores.
// statfs already accounts for allocated blocks. Reserve only the bytes that
// each writer still has to supply, never the logical length of a sparse file.
const writers = new Set();

export async function reserveRangeSpace(path, dev, remaining) {
  let free;
  try {
    const { bavail, bsize } = await fs.statfs(path, { bigint: true });
    if (bavail >= 0 && bsize > 0) free = BigInt(bavail) * BigInt(bsize);
  } catch { /* No reliable estimate. Let the write decide. */ }

  // No await between counting the other writers and registering this one.
  if (free !== undefined) {
    let required = remaining();
    for (const writer of writers) if (writer.dev === dev) required += writer.remaining();
    if (BigInt(required) > free) throw new SourcePolicyError('ENOSPC', '磁盘空间不足。');
  }
  const writer = { dev, remaining };
  writers.add(writer);
  return () => writers.delete(writer);
}
