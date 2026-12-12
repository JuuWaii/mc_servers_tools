import { describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { CorePanel } from "./CorePanel";
import { NetworkError } from "../../api/errors";
import type { ApiClient } from "../../api/client";
import type { InstanceDetail, Meta } from "../../api/types";

const instance = { id: "i1", name: "测试", state: "stopped", mcVersion: "1.21.4" } as unknown as InstanceDetail;
const meta = { capabilities: { core: { plan: true, install: true, foliaInstall: true } } } as unknown as Meta;

function setup(installCore: ReturnType<typeof vi.fn>) {
  const api = {
    getInstanceCore: vi.fn(async () => ({ core: null })),
    planCore: vi.fn(async () => ({ plan: {
      source: "paper", gameVersion: "1.21.4", executable: true, requiresConfirmation: true,
      artifact: { fileName: "server.jar", size: 1, sha256: "a".repeat(64), license: "TEST" },
      warnings: [], capabilities: null, note: null,
    } })),
    installCore,
    getOperation: vi.fn(async () => ({ operation: { id: "op-1", kind: "sources.core", state: "running" } })),
  } as unknown as ApiClient;
  render(<CorePanel api={api} meta={meta} instance={instance} onNotify={() => {}} />);
  return api;
}

describe("核心安装 Operation 状态与去重（mock，非真实后端）", () => {
  it("初始 queued 仍视为 active：禁止重复 install 与重新规划", async () => {
    const user = userEvent.setup();
    const installCore = vi.fn(async () => ({ operation: { id: "op-1", kind: "sources.core", state: "queued" } }));
    setup(installCore);
    await user.click(await screen.findByRole("button", { name: /生成安装计划/ }));
    await user.click(await screen.findByRole("button", { name: /下载并安装核心/ }));
    await waitFor(() => expect(installCore).toHaveBeenCalledTimes(1));
    // 冻结到 plan 的 source/gameVersion，而非当前可变选择器（默认 mojang）。
    const call = installCore.mock.calls[0] as unknown as [string, Record<string, unknown>] | undefined;
    expect(call?.[1]).toMatchObject({ source: "paper", gameVersion: "1.21.4" });
    expect(await screen.findByText(/等待准备核心/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /生成安装计划/ })).toBeDisabled();
    expect(screen.getByRole("button", { name: /安装中|操作进行中/ })).toBeDisabled();
    await user.click(screen.getByRole("button", { name: /生成安装计划/ }));
    expect(installCore).toHaveBeenCalledTimes(1);
  });

  it("keeps tracking the same core after 90 seconds and consumes the successful plan", async () => {
    const user = userEvent.setup();
    const job = { id: "op-1", kind: "core.install", state: "running", instanceId: instance.id };
    const installCore = vi.fn(async () => ({ operation: job }));
    const api = setup(installCore);
    await user.click(await screen.findByRole("button", { name: /生成安装计划/ }));
    const confirm = await screen.findByRole("button", { name: /下载并安装核心/ });
    vi.mocked(api.getOperation).mockResolvedValue({ operation: { ...job, progress: { phase: "download", bytes: 2097152 } } });
    vi.useFakeTimers();
    try {
      await act(async () => { fireEvent.click(confirm); });
      await act(async () => { await vi.advanceTimersByTimeAsync(95_000); });
      expect(screen.getByText(/2.0 MiB/)).toBeVisible();
      expect(confirm).toBeDisabled();
      vi.mocked(api.getOperation).mockResolvedValueOnce({ operation: { ...job, state: "succeeded" } });
      await act(async () => { await vi.advanceTimersByTimeAsync(750); });
      expect(screen.getByText("任务已完成")).toBeVisible();
      expect(confirm).toBeDisabled();
      expect(installCore).toHaveBeenCalledOnce();
    } finally { vi.useRealTimers(); }
  });

  it("POST 网络错误且无 opId → 未知提交，禁止重试/重新规划", async () => {
    const user = userEvent.setup();
    const installCore = vi.fn(async () => { throw new NetworkError("socket closed"); });
    setup(installCore);
    await user.click(await screen.findByRole("button", { name: /生成安装计划/ }));
    await user.click(await screen.findByRole("button", { name: /下载并安装核心/ }));
    expect((await screen.findAllByText(/提交结果未知/)).length).toBeGreaterThan(0);
    expect(screen.getByRole("button", { name: /生成安装计划/ })).toBeDisabled();
    expect(screen.getByRole("button", { name: /下载并安装核心/ })).toBeDisabled();
    await user.click(screen.getByRole("button", { name: /生成安装计划/ }));
    await user.click(screen.getByRole("button", { name: /下载并安装核心/ }));
    expect(installCore).toHaveBeenCalledTimes(1);
  });
});
