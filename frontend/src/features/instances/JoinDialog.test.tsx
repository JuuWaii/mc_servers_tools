import { StrictMode } from "react";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ApiClient } from "../../api/client";
import { ApiError } from "../../api/errors";
import type { InstanceDetail, JoinStatus, Meta } from "../../api/types";
import { ConnectionLine } from "./InstanceOverview";
import { JoinDialog } from "./JoinDialog";

const instance = {
  state: "running", name: "PRIVATE", id: "never-share", mcVersion: "1.21.4", port: 55123, isolation: { pid: 545 },
  core: { type: "fabric", loaderVersion: "0.16.10" },
} as InstanceDetail;
const sample: JoinStatus = {
  status: "ready", listenerOwned: true, port: instance.port, gameVersion: "1.21.4",
  reportedVersion: "1.21.4", online: 0, max: 20, protocol: 769, sampledAtMs: Date.now(),
};
function open(checkJoin = vi.fn().mockResolvedValue(sample), close = vi.fn(), logs = vi.fn()) {
  const api = { checkJoin } as unknown as ApiClient;
  const view = render(<StrictMode><JoinDialog api={api} instance={instance} close={close} logs={logs} /></StrictMode>);
  return { ...view, close, logs, checkJoin };
}

afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

describe("本机进服检查", () => {
  it("never auto-probes or offers a game handshake to remote and legacy sessions", async () => {
    const checkJoin = vi.fn().mockResolvedValue(sample);
    const api = { checkJoin } as unknown as ApiClient;
    const line = (local: boolean, enabled?: boolean) => <ConnectionLine api={api} instance={instance}
      meta={{ localSession: local, capabilities: { joinCheck: enabled } } as Meta} copy={vi.fn()} />;
    const { rerender } = render(line(false, true));
    expect(screen.queryByText("进服检查")).toBeNull();
    rerender(line(true));
    expect(screen.queryByText("进服检查")).toBeNull();
    rerender(line(true, true));
    expect(checkJoin).not.toHaveBeenCalled();
    const button = screen.getByText("进服检查");
    await userEvent.click(button);
    expect(await screen.findByText("游戏已响应")).toBeVisible();
    expect(checkJoin).toHaveBeenCalledTimes(1);
    await userEvent.keyboard("{Escape}");
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(button).toHaveFocus();
  });

  it("only copies an explicit game invitation, never local details or a control URL", async () => {
    const user = userEvent.setup();
    const { checkJoin } = open();
    expect(await screen.findByText("在线 0 / 20")).toBeVisible();
    await user.click(screen.getByText("复制本机地址"));
    expect(await navigator.clipboard.readText()).toBe("127.0.0.1:55123");
    await user.click(screen.getByText(/邀请朋友/));
    const input = screen.getByLabelText("朋友使用的游戏地址");
    fireEvent.change(input, { target: { value: "https://console.example.org/pair/SECRET" } });
    expect(screen.queryByText("复制邀请文字")).toBeNull();
    fireEvent.change(input, { target: { value: "play.example.org:25588" } });
    await user.click(screen.getByText("复制邀请文字"));
    const text = await navigator.clipboard.readText();
    expect(text).toContain("play.example.org:25588");
    expect(text).toContain("Java 版 1.21.4 · Fabric 0.16.10");
    expect(text).not.toMatch(/SECRET|127\.0\.0|55123|PRIVATE|never-share|https?:|在线/);
    expect(checkJoin).toHaveBeenCalledTimes(1);
    vi.spyOn(navigator.clipboard, "writeText").mockRejectedValueOnce(new Error("private"));
    await user.click(screen.getByText("复制邀请文字"));
    expect(await screen.findByLabelText("邀请文字")).toHaveValue(text);
    expect(screen.queryByText(/private/)).toBeNull();
  });

  it.each([
    ["starting", "服务器仍在启动"], ["stopping", "服务器正在停止"], ["stopped", "服务器已停止"],
    ["unowned", "无法确认游戏端口归属"], ["unresponsive", "游戏端口暂未返回状态"],
    ["version-mismatch", "游戏版本与配置不一致"], ["disabled", "已监听，状态查询已关闭"],
  ])("explains %s without claiming a successful join", async (status, title) => {
    const { close, logs } = open(vi.fn().mockResolvedValue({ ...sample, status, reportedVersion: status === "version-mismatch" ? "1.20.4" : null, online: null, max: null }));
    const dialog = within(screen.getByRole("dialog"));
    expect(await dialog.findByText(title!)).toBeVisible();
    expect(dialog.queryByText("游戏已响应")).toBeNull();
    expect(dialog.queryByText(/在线/)).toBeNull();
    expect(dialog.queryByText(/邀请朋友/)).toBeNull();
    await userEvent.click(dialog.getByText("查看启动日志"));
    expect(close).toHaveBeenCalledOnce();
    expect(logs).toHaveBeenCalledOnce();
  });

  it("rejects mismatched samples and rechecks without replaying a retryable error", async () => {
    const check = vi.fn().mockResolvedValueOnce({ ...sample, port: 25565 })
      .mockRejectedValueOnce(new ApiError({ status: 429, code: "JOIN_CHECK_BUSY", message: "SECRET" }))
      .mockResolvedValueOnce({ ...sample, listenerOwned: false }).mockResolvedValueOnce(sample);
    open(check);
    await screen.findByText(/检查结果与当前实例不符/);
    await userEvent.click(screen.getByText("重新检查"));
    await screen.findByText(/检查过于频繁/);
    expect(screen.queryByText(/SECRET/)).toBeNull();
    await userEvent.click(screen.getByText("重新检查"));
    await screen.findByText(/检查结果与当前实例不符/);
    await userEvent.click(screen.getByText("重新检查"));
    await screen.findByText("游戏已响应");
    expect(check).toHaveBeenCalledTimes(4);
  });

  it("expires the sample and clears active sharing without repeating network requests", async () => {
    vi.useFakeTimers();
    const { checkJoin } = open();
    await act(() => vi.advanceTimersByTimeAsync(10));
    expect(screen.getByText("游戏已响应")).toBeVisible();
    fireEvent.click(screen.getByText(/邀请朋友/));
    const input = screen.getByLabelText("朋友使用的游戏地址");
    fireEvent.change(input, { target: { value: "play.example.org" } });
    expect(screen.getByText("复制邀请文字")).toBeVisible();
    await act(() => vi.advanceTimersByTimeAsync(60_000));
    expect(screen.getByText("检查结果已过期")).toBeVisible();
    expect(screen.queryByText("复制本机地址")).toBeNull();
    expect(screen.queryByText("复制邀请文字")).toBeNull();
    expect(checkJoin).toHaveBeenCalledOnce();
    fireEvent.click(screen.getByText("重新检查"));
    await act(() => vi.advanceTimersByTimeAsync(10));
    expect(screen.getByText("复制邀请文字")).toBeVisible();
    expect(input).toHaveValue("play.example.org");
  });

  it("distinguishes an inconclusive version and a reported player limit", async () => {
    open(vi.fn()
      .mockResolvedValueOnce({ ...sample, reportedVersion: "1.21.1", protocol: null })
      .mockResolvedValueOnce({ ...sample, online: 20, max: 20, reportedVersion: null }));
    expect(await screen.findByText("游戏已响应，版本待核对")).toBeVisible();
    expect(screen.queryByText(/邀请朋友/)).toBeNull();
    await userEvent.click(screen.getByText("重新检查"));
    expect(await screen.findByText("游戏已响应，人数已达上限")).toBeVisible();
    expect(screen.getByText(/邀请使用实例配置中的版本/)).toBeVisible();
  });

  it("aborts on close, with no retries, followed redirects, request body or query", async () => {
    const check = vi.fn().mockReturnValue(new Promise(() => {}));
    const view = open(check);
    await waitFor(() => expect(check).toHaveBeenCalledOnce());
    view.unmount();
    expect(check.mock.calls[0]![1].aborted).toBe(true);
    const fetchImpl = vi.fn().mockRejectedValue(new TypeError());
    const client = new ApiClient({ fetchImpl, retries: 3, retryDelayMs: 0 });
    await expect(client.checkJoin("one/two", new AbortController().signal)).rejects.toThrow();
    expect(fetchImpl).toHaveBeenCalledOnce();
    expect(fetchImpl.mock.calls[0]![0]).toBe("/api/v1/instances/one%2Ftwo/join-check");
    expect(fetchImpl.mock.calls[0]![1]).toMatchObject({ method: "GET", cache: "no-store", redirect: "error", mode: "same-origin" });
    expect(fetchImpl.mock.calls[0]![1].body).toBeUndefined();
  });
});
