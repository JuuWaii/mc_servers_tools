import { act, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { ApiClient } from "../../api/client";
import { NetworkError } from "../../api/errors";
import { TransfersPage } from "./TransfersPage";
import type { TransferList } from "./types";

const overnight = { start: "23:00", end: "07:30", limitKiBps: 1536 };
const response = (values: Partial<TransferList> = {}): TransferList => ({
  items: [], parallelism: 2, resumable: true, canConfigure: true,
  gameLimitKiBps: 0, limitKiBps: 0, dailyLimit: null, serverTime: "02:25", serverTimeZone: "Asia/Shanghai",
  effectiveLimitKiBps: 0, limitReason: "disabled", dailyLimitActive: false, ...values,
});
function setup(settings: Partial<TransferList> = {}) {
  const client = {
    getTransfers: vi.fn().mockResolvedValue(response(settings)),
    setDailyTransferLimit: vi.fn().mockResolvedValue({}),
  };
  render(<TransfersPage api={client as unknown as ApiClient} />);
  return client;
}
const button = (name: string) => screen.getByRole("button", { name });
const change = (label: string, value: string) => fireEvent.change(screen.getByLabelText(label), { target: { value } });
const click = (name: string) => act(async () => { fireEvent.click(button(name)); });
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

it.each([{ dailyLimit: undefined }, { canConfigure: false }, { resumable: false }])(
  "hides the schedule when the server or scope cannot edit it %o", async extra => {
    setup(extra);
    await screen.findByText("没有进行中的下载");
    expect(screen.queryByRole("button", { name: /时段限速/ })).toBeNull();
    expect(screen.queryByText(/Asia/)).toBeNull();
  });

it("validates overnight ranges and units in server time, keeps drafts while polling and submits once", async () => {
  vi.useFakeTimers();
  const api = setup();
  await act(async () => {});
  await click("时段限速 · 关闭");
  expect(screen.getByText(/02:25 · Asia\/Shanghai/)).toBeVisible();
  expect(screen.getByLabelText("开始")).toHaveFocus();
  change("开始", "23:00");
  expect(button("保存时段")).toBeDisabled();
  expect(screen.getByRole("alert")).toHaveTextContent("不能相同");
  change("结束", "07:30");
  change("合计上限", "0.0001");
  expect(button("保存时段")).toBeDisabled();
  change("合计上限", "1.5");
  expect(screen.getByText(/23:00 至次日 07:30/)).toBeVisible();
  api.getTransfers.mockResolvedValue(response({ serverTime: "02:26" }));
  await act(async () => { await vi.advanceTimersByTimeAsync(5000); });
  expect(screen.getByText(/02:26 · Asia\/Shanghai/)).toBeVisible();
  expect(screen.getByLabelText("合计上限")).toHaveValue("1.5");
  api.getTransfers.mockResolvedValue(response({ dailyLimit: overnight, effectiveLimitKiBps: 1536, dailyLimitActive: true, limitReason: "daily" }));
  await click("保存时段");
  expect(api.setDailyTransferLimit).toHaveBeenCalledExactlyOnceWith(overnight);
  expect(button("时段限速 · 时段内")).toHaveFocus();
  expect(screen.getByText("当前总上限 · 1536 KiB/s")).toBeVisible();
  expect(screen.getByText("正在使用时段限速")).toBeVisible();
  await click("时段限速 · 时段内");
  api.getTransfers.mockResolvedValue(response());
  await click("关闭时段限速");
  expect(api.setDailyTransferLimit).toHaveBeenLastCalledWith(null);
  expect(button("时段限速 · 关闭")).toBeVisible();
});

it("distinguishes the daily window from a lower game cap and avoids stale writes", async () => {
  const api = setup({ dailyLimit: overnight, dailyLimitActive: true, gameLimitKiBps: 512,
    limitReason: "game", effectiveLimitKiBps: 512 });
  await screen.findByText("当前总上限 · 512 KiB/s");
  expect(screen.getByText(/当前在限速时段内/)).toBeVisible();
  await click("时段限速 · 时段内");
  change("合计上限", "2048");
  api.getTransfers.mockResolvedValue(response({ dailyLimit: { ...overnight, end: "10:00" } }));
  await click("刷新");
  expect(screen.getByRole("alert")).toHaveTextContent("其他会话");
  fireEvent.submit(screen.getByRole("form", { name: "每日限速时段" }));
  expect(api.setDailyTransferLimit).not.toHaveBeenCalled();
  await click("读取新设置");
  expect(screen.getByLabelText("结束")).toHaveValue("10:00");
  fireEvent.keyDown(screen.getByLabelText("开始"), { key: "Escape" });
  expect(screen.queryByLabelText("结束")).toBeNull();
  expect(button("时段限速 · 已设定")).toHaveFocus();
});

it("retains edits on failure, drops them on revoked permissions, and never resubmits in the background", async () => {
  const api = setup();
  await screen.findByText("没有进行中的下载");
  await click("时段限速 · 关闭");
  api.setDailyTransferLimit.mockRejectedValueOnce(new NetworkError("offline"));
  change("合计上限", "16");
  await click("保存时段");
  expect(screen.getByRole("alert")).toHaveTextContent("未能确认设置");
  expect(screen.getByLabelText("合计上限")).toHaveValue("16");
  api.getTransfers.mockResolvedValue(response({ canConfigure: false, dailyLimit: undefined }));
  await click("刷新");
  expect(screen.queryByLabelText("开始")).toBeNull();
  expect(api.setDailyTransferLimit).toHaveBeenCalledTimes(1);
});

it("sends exactly one same-origin write for each explicit action even on network loss", async () => {
  const fetchImpl = vi.fn().mockRejectedValue(new TypeError("network"));
  const api = new ApiClient({ fetchImpl, retries: 2 });
  await expect(api.setDailyTransferLimit(overnight)).rejects.toBeInstanceOf(NetworkError);
  await expect(api.setDailyTransferLimit(null)).rejects.toBeInstanceOf(NetworkError);
  expect(fetchImpl).toHaveBeenCalledTimes(2);
  for (const [i, [url, args]] of fetchImpl.mock.calls.entries()) {
    expect(url).toBe("/api/v1/transfers/preferences");
    expect(args).toMatchObject({ method: "PUT", body: JSON.stringify({ dailyLimit: i ? null : overnight }),
      mode: "same-origin", redirect: "error", cache: "no-store" });
  }
});
