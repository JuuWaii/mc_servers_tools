import type { LogLine } from "../../api/types";
import { LOG_BUFFER_SIZE } from "./logWindow";

export const EMPTY_LOGS: readonly LogLine[] = [];

export function logLevel(line: { line: string; level?: string; stream?: string }) {
  if (typeof line.level === "string") return line.level.toLowerCase();
  const labelled = /(?:[\s/])(INFO|WARN|ERROR|DEBUG)\]:/.exec(line.line)?.[1]?.toLowerCase();
  return labelled ?? (line.stream === "stderr" ? "error" : "info");
}

/** Existing rows are ordered and unique. SSE batches and history may overlap or arrive out of order. */
export function appendLogs(rows: readonly LogLine[], batch: readonly LogLine[]): readonly LogLine[] {
  if (!batch.length) return rows;
  let previous = rows.at(-1)?.seq ?? 0;
  for (const line of batch) {
    if (line.seq <= previous) {
      const merged = new Map<number, LogLine>();
      for (const item of rows) merged.set(item.seq, item);
      for (const item of batch) if (!merged.has(item.seq)) merged.set(item.seq, item);
      if (merged.size === rows.length) return rows;
      return Array.from(merged.values()).sort((a, b) => a.seq - b.seq).slice(-LOG_BUFFER_SIZE);
    }
    previous = line.seq;
  }
  if (batch.length >= LOG_BUFFER_SIZE) return batch.length === LOG_BUFFER_SIZE ? batch : batch.slice(-LOG_BUFFER_SIZE);
  if (!rows.length) return batch;
  const trim = Math.max(0, rows.length + batch.length - LOG_BUFFER_SIZE);
  return (trim ? rows.slice(trim) : rows).concat(batch);
}

export function afterPosition(rows: readonly LogLine[], seq: number) {
  let from = 0;
  let end = rows.length;
  while (from < end) {
    const mid = Math.floor((from + end) / 2);
    if (rows[mid]!.seq <= seq) from = mid + 1;
    else end = mid;
  }
  return from;
}

export function retainedLogs(history: readonly LogLine[], live: readonly LogLine[], hidden: number) {
  const source = !history.length || (live.length === LOG_BUFFER_SIZE && history.at(-1)!.seq < live[0]!.seq)
    ? live : appendLogs(history, live);
  if (!hidden || !source.length || source[0]!.seq > hidden) return source;
  return source.slice(afterPosition(source, hidden));
}
