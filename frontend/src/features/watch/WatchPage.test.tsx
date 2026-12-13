import { act, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import type { WatchReply } from "../../api/watch";
import { WatchPage } from "./WatchPage";

class TestWorker {
  static latest: TestWorker;
  constructor() { TestWorker.latest = this; }
  terminate = vi.fn();
  postMessage = vi.fn();
  onmessage?: (event: { data: WatchReply }) => void;
  reply(data: WatchReply) { act(() => this.onmessage?.({ data })); }
}
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function visit() {
  vi.stubGlobal("Worker", TestWorker);
  const view = render(<WatchPage />);
  fireEvent.change(screen.getByLabelText("一次性邀请码"), { target: { value: "0123-4567-89ab-cdef" } });
  fireEvent.click(screen.getByText("进入看板"));
  const worker = TestWorker.latest;
  expect(worker.postMessage).toHaveBeenCalledWith({ kind: "redeem", code: "0123456789ABCDEF" });
  const snapshot = { sampledAtMs: Date.now(), expiresAtMs: Date.now() + 60000,
    items: [{ name: "蓝海", mcVersion: "1.21", core: "paper", state: "running" as const,
      playersOnline: 0, playersMax: null, uptimeSeconds: 41, tps: null }] };
  worker.reply({ kind: "started", expiresAtMs: snapshot.expiresAtMs });
  worker.reply({ kind: "snapshot", snapshot });
  expect(screen.getByText("蓝海")).toBeVisible();
  expect(screen.getByText("0")).toBeVisible();
  return { view, worker, snapshot };
}

it("断网标明上次同步，隐藏清屏，恢复等待新数据，撤销后旧消息无法回填", () => {
  const { worker, snapshot } = visit();
  worker.reply({ kind: "offline", retrySeconds: 20 });
  expect(screen.getByRole("alert")).toHaveTextContent("保留上次同步结果");
  expect(screen.getByText("蓝海")).toBeVisible();
  const hidden = vi.spyOn(document, "hidden", "get").mockReturnValue(true);
  fireEvent(document, new Event("visibilitychange"));
  expect(worker.postMessage).toHaveBeenLastCalledWith({ kind: "pause" });
  expect(screen.queryByText("蓝海")).toBeNull();
  expect(screen.queryByRole("timer")).toBeNull();
  hidden.mockReturnValue(false);
  fireEvent(document, new Event("visibilitychange"));
  expect(worker.postMessage).toHaveBeenLastCalledWith({ kind: "resume" });
  expect(screen.queryByText("蓝海")).toBeNull();
  worker.reply({ kind: "ended", reason: "denied" });
  worker.reply({ kind: "snapshot", snapshot });
  expect(screen.queryByText("蓝海")).toBeNull();
  expect(screen.getByLabelText("一次性邀请码")).toHaveFocus();
  expect(worker.terminate).toHaveBeenCalledOnce();
});

it.each(["manual", "pagehide", "unmount", "expiry"])("离开或过期销毁凭据所在的 Worker 并移除状态 %s", mode => {
  vi.useFakeTimers();
  const { view, worker } = visit();
  if (mode === "manual") fireEvent.click(screen.getByText("退出看板"));
  if (mode === "pagehide") fireEvent(window, new Event("pagehide"));
  if (mode === "unmount") view.unmount();
  if (mode === "expiry") act(() => vi.advanceTimersByTime(60000));
  expect(worker.terminate).toHaveBeenCalledOnce();
  expect(screen.queryByText("蓝海")).toBeNull();
  if (mode !== "unmount") expect(screen.getByLabelText("一次性邀请码")).toHaveValue("");
});
