import { render, screen } from "@testing-library/react";
import { expect, it } from "vitest";
import type { OperationRecord } from "../../api/types";
import { InstallerProgress } from "./InstallerProgress";

function view(progress: OperationRecord["progress"]) {
  return <InstallerProgress operation={{ kind: "core.installer.install", id: "test", state: "running", progress }}
    connectionNotice={null} />;
}

it("distinguishes official installer, Mojang input, and warm library processing without claiming a cache hit", () => {
  const { rerender } = render(view({ phase: "download", done: 10, total: 40 }));
  expect(screen.getByText(/正在下载官方安装器/)).toHaveTextContent("25% · 10 B / 40 B");
  rerender(view({ phase: "downloading", libraryIndex: 0, libraryCount: 0, bytes: 1048576, total: 2097152 }));
  expect(screen.getByText(/正在下载 Mojang 原版服务端/)).toHaveTextContent("50% · 1.0 MiB / 2.0 MiB");
  rerender(view({ phase: "downloading", libraryIndex: 8, libraryCount: 8, done: 700, total: 700 }));
  expect(screen.getByRole("status")).toHaveTextContent("100% · 700 B / 700 B");
  expect(screen.queryByText(/已复用|下载完成|安装完成|次尝试|Mojang/)).toBeNull();
});

it("never invents a denominator, byte count, attempt or file index on sparse or invalid input", () => {
  const { rerender } = render(view({ phase: "downloading", libraryIndex: 10, libraryCount: 6, attempt: -1, total: 120 }));
  expect(screen.getByRole("status")).not.toHaveTextContent(/第|%| B|Mojang/);
  expect(screen.queryByRole("progressbar")).toBeNull();
  rerender(view({ phase: "downloading", libraryIndex: 1, libraryCount: 2, bytes: 45 }));
  expect(screen.getByRole("status")).toHaveTextContent("45 B");
  expect(screen.getByRole("status")).not.toHaveTextContent(/%/);
  rerender(view({ phase: "download", bytes: 104, total: 100 }));
  expect(screen.queryByRole("progressbar")).toBeNull();
  expect(screen.getByRole("status")).not.toHaveTextContent(/100%|104 B/);
});

it("counts verified copies even if an earlier manifest entry is still on the wire", () => {
  const progress = { phase: "downloading", libraryIndex: 1, libraryCount: 6, libraryVerified: 4,
    libraryReused: 3, attempt: 2, total: 100, bytes: 80 };
  const { rerender } = render(view(progress));
  expect(screen.getByRole("status")).toHaveTextContent("已校验 4 / 6 项 · 复用缓存 3 项");
  expect(screen.getByRole("status")).toHaveTextContent("第 1 项 · 第 2 次尝试");
  expect(screen.getByRole("status")).toHaveTextContent("80% · 80 B / 100 B");
  rerender(view({ ...progress, bytes: 100 }));
  expect(screen.getByText(/正在校验剩余文件/)).toBeVisible();
  expect(screen.getByRole("status")).not.toHaveTextContent(/100%|完成/);
  expect(screen.getByLabelText("启动依赖已处理字节")).toHaveValue(100);
  rerender(view({ ...progress, bytes: 100, libraryVerified: 6, attempt: 1 }));
  expect(screen.getByRole("status")).toHaveTextContent("已校验 6 / 6 项 · 复用缓存 3 项");
  expect(screen.getByRole("status")).toHaveTextContent("100% · 100 B / 100 B");
  expect(screen.queryByText(/剩余文件/)).toBeNull();
  rerender(view({ ...progress, libraryReused: 8 }));
  expect(screen.getByRole("status")).toHaveTextContent("第 1 / 6 项");
  expect(screen.getByRole("status")).not.toHaveTextContent(/已校验|复用缓存/);
  rerender(view({ ...progress, phase: "installing" }));
  expect(screen.getByRole("status")).not.toHaveTextContent(/校验|缓存|字节|%|项/);
});
