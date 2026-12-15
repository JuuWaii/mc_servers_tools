import type { Transfer } from "./types";
import { measured } from "./transferSummary";

// A poll may straddle a retry, a fallback to a plain request or a worker
// handoff. In those cases keep the reliable, accessible file meter.
export function readSegments(item: Transfer, total: number) {
  const parts = item.segments;
  if (!item.resumable || item.fallback || !["downloading", "paused"].includes(item.state) ||
      !Number.isSafeInteger(total) || total <= 0 || !Number.isSafeInteger(item.bytes) ||
      !Number.isSafeInteger(item.connections) || item.connections < 0 || item.connections > 4 ||
      !Array.isArray(parts) || parts.length < 2 || parts.length > 24) return;
  let active = 0, bytes = 0, cursor = 0;
  const entries = [];
  for (const part of parts) {
    if (!part || !Number.isSafeInteger(part.size) || !Number.isSafeInteger(part.bytes) ||
        part.size <= 0 || part.bytes < 0 || part.bytes > part.size || typeof part.active !== "boolean") return;
    const full = part.bytes === part.size;
    if (part.active && (full || item.state !== "downloading" || ++active > item.connections)) return;
    const state = full ? "complete" : item.state === "paused" ? "paused" : part.active ? "active" : "pending";
    entries.push({ ...part, start: cursor, state } as const);
    cursor += part.size;
    bytes += part.bytes;
  }
  if (cursor === total && bytes === item.bytes) return entries;
}

type Parts = NonNullable<ReturnType<typeof readSegments>>;

export function lastPiece(item: Transfer) {
  if (item.connections !== 1 || item.state !== "downloading" || !item.total ||
      item.liveParallelism && item.liveParallelism.pending !== 0 ||
      item.parallelProgress?.length || item.pack || item.libraries || item.files || item.kind === "import.commit") return;
  const parts = readSegments(item, item.total);
  if (!parts || parts.some(p => p.state === "pending")) return;
  const index = parts.findIndex(p => p.state === "active");
  if (index < 0) return;
  return { number: index + 1, remaining: item.total - item.bytes };
}

// Bytes committed to each file interval between two server snapshots.
// The monotonic clock belongs to the operation. Only compare direct, single
// file tasks, where switching to another file cannot reuse the same offsets.
export function writeSample(item: Transfer, parts: Parts | undefined) {
  if (!parts || item.state !== "downloading" || !measured(item.elapsedMs) ||
      item.kind !== "core.library.download" && item.kind !== "runtime.library.install" ||
      item.files || item.pack || item.libraries || item.parallelProgress?.length ||
      !measured(item.attempt) || !item.attempt || !measured(item.resumedBytes) ||
      !measured(item.slowRestarts ?? 0) || !parts.some(p => p.active)) return;
  const { id, kind, createdAtMs, attempt, label, phase, resumedBytes, slowRestarts, elapsedMs } = item;
  return { id, kind, createdAtMs, attempt, label, phase, resumedBytes, slowRestarts, elapsedMs, parts };
}

type Sample = ReturnType<typeof writeSample>;

export function intervalWrites(a: Sample, b: Sample) {
  if (!a || !b || a.id !== b.id || a.kind !== b.kind || a.createdAtMs !== b.createdAtMs ||
      a.attempt !== b.attempt || a.label !== b.label || a.phase !== b.phase ||
      a.resumedBytes !== b.resumedBytes || a.slowRestarts !== b.slowRestarts ||
      a.parts.length !== b.parts.length) return;
  const ms = b.elapsedMs - a.elapsedMs;
  if (ms < 450 || ms > 3_000) return;
  const deltas = [];
  for (const [i, p] of b.parts.entries()) {
    const before = a.parts[i];
    if (!before || p.size !== before.size || p.bytes < before.bytes) return;
    deltas.push(p.active && before.active ? p.bytes - before.bytes : undefined);
  }
  if (deltas.some(delta => delta !== undefined)) return { ms, deltas };
}
