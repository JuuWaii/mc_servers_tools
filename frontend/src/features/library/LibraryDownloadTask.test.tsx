import { act, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import type { ApiClient } from "../../api/client";
import { NetworkError } from "../../api/errors";
import { JavaLibraryDownload } from "./JavaLibraryDownload";
import { CoreLibraryDownload } from "./CoreLibraryDownload";

const job = { id: "job", kind: "runtime.library.install", state: "running", cancellable: true,
  progress: { phase: "download", bytes: 1048576, total: 4194304, attempt: 3 } };
const options = { architectures: ["arm64"], preferredArchitecture: "arm64", majors: [17] };
const advance = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
afterEach(() => vi.useRealTimers());

it("reconciles a lost POST, survives a lost status read and a long transfer without resubmitting", async () => {
  vi.useFakeTimers();
  const reload = vi.fn();
  const api = {
    javaLibraryOptions: vi.fn().mockResolvedValueOnce(options).mockResolvedValue({ ...options, operationId: job.id }),
    planJavaLibrary: vi.fn().mockResolvedValue({ plan: { size: 4194304, version: "17" } }),
    installJavaLibrary: vi.fn().mockRejectedValue(new NetworkError("offline")),
    getOperation: vi.fn().mockRejectedValueOnce(new NetworkError("offline")).mockResolvedValue({ operation: job }),
  };
  render(<JavaLibraryDownload api={api as unknown as ApiClient} reload={reload} />);
  await advance(0);
  fireEvent.change(screen.getByRole("combobox", { name: "Java 主版本" }), { target: { value: "17" } });
  expect(screen.getByRole("combobox", { name: "macOS 架构" })).toHaveValue("arm64");
  const review = screen.getByRole("button", { name: "核对 Java 发行包" });
  fireEvent.click(review);
  expect(api.planJavaLibrary).toHaveBeenCalledWith(17, "arm64");
  await advance(0);
  fireEvent.click(screen.getByRole("button", { name: "下载并安装 Java" }));
  await advance(0);
  await advance(750);
  expect(screen.getByText(/重新查询原任务/)).toBeVisible();
  await advance(310_000);
  expect(screen.getByText(/25% · 1.0 MiB \/ 4.0 MiB · 第 3 次连接/)).toBeVisible();
  expect(review).toBeDisabled();
  expect(screen.queryByRole("alert")).toBeNull();
  api.getOperation.mockResolvedValueOnce({ operation: { ...job, state: "committing", cancellable: false } });
  await advance(750);
  expect(review).toBeDisabled();
  expect(screen.queryByText("取消下载")).toBeNull();
  api.getOperation.mockResolvedValueOnce({ operation: { ...job, state: "succeeded" } });
  await advance(750);
  expect(screen.getByText("Java 已安装到全局库")).toBeVisible();
  expect(review).toBeEnabled();
  expect(screen.queryByText("下载并安装 Java")).toBeNull();
  expect(reload).toHaveBeenCalledOnce();
  expect(api.installJavaLibrary).toHaveBeenCalledOnce();
  expect(api.getOperation.mock.calls.every(([id]) => id === job.id)).toBe(true);
});

it("rejects another instance's result, then retries only the original global core status", async () => {
  vi.useFakeTimers();
  const core = { ...job, kind: "core.library.download", state: "succeeded" };
  const api = {
    listCoreLibrary: vi.fn().mockResolvedValue({ items: [], operationId: job.id }),
    getOperation: vi.fn().mockResolvedValueOnce({ operation: { ...core, instanceId: "another" } })
      .mockResolvedValueOnce({ operation: { ...core, state: "failed", error: { message: "校验失败" } } }),
  };
  render(<CoreLibraryDownload api={api as unknown as ApiClient} source="mojang" version="" />);
  await advance(0);
  await advance(750);
  expect(screen.getByText(/暂时无法核对任务结果/)).toBeVisible();
  expect(screen.queryByText("已下载并校验")).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "重试" }));
  await advance(0);
  expect(screen.getByText("校验失败")).toBeVisible();
  expect(api.getOperation.mock.calls).toEqual([[job.id], [job.id]]);
});
