import { expect, it } from "vitest";
import type { OperationRecord } from "../../api/types";
import { installFailure, installProgress } from "./installProgress";

const render = (progress: OperationRecord["progress"], kind = "import.commit") =>
  installProgress({ id: "test", kind, state: "running", progress });

it("shows archive bytes, file counts and current-file bytes separately", () => {
  expect(render({ phase: "pack-download", bytes: 1024, total: 2048 })).toBe("下载整合包 1.0 KiB / 2.0 KiB");
  expect(render({ phase: "download", done: 5, total: 11, bytes: 1024, fileTotalBytes: 3072, attempt: 2 }))
    .toBe("下载整合包文件 · 已完成 5 / 11 个文件 · 当前文件 1.0 KiB / 3.0 KiB · 第 2 次连接");
  expect(render({ phase: "download", done: 5, total: 11, bytes: 888 })).toBe("下载整合包文件 · 已完成 5 / 11 个文件");
  expect(render({ phase: "download", done: 11, total: 11, bytes: 0, attempt: 1 })).toBe("下载整合包文件 · 已完成 11 / 11 个文件");
});

it.each(["downloading", "download"])("treats component %s as byte counts", phase => {
  expect(render({ phase, done: 512, total: 1024 }, "components.install")).toBe("下载组件 512 B / 1.0 KiB");
});

it("avoids invented totals and opaque upstream messages", () => {
  expect(render({ phase: "download", done: 2, total: 0, bytes: 20, attempt: 1 })).toBe("下载整合包文件 · 已完成 2 个文件 · 当前文件 20 B");
  expect(render({ phase: "pack-download", bytes: 9 })).toBe("下载整合包 9 B");
  expect(render({ phase: "/secret/url" })).toBe("正在处理");
  expect(installFailure("ECONNRESET")).toMatch(/连接中断/);
  expect(installFailure("HASH_MISMATCH")).toMatch(/校验失败/);
  expect(installFailure("https://example.invalid/private")).not.toMatch(/private/);
});
