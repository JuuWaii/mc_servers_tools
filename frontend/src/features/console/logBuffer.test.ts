import { describe, expect, it } from "vitest";
import type { LogLine } from "../../api/types";
import { afterPosition, appendLogs, retainedLogs } from "./logBuffer";
import { LOG_BUFFER_SIZE } from "./logWindow";

const row = (seq: number) => ({ seq, line: String(seq), level: "info", tsMs: 1 });
const series = (count: number, start = 1) => Array.from({ length: count }, (_, i) => row(i + start));

describe("ordered console buffer", () => {
  it("preserves row identities on append and ignores duplicate replay", () => {
    const log = Object.freeze(series(90));
    expect(appendLogs(log, series(32))).toBe(log);
    const next = appendLogs(log, series(24, 91));
    expect(next).toHaveLength(114);
    expect(next[0]).toBe(log[0]);
    expect(log).toHaveLength(90);
  });

  it("merges out-of-order batches, gaps and old history without displacing a valid line", () => {
    const log = [row(2), row(6)];
    const out = appendLogs(log, [row(7), row(4), row(2), row(5), row(5)]);
    expect(out.map(l => l.seq)).toEqual([2, 4, 5, 6, 7]);
    expect(out[0]).toBe(log[0]);
    expect(afterPosition(out, 0)).toBe(0);
    expect(afterPosition(out, 3)).toBe(1);
    expect(afterPosition(out, 4)).toBe(2);
    expect(afterPosition(out, 17)).toBe(5);
    expect(retainedLogs(log, out, 4)).toEqual([row(5), row(6), row(7)]);
  });

  it("discards old history without copying a full running stream", () => {
    const full = appendLogs(series(12), series(2410, 20));
    expect(full).toHaveLength(LOG_BUFFER_SIZE);
    expect(full[0]?.seq).toBe(430);
    expect(retainedLogs(series(80), full, 42)).toBe(full);
    const next = appendLogs(full, series(30, 2430));
    expect(next.at(-1)?.seq).toBe(2459);
    expect(next[0]).toBe(full[30]);
    expect(retainedLogs(series(80), next, 2459)).toHaveLength(0);
  });

  it("agrees with a deduplicated reference across repeated reconnections", () => {
    const all = new Map<number, LogLine>();
    let state: readonly LogLine[] = [];
    for (let i = 1; i <= 64; i++) {
      const batch = series(104, i * 49);
      if (i % 3 === 0) batch.reverse();
      state = appendLogs(state, batch);
      batch.forEach(l => { if (!all.has(l.seq)) all.set(l.seq, l); });
    }
    expect(state).toEqual([...all.values()].sort((a, b) => a.seq - b.seq).slice(-LOG_BUFFER_SIZE));
  });
});
