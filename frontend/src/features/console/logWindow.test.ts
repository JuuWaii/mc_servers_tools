import { describe, expect, it } from "vitest";
import type { LogLine } from "../../api/types";
import { logMatches, logWindow, nextLogMatch } from "./logWindow";

function row(seq: number, line = "普通日志"): LogLine {
  return { seq, tsMs: seq * 10, level: "info", line };
}

function rows(count: number) {
  return Array.from({ length: count }, (_, i) => row(3 * i + 1));
}

describe("console log windows", () => {
  it("follows the latest 160 rows without changing a paused snapshot", () => {
    const paused = Object.freeze(rows(2000));
    const tail = logWindow(paused);
    expect(tail).toMatchObject({ total: 2000, start: 1840, end: 2000, previousPage: -1, nextPage: null, focusIndex: -1 });
    expect(tail.lines).toHaveLength(160);
    expect(tail.lines[0]).toBe(paused[1840]);
    const live = [...paused, row(6001), row(6004)];
    expect(logWindow(live).lines.at(-1)?.seq).toBe(6004);
    expect(logWindow(paused).lines.at(-1)).toBe(paused.at(-1));
    expect(logWindow(live, paused[0]!.seq).focusIndex).toBe(-1);
    expect(logWindow(live, paused[2]!.seq).focusIndex).toBe(0);
  });

  it("keeps short snapshots intact and has no phantom pages after a clear", () => {
    for (const count of [0, 1, 159, 160]) {
      const snapshot = rows(count);
      const view = logWindow(snapshot, 1, -42);
      expect(view.lines).toBe(snapshot);
      expect(view).toMatchObject({ start: 0, end: count, total: count, previousPage: null,
        nextPage: null, focusIndex: count ? 0 : -1 });
    }
  });

  it("centers exact matches with context and never claims a missing or hidden sequence", () => {
    const snapshot = rows(500).filter(line => line.seq % 2 === 0);
    const hit = snapshot[110]!;
    const view = logWindow(snapshot, hit.seq);
    expect(view.focusIndex).toBe(80);
    expect(view.lines[80]).toBe(hit);
    expect(view.lines[79]).toBe(snapshot[109]);
    expect(view.lines[81]).toBe(snapshot[111]);
    expect(logWindow(snapshot, hit.seq, view.previousPage!).focusIndex).toBe(-1);
    expect(logWindow(snapshot, snapshot.at(-1)!.seq).focusIndex).toBe(159);
    for (const seq of [1, hit.seq - 1, hit.seq + 3, 99999]) {
      expect(logWindow(snapshot, seq)).toEqual(logWindow(snapshot));
    }
  });

  it.each([161, 320, 321, 2000, 2017])("visits every retained row exactly once in both directions from %i rows", count => {
    const snapshot = rows(count);
    const expected = snapshot.slice(-2000);
    for (const focus of [null, expected[0]!.seq, expected[Math.floor(expected.length / 2)]!.seq]) {
      let view = logWindow(snapshot, focus, -999);
      expect(view.previousPage).toBeNull();
      const visited: LogLine[] = [];
      while (true) {
        expect(view.start).toBe(visited.length);
        expect(view.lines.length).toBeGreaterThan(0);
        expect(view.lines.length).toBeLessThanOrEqual(160);
        visited.push(...view.lines);
        expect(view.end).toBe(visited.length);
        if (view.nextPage === null) break;
        view = logWindow(snapshot, focus, view.nextPage);
      }
      expect(visited).toEqual(expected);
      expect(logWindow(snapshot, focus, 999)).toEqual(view);
      while (view.previousPage !== null) {
        view = logWindow(snapshot, focus, view.previousPage);
        expect(view.lines).toEqual(expected.slice(view.start, view.end));
        expect(logWindow(snapshot, focus, view.nextPage!).start).toBe(view.end);
      }
      expect(view.start).toBe(0);
    }
  });

  it("does not scan text when following or locating a sequence, and searches only the retained rows", () => {
    let textReads = 0;
    let seqReads = 0;
    const snapshot = rows(2003).map(line => ({
      ...line,
      get seq() { seqReads++; return line.seq; },
      get line() { textReads++; return line.line; },
    }));
    logWindow(snapshot);
    expect(logMatches(snapshot, "")).toEqual([]);
    expect(seqReads).toBe(0);
    expect(logWindow(snapshot, 3001).focusIndex).toBe(80);
    expect(seqReads).toBeLessThanOrEqual(12);
    expect(textReads).toBe(0);
    const matches = logMatches(snapshot, "日志");
    expect(textReads).toBe(2000);
    expect(matches).toHaveLength(2000);
    expect(matches[0]).toBe(10);
  });
});

describe("local console search", () => {
  it("matches the body literally once per row, ignoring case and keeping spaces and Chinese", () => {
    const snapshot = [row(8, "玩家 Login LOGIN"), row(21, "<b>登录</b> [.*]"), row(99, "LOGIN 玩家")];
    expect(logMatches(snapshot, "login")).toEqual([8, 99]);
    expect(logMatches(snapshot, "玩家 log")).toEqual([8]);
    expect(logMatches(snapshot, "<B>登录</b>")).toEqual([21]);
    expect(logMatches(snapshot, "[.*]")).toEqual([21]);
    expect(logMatches(snapshot, ".*$")).toEqual([]);
    expect(logMatches(snapshot, "info")).toEqual([]);
    expect(logMatches(snapshot, "99")).toEqual([]);
  });

  it("wraps in either direction and keeps the nearest hit after a filter change", () => {
    const hits = [3, 50, 712];
    expect(nextLogMatch([], null)).toBeNull();
    expect(nextLogMatch([3], 3)).toBe(3);
    expect(nextLogMatch([3], 3, -1)).toBe(3);
    expect(nextLogMatch(hits, null)).toBe(3);
    expect(nextLogMatch(hits, null, -1)).toBe(712);
    expect(nextLogMatch(hits, 3)).toBe(50);
    expect(nextLogMatch(hits, 712)).toBe(3);
    expect(nextLogMatch(hits, 3, -1)).toBe(712);
    expect(nextLogMatch(hits, 712, -1)).toBe(50);
    expect(nextLogMatch(hits, 51)).toBe(712);
    expect(nextLogMatch(hits, 51, -1)).toBe(50);
    expect(nextLogMatch(hits, 999)).toBe(3);
    expect(nextLogMatch(hits, 1, -1)).toBe(712);
  });

  it("uses only the supplied generation when the daemon reuses sequence numbers", () => {
    const old = [row(1, "旧错误")];
    const fresh = [row(1, "重新启动")];
    expect(logMatches(old, "错误")).toEqual([1]);
    expect(logMatches(fresh, "错误")).toEqual([]);
    expect(logWindow(fresh, 1).lines[0]).toBe(fresh[0]);
  });
});
