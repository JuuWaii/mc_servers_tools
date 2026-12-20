import { expect, it } from "vitest";
import { downloadBadge } from "./DownloadButton";

const source = { active: 1, paused: 1, waiting: 0, processing: 0, bytesPerSecond: 0 };
const progress = { scope: "pack", receivedBytes: 123, totalBytes: 246 };

it("only reports a genuine single-file or group percentage and valid rate", () => {
  expect(downloadBadge({ ...source, progress })).toEqual({
    note: "正在下载 1 项 · 整合包已接收 50% · 已暂停 1 项 · 0 B/s",
    total: 2, percent: 50, caption: "0 B/s", paused: false,
  });
  expect(downloadBadge({ ...source, progress: { ...progress, scope: "libraries" } })?.note).toContain("启动依赖已接收 50%");
  expect(downloadBadge({ ...source, progress, active: 2 })?.percent).toBeUndefined();
  expect(downloadBadge({ ...source, progress, active: 0 })?.paused).toBe(true);
  for (const invalid of [{ totalBytes: 0 }, { totalBytes: 122 }, { receivedBytes: -1 }, { scope: "/private" },
    { totalBytes: null }, { receivedBytes: Number.MAX_SAFE_INTEGER + 2 }, { totalBytes: 400.5 }]) {
    const badge = downloadBadge({ ...source, progress: { ...progress, ...invalid }, bytesPerSecond: -1 });
    expect(badge?.percent).toBeUndefined();
    expect(badge?.caption).toBe("速度采样中");
    expect(badge?.note).not.toMatch(/%|private/);
  }
});

it("clears idle, unsafe or incomplete readings and never prints raw fields", () => {
  for (const value of [null, {}, 7, { ...source, waiting: "3" }, { ...source, processing: 1.1 },
    { ...source, active: 0, paused: 0 }, { ...source, paused: -1 }, { ...source, active: Number.MAX_SAFE_INTEGER }]) {
    expect(downloadBadge(value)).toBeNull();
  }
  const queued = downloadBadge({ ...source, active: 0, waiting: 1, name: "private" });
  expect(queued?.caption).toBe("正在排队");
  expect(JSON.stringify(queued)).not.toContain("private");
});
