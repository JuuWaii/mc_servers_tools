import { act, fireEvent, render, screen, within } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { ApiClient } from "../../api/client";
import { ApiError, NetworkError } from "../../api/errors";
import { TransfersPage } from "./TransfersPage";
import type { SavedTransfer, TransferList } from "./types";

const example: SavedTransfer = {
  id: "01a2775d-7e26-7ea0-8f36-7de1455eff17", kind: "runtime.library.install", state: "succeeded",
  instanceName: null, instanceId: null, label: "Temurin 21", receivedBytes: 3 * 1024 ** 2,
  elapsedMs: 3400, createdAtMs: 10000, updatedAtMs: 13400, resumedBytes: 1024,
};
const second: SavedTransfer = { ...example, id: "01a2775d-7e26-7ea0-8f36-7de1455eff19",
  instanceName: "绿洲", instanceId: "a", kind: "components.install", state: "failed", label: undefined,
  receivedBytes: undefined, elapsedMs: undefined, resumedBytes: undefined };
const records = { enabled: true, items: [example, second] };

function mock(extra: Partial<TransferList> = {}) {
  const response: TransferList = { items: [], parallelism: 2, canConfigure: true, resumable: true,
    canManageHistory: true, ...extra };
  return {
    getTransfers: vi.fn().mockResolvedValue(response),
    getTransferHistory: vi.fn().mockResolvedValue(records),
    setTransferHistory: vi.fn().mockImplementation(async enabled => ({ enabled, items: [] })),
    clearTransferHistory: vi.fn().mockResolvedValue({ enabled: true, items: [] }),
    controlTransfer: vi.fn(), cancelOperation: vi.fn(), removeTransferPartial: vi.fn(),
  };
}
const page = (client: ReturnType<typeof mock>) => <TransfersPage api={client as unknown as ApiClient} />;
const button = (name: string) => screen.getByRole("button", { name });
async function click(name: string) {
  const target = await screen.findByRole("button", { name });
  await act(async () => { fireEvent.click(target); });
}

it("does not read saved history on page load or refresh, or offer it without both capabilities", async () => {
  const api = mock();
  const view = render(page(api));
  await screen.findByRole("button", { name: "保存的记录" });
  await click("刷新");
  expect(api.getTransferHistory).not.toHaveBeenCalled();
  for (const next of [mock({ canManageHistory: undefined }), mock({ canConfigure: false })]) {
    view.rerender(page(next));
    await screen.findByText("没有进行中的下载");
    expect(screen.queryByRole("button", { name: "保存的记录" })).toBeNull();
    expect(next.getTransferHistory).not.toHaveBeenCalled();
  }
});

it("enables only after a click and treats a saved receipt as a read-only result", async () => {
  const api = mock();
  api.getTransferHistory.mockResolvedValueOnce({ enabled: false, items: [] });
  render(page(api));
  await click("保存的记录");
  expect(api.setTransferHistory).not.toHaveBeenCalled();
  await click("开启保存");
  expect(api.setTransferHistory).toHaveBeenCalledExactlyOnceWith(true, expect.any(AbortSignal));
  expect(screen.getByText(/已开启保存/)).toBeVisible();
  await click("刷新记录");
  expect(screen.getByText("Temurin 21")).toBeVisible();
  expect(screen.getByText("续传时已有 1.0 KiB")).toBeVisible();
  expect(screen.getByText(/另有 1 项无统计/)).toBeVisible();
  expect(screen.queryByText("0 B")).toBeNull();
  const region = within(screen.getByRole("region", { name: "已保存的下载" }));
  expect(region.getAllByRole("article")).toHaveLength(2);
  expect(region.queryByRole("button", { name: /重试|暂停|继续|删除|取消/ })).toBeNull();
  expect(region.getByText("3 秒")).toBeVisible();
  fireEvent.change(region.getByLabelText("搜索下载记录"), { target: { value: "455eff19" } });
  expect(screen.queryByText("Temurin 21")).toBeNull();
  expect(screen.getByText("绿洲")).toBeVisible();
  fireEvent.change(region.getByLabelText("下载结果"), { target: { value: "succeeded" } });
  expect(screen.getByText("没有符合条件的记录。")).toBeVisible();
  await click("清除筛选");
  expect(region.getAllByRole("article")).toHaveLength(2);
  expect(api.getTransferHistory).toHaveBeenCalledTimes(2);
});

it("confirms clearing even while filtered, keeps opt-in and never deletes a task or a partial", async () => {
  const api = mock();
  render(page(api));
  await click("保存的记录");
  fireEvent.change(screen.getByLabelText("下载结果"), { target: { value: "failed" } });
  await click("清空记录");
  expect(button("取消")).toHaveFocus();
  expect(screen.getByText(/筛选后隐藏/)).toBeVisible();
  await click("取消");
  expect(api.clearTransferHistory).not.toHaveBeenCalled();
  await click("清空记录");
  await click("确认清空");
  expect(api.clearTransferHistory).toHaveBeenCalledExactlyOnceWith(expect.any(AbortSignal));
  expect(screen.queryByText("绿洲")).toBeNull();
  expect(button("停止保存")).toBeEnabled();
  for (const f of [api.controlTransfer, api.removeTransferPartial, api.cancelOperation, api.setTransferHistory]) {
    expect(f).not.toHaveBeenCalled();
  }
});

it("makes disabling and clearing a single confirmed change and ignores old, collapsed reads", async () => {
  const api = mock();
  let finish!: (snapshot: typeof records) => void;
  api.getTransferHistory.mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
  render(page(api));
  await click("保存的记录");
  const request = api.getTransferHistory.mock.calls[0]![0];
  await click("本次运行");
  expect(request.aborted).toBe(true);
  await click("保存的记录");
  await click("停止保存");
  expect(button("取消")).toHaveFocus();
  await click("停止并清空");
  expect(api.setTransferHistory).toHaveBeenCalledExactlyOnceWith(false, expect.any(AbortSignal));
  await act(async () => { finish(records); });
  expect(button("开启保存")).toBeVisible();
  expect(screen.queryByText("Temurin 21")).toBeNull();
  expect(api.clearTransferHistory).not.toHaveBeenCalled();
});

it("hides snapshots immediately upon client change or lost permission", async () => {
  const api = mock();
  const view = render(page(api));
  await click("保存的记录");
  expect(screen.getByText("绿洲")).toBeVisible();
  api.getTransferHistory.mockRejectedValueOnce(new ApiError({ status: 403, code: "FORBIDDEN", message: "/private/hidden" }));
  await click("刷新记录");
  expect(screen.getByRole("alert")).toHaveTextContent("本机");
  expect(screen.queryByText("绿洲")).toBeNull();
  expect(screen.queryByText(/private/)).toBeNull();
  await click("刷新记录");
  expect(screen.getByText("绿洲")).toBeVisible();
  view.rerender(page(mock({ canManageHistory: undefined })));
  expect(screen.queryByText("绿洲")).toBeNull();
  await screen.findByText("没有进行中的下载");
});

it("never treats malformed history as empty and only offers a fresh read after an uncertain mutation", async () => {
  const api = mock();
  api.getTransferHistory.mockResolvedValueOnce({ enabled: true, items: [{ ...example, updatedAtMs: 9e15 }] });
  api.clearTransferHistory.mockRejectedValueOnce(new Error("private detail"));
  render(page(api));
  await click("保存的记录");
  expect(screen.getByRole("alert")).toHaveTextContent("无法读取");
  expect(screen.queryByText("Temurin 21")).toBeNull();
  await click("刷新记录");
  await click("清空记录");
  await click("确认清空");
  expect(screen.getByRole("alert")).toHaveTextContent("未能确认");
  expect(screen.queryByText(/private/)).toBeNull();
  expect(screen.queryByRole("button", { name: "清空记录" })).toBeNull();
  await click("刷新记录");
  expect(api.clearTransferHistory).toHaveBeenCalledTimes(1);
});

it("uses the local same-origin client, no cache or redirects, and no automatic mutation retries", async () => {
  const fetchImpl = vi.fn().mockResolvedValueOnce(new Response(JSON.stringify(records)))
    .mockRejectedValue(new TypeError("offline"));
  const api = new ApiClient({ fetchImpl, tokenProvider: () => "fixture", retries: 2 });
  expect(await api.getTransferHistory()).toEqual(records);
  await expect(api.setTransferHistory(false)).rejects.toBeInstanceOf(NetworkError);
  await expect(api.clearTransferHistory()).rejects.toBeInstanceOf(NetworkError);
  expect(fetchImpl).toHaveBeenCalledTimes(3);
  for (const [path, method, body] of [["", "GET", undefined], ["", "PUT", '{"enabled":false}'], ["/clear", "POST", "{}"]]) {
    const call = fetchImpl.mock.calls.find(args => args[1].method === method)!;
    expect(call[0]).toBe("/api/v1/transfers/history" + path);
    expect(call[1]).toMatchObject({ cache: "no-store", mode: "same-origin", redirect: "error",
      headers: { Authorization: "Bearer fixture" } });
    expect(call[1].body).toBe(body);
  }
});
