import { act, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { ApiClient } from "../../api/client";
import { ApiError, NetworkError } from "../../api/errors";
import { TransfersPage } from "./TransfersPage";
import type { PartialItem, PartialList, ResumePlan, Transfer, TransferList } from "./types";

const mb = 1024 ** 2;
const identity = (n: number) => String(n).repeat(64);
const btn = (name: string) => screen.getByRole("button", { name });
const dialog = () => within(screen.getByRole("dialog"));
const advance = (ms = 0) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
const active = { id: "task", kind: "core.install", state: "downloading", createdAtMs: 10, speed: 230, bytes: 100 } as Transfer;
const accepted = { operation: { id: "ok" } };
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

function fixture(count = 2, availableBytes?: number) {
  const at = Date.now() - 120000;
  const items: PartialItem[] = Array.from({ length: count }, (_, i) => ({
    id: identity(i + 1), label: i === 0 ? "Temurin 21" : "Paper 1.21." + i,
    resumeKind: i ? "core" : "java", kind: i ? "core.library.download" : "runtime.library.install",
    lastWriteMs: at - 1000, expiresAtMs: at + 40000, bytes: mb, total: 8 * mb,
  }));
  function plan(key: string): ResumePlan {
    const n = Number(key[0]);
    const common = { bytes: mb, total: 8 * mb, expiresAtMs: at + 24000, algorithm: "sha256" as const,
      id: key, fingerprint: "receipt-" + n, digest: "d".repeat(64) };
    return n === 1 ? { ...common, kind: "java", java: { major: 21, architecture: "arm64", version: "21.0.7+6" } }
      : { ...common, kind: "core", core: { source: "paper", gameVersion: "1.21." + (n - 1), build: "232" } };
  }
  const queue: TransferList = { canManagePartials: true, canConfigure: true, resumable: true, parallelism: 2, items: [] };
  const snapshot: PartialList = { sampledAtMs: at, availableBytes,
    items: [...items, { ...items[0]!, id: identity(9), label: "只读旧断点", resumeKind: undefined }] };
  const client = {
    getTransfers: vi.fn(async () => queue),
    getOperation: vi.fn(async (id: string, _signal: AbortSignal) => ({ operation: { id, state: "succeeded" } })),
    getTransferPartials: vi.fn(async () => snapshot),
    planTransferPartial: vi.fn(async (key: string, _signal: AbortSignal) => ({ plan: plan(key) })),
    resumeTransferPartial: vi.fn(async (_key: string, _receipt: string, _signal: AbortSignal) => accepted),
    removeTransferPartial: vi.fn(),
  };
  const page = <TransfersPage api={client as unknown as ApiClient} />;
  return { client, page, plan, queue, snapshot };
}

async function start(count = 2, availableBytes?: number) {
  vi.useFakeTimers();
  const subject = fixture(count, availableBytes);
  const view = render(subject.page);
  await advance();
  fireEvent.click(btn("查看断点"));
  fireEvent.click(btn("批量续传…"));
  return { ...subject, view };
}
async function checkAll() {
  fireEvent.click(btn("全选"));
  fireEvent.click(btn("核对所选版本"));
  await advance();
}

it("只有一份可直接续传时仍使用原来的确认框", async () => {
  vi.useFakeTimers();
  render(fixture(1).page);
  await advance();
  fireEvent.click(btn("查看断点"));
  expect(btn("继续下载…")).toBeEnabled();
  expect(screen.queryByText("批量续传…")).toBeNull();
});

it("勾选后才联网，分开核对和确认，按列表顺序逐份提交，避免重复点击", async () => {
  const { client } = await start();
  expect(dialog().getAllByRole("checkbox")).toHaveLength(2);
  expect(btn("核对所选版本")).toBeDisabled();
  expect(client.planTransferPartial).not.toHaveBeenCalled();
  await checkAll();
  expect(client.planTransferPartial).toHaveBeenCalledTimes(2);
  expect(client.resumeTransferPartial).not.toHaveBeenCalled();
  expect(screen.getByRole("dialog")).toHaveTextContent("21.0.7+6 · arm64");
  expect(screen.getByRole("dialog")).toHaveTextContent("Minecraft 1.21.1 · 构建 232");
  expect(document.body.innerHTML).not.toContain("receipt-");
  let release!: () => void;
  client.resumeTransferPartial.mockImplementationOnce(() => new Promise(resolve => { release = () => resolve(accepted); }));
  const confirm = btn("确认续传 2 份");
  fireEvent.click(confirm);
  fireEvent.click(confirm);
  expect(client.resumeTransferPartial).toHaveBeenCalledExactlyOnceWith(identity(1), "receipt-1", expect.any(AbortSignal));
  await act(async () => release());
  expect(client.resumeTransferPartial).toHaveBeenNthCalledWith(2, identity(2), "receipt-2", expect.any(AbortSignal));
  expect(screen.getByRole("dialog")).toHaveTextContent("已提交 2 / 2 份");
  fireEvent.click(btn("完成"));
  await advance();
  expect(client.getTransferPartials).toHaveBeenCalledTimes(2);
  expect(btn("收起断点")).toHaveFocus();
  expect(client.removeTransferPartial).not.toHaveBeenCalled();
});

it("最多选六份，最多同时核对两份，取消中止未完成的核对", async () => {
  const { client } = await start(7);
  client.planTransferPartial.mockReturnValue(new Promise(() => {}));
  fireEvent.click(btn("选前 6 份"));
  expect(dialog().getAllByRole("checkbox", { checked: true })).toHaveLength(6);
  expect(dialog().getAllByRole("checkbox")[6]).toBeDisabled();
  fireEvent.click(btn("核对所选版本"));
  await advance();
  expect(client.planTransferPartial).toHaveBeenCalledTimes(2);
  fireEvent.click(btn("取消"));
  expect(client.planTransferPartial.mock.calls.every(([, signal]) => signal.aborted)).toBe(true);
  expect(client.resumeTransferPartial).not.toHaveBeenCalled();
  expect(btn("批量续传…")).toHaveFocus();
});

it("逐项空间足够且总量超出时提示缺口，取消一项后允许核对", async () => {
  const { client } = await start(2, 12 * mb);
  fireEvent.click(btn("全选"));
  expect(dialog().getByRole("alert")).toHaveTextContent("还差 2.0 MiB");
  expect(btn("核对所选版本")).toBeDisabled();
  fireEvent.click(dialog().getAllByRole("checkbox")[1]!);
  fireEvent.click(btn("核对所选版本"));
  await advance();
  expect(client.planTransferPartial).toHaveBeenCalledOnce();
  expect(btn("确认续传 1 份")).toBeEnabled();
});

it("版本漂移或临时查询失败仅排除对应项，可重新勾选并明确确认剩余版本", async () => {
  const { client, plan } = await start(4);
  client.planTransferPartial.mockResolvedValueOnce({ plan: { ...plan(identity(1)), total: mb } })
    .mockRejectedValueOnce(new ApiError({ status: 502, code: "RESUME_LOOKUP_FAILED", message: "/private/source" }));
  await checkAll();
  expect(dialog().getByRole("alert")).toHaveTextContent("已排除");
  expect(document.body.innerHTML).not.toContain("/private");
  expect(dialog().getAllByRole("checkbox")).toHaveLength(2);
  fireEvent.click(dialog().getAllByRole("checkbox")[0]!);
  fireEvent.click(btn("确认续传 1 份"));
  await advance();
  expect(client.resumeTransferPartial).toHaveBeenCalledExactlyOnceWith(identity(4), "receipt-4", expect.any(AbortSignal));
});

it("只重查临时失败项，记住取消的选择，新通过的版本由使用者勾选后提交", async () => {
  const { client, plan } = await start(4);
  client.planTransferPartial
    .mockRejectedValueOnce(new ApiError({ status: 502, code: "RESUME_LOOKUP_FAILED", message: "/private/lookup" }))
    .mockResolvedValueOnce({ plan: { ...plan(identity(2)), bytes: 102 } });
  await checkAll();
  expect(dialog().getAllByRole("checkbox")).toHaveLength(2);
  fireEvent.click(dialog().getAllByRole("checkbox")[0]!);
  let resolve!: () => void;
  client.planTransferPartial.mockImplementationOnce(id => new Promise(done => { resolve = () => done({ plan: plan(id) }); }));
  const retry = btn("重查暂时失败的 1 份");
  fireEvent.click(retry);
  fireEvent.click(retry);
  expect(dialog().getByRole("status")).toHaveTextContent("已重查 0 / 1 份");
  expect(screen.queryByText(/确认续传 \d/)).toBeNull();
  expect(client.planTransferPartial.mock.calls.map(([id]) => id)).toEqual([1, 2, 3, 4, 1].map(identity));
  await act(async () => resolve());
  expect(dialog().getByText("重查通过 · 核对后可勾选")).toBeVisible();
  expect(dialog().getByRole("alert")).toHaveTextContent("已排除 1 份");
  expect(dialog().getAllByRole("checkbox").map(box => (box as HTMLInputElement).checked)).toEqual([false, false, true]);
  expect(dialog().getByText(/版本或进度不匹配/)).toBeVisible();
  expect(screen.queryByText(/重查暂时失败/)).toBeNull();
  expect(document.body.innerHTML).not.toContain("/private");
  expect(client.resumeTransferPartial).not.toHaveBeenCalled();
  fireEvent.click(dialog().getAllByRole("checkbox")[0]!);
  fireEvent.click(btn("确认续传 2 份"));
  await advance();
  expect(client.resumeTransferPartial.mock.calls.map(([id]) => id)).toEqual([1, 4].map(identity));
});

it("全部查询断网时仍可重查，逐轮恢复不丢用户选择，始终等待明确确认", async () => {
  const { client, plan } = await start();
  const offline = new NetworkError("/private/offline");
  client.planTransferPartial.mockRejectedValue(offline);
  await checkAll();
  expect(dialog().queryByRole("checkbox")).toBeNull();
  expect(dialog().getByRole("alert")).toHaveTextContent("已排除 2 份");
  expect(client.planTransferPartial).toHaveBeenCalledTimes(2);
  client.planTransferPartial.mockResolvedValueOnce({ plan: plan(identity(1)) });
  fireEvent.click(btn("重查暂时失败的 2 份"));
  await advance();
  expect(btn("确认续传 0 份")).toBeDisabled();
  fireEvent.click(dialog().getByRole("checkbox"));
  client.planTransferPartial.mockResolvedValueOnce({ plan: plan(identity(2)) });
  fireEvent.click(btn("重查暂时失败的 1 份"));
  await advance();
  expect(btn("确认续传 1 份")).toBeEnabled();
  expect(dialog().getByText("重查通过 · 已勾选")).toBeVisible();
  expect(dialog().getByText("重查通过 · 核对后可勾选")).toBeVisible();
  expect(client.planTransferPartial.mock.calls.map(([id]) => id)).toEqual([1, 2, 1, 2, 2].map(identity));
  expect(client.resumeTransferPartial).not.toHaveBeenCalled();
  fireEvent.click(btn("重选"));
  fireEvent.click(btn("核对所选版本"));
  await advance();
  expect(dialog().queryByText(/重查通过/)).toBeNull();
  expect(client.resumeTransferPartial).not.toHaveBeenCalled();
  expect(document.body.innerHTML).not.toContain("/private");
});

it.each(["rate", "changed", "denied", "expired"])("重查得到 %s 后不重复查询或自动提交", async reason => {
  const { client, plan, snapshot } = await start();
  client.planTransferPartial.mockRejectedValueOnce(new NetworkError("offline"));
  await checkAll();
  if (reason === "rate" || reason === "denied") {
    client.planTransferPartial.mockRejectedValueOnce(new ApiError({
      status: reason === "rate" ? 429 : 403, code: reason === "rate" ? "RATE_LIMITED" : "FORBIDDEN", message: "private",
    }));
  } else {
    const replacement = plan(identity(1));
    client.planTransferPartial.mockResolvedValueOnce({ plan: reason === "changed"
      ? { ...replacement, bytes: 100 } : { ...replacement, expiresAtMs: snapshot.sampledAtMs - 1 } });
  }
  fireEvent.click(btn("重查暂时失败的 1 份"));
  await advance();
  expect(screen.queryByText(/重查暂时失败/)).toBeNull();
  if (reason === "denied" || reason === "expired") expect(screen.queryByRole("dialog")).toBeNull();
  else expect(dialog().getAllByRole("checkbox")).toHaveLength(1);
  expect(client.planTransferPartial).toHaveBeenCalledTimes(3);
  expect(client.resumeTransferPartial).not.toHaveBeenCalled();
});

it.each(["close", "hidden", "time", "job", "session", "permission"])("重查中途 %s 时丢弃迟到的版本结果", async reason => {
  const { client, queue, view, plan } = await start();
  client.planTransferPartial.mockRejectedValueOnce(new NetworkError("offline"));
  await checkAll();
  let resolve!: () => void;
  client.planTransferPartial.mockImplementationOnce(id => new Promise(done => { resolve = () => done({ plan: plan(id) }); }));
  fireEvent.click(btn("重查暂时失败的 1 份"));
  const signal = client.planTransferPartial.mock.calls[2]![1];
  if (reason === "close") fireEvent.click(btn("取消"));
  else if (reason === "time") await advance(24000);
  else if (reason === "session") view.rerender(fixture().page);
  else if (reason === "hidden") {
    vi.spyOn(document, "hidden", "get").mockReturnValue(true);
    fireEvent(document, new Event("visibilitychange"));
  } else {
    client.getTransfers.mockResolvedValue(reason === "job" ? { ...queue, items: [active] } : { ...queue, canManagePartials: false });
    await advance(5000);
  }
  expect(signal.aborted).toBe(true);
  await act(async () => resolve());
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(client.planTransferPartial).toHaveBeenCalledTimes(3);
  expect(client.resumeTransferPartial).not.toHaveBeenCalled();
});

it("确认阶段发生排队变化仍会按已核对清单继续，409 不重放，丢失回执则停止", async () => {
  const { client, queue } = await start(4);
  await checkAll();
  let release!: () => void;
  client.resumeTransferPartial.mockImplementationOnce(() => new Promise(resolve => { release = () => resolve(accepted); }))
    .mockRejectedValueOnce(new ApiError({ status: 409, code: "CONFLICT", message: "/private/conflict" }))
    .mockRejectedValueOnce(new ApiError({ status: 502, code: "GATEWAY", message: "/private/timeout" }));
  fireEvent.click(btn("确认续传 4 份"));
  client.getTransfers.mockResolvedValue({ ...queue, items: [active] });
  await advance(5000);
  await act(async () => release());
  expect(client.resumeTransferPartial).toHaveBeenCalledTimes(3);
  expect(dialog().getByRole("alert")).toHaveTextContent("请先查看队列");
  expect(screen.getByRole("dialog")).toHaveTextContent("已提交 1 / 4 份");
  expect(document.body.innerHTML).not.toContain("/private");
  expect(client.removeTransferPartial).not.toHaveBeenCalled();
});

it.each(["hidden", "close", "session", "permission"])("提交中途 %s 时终止等待且不再提交余项", async reason => {
  const { client, queue, view } = await start(3);
  await checkAll();
  let release!: () => void;
  client.resumeTransferPartial.mockImplementationOnce(() => new Promise(resolve => { release = () => resolve(accepted); }));
  fireEvent.click(btn("确认续传 3 份"));
  const signal = client.resumeTransferPartial.mock.calls[0]![2];
  if (reason === "hidden") {
    vi.spyOn(document, "hidden", "get").mockReturnValue(true);
    fireEvent(document, new Event("visibilitychange"));
  } else if (reason === "close") {
    fireEvent.click(btn("停止后续提交"));
  } else if (reason === "permission") {
    client.getTransfers.mockResolvedValue({ ...queue, canManagePartials: false });
    await advance(5000);
  } else {
    view.rerender(fixture().page);
  }
  expect(signal.aborted).toBe(true);
  await act(async () => release());
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(client.resumeTransferPartial).toHaveBeenCalledOnce();
});

it.each(["time", "jobs", "visibility"])("确认前因 %s 导致旧列表失效时撤掉核对内容", async reason => {
  const { client, queue } = await start();
  await checkAll();
  if (reason === "time") await advance(24000);
  else if (reason === "jobs") {
    client.getTransfers.mockResolvedValue({ ...queue, items: [active] });
    await advance(5000);
  } else {
    vi.spyOn(document, "hidden", "get").mockReturnValue(true);
    fireEvent(document, new Event("visibilitychange"));
  }
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(client.resumeTransferPartial).not.toHaveBeenCalled();
});

it("查到相同核对凭据时丢弃整批，不可串用版本", async () => {
  const { client, plan } = await start();
  client.planTransferPartial.mockImplementation(async key => ({ plan: { ...plan(key), fingerprint: "duplicate" } }));
  await checkAll();
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(screen.getByText(/核对结果不可用/)).toBeVisible();
  expect(client.resumeTransferPartial).not.toHaveBeenCalled();
});

it("有一份提示会话失效时不继续提交，也不暴露接口内部消息", async () => {
  const { client } = await start(3);
  client.resumeTransferPartial.mockRejectedValueOnce(new ApiError({ status: 403, code: "FORBIDDEN", message: "/private/instance" }));
  await checkAll();
  fireEvent.click(btn("确认续传 3 份"));
  await advance();
  expect(client.resumeTransferPartial).toHaveBeenCalledTimes(1);
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(screen.getByText(/提交已中止/)).toBeVisible();
  expect(document.body.innerHTML).not.toContain("/private");
});

it("取消后重选重新获取版本凭据，不复用上一次的确认", async () => {
  const { client, plan } = await start();
  await checkAll();
  fireEvent.click(btn("重选"));
  client.planTransferPartial.mockImplementation(async key => ({ plan: { ...plan(key), fingerprint: "new-" + key } }));
  fireEvent.click(btn("核对所选版本"));
  await advance();
  expect(client.planTransferPartial).toHaveBeenCalledTimes(4);
  fireEvent.click(btn("确认续传 2 份"));
  await advance();
  expect(client.resumeTransferPartial.mock.calls.map(([, token]) => token)).toEqual(["new-" + identity(1), "new-" + identity(2)]);
});

it("同库依次推进，收起进度后可操作队列，活跃任务不额外轮询", async () => {
  const { client, queue } = await start(4);
  await checkAll();
  client.resumeTransferPartial.mockImplementation(async id => ({ operation: { id } }));
  fireEvent.click(btn("确认续传 4 份"));
  await advance();
  expect(client.resumeTransferPartial.mock.calls.map(([key]) => key)).toEqual([identity(1), identity(2)]);
  fireEvent.click(btn("收起进度"));
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(screen.getByText(/正在按资源库依次提交/)).toBeVisible();
  client.getOperation.mockImplementation(async id => ({ operation: { id, state: "running" } }));
  client.getTransfers.mockResolvedValue({ ...queue, items: [{ ...active, id: identity(2) }] });
  await advance(5200);
  const requests = client.getOperation.mock.calls.length;
  expect(requests).toBeGreaterThan(0);
  await advance(3200);
  expect(client.getOperation).toHaveBeenCalledTimes(requests);
  expect(client.resumeTransferPartial).toHaveBeenCalledTimes(2);
  client.getOperation.mockImplementation(async id => ({ operation: { id, state: "succeeded" } }));
  client.getTransfers.mockResolvedValue(queue);
  // Render the queue snapshot without the first core before the next status check.
  await advance(1350);
  await advance(4150);
  expect(client.resumeTransferPartial.mock.calls.map(([key]) => key)).toEqual([1, 2, 3, 4].map(identity));
  expect(client.getOperation.mock.calls.every(([key]) => [identity(2), identity(3)].includes(key))).toBe(true);
  fireEvent.click(btn("查看结果"));
  expect(screen.getByRole("dialog")).toHaveTextContent("已提交 4 / 4 份");
  fireEvent.click(btn("完成"));
  expect(screen.queryByRole("dialog")).toBeNull();
});

it("同库连续申请时允许另一库先开始，不因同一库在排队就直接提交第三份", async () => {
  const { client, snapshot } = await start(3);
  const [java, core1, core2, old] = snapshot.items;
  client.getTransferPartials.mockResolvedValue({ ...snapshot, items: [core1!, core2!, java!, old!] });
  fireEvent.click(btn("取消"));
  fireEvent.click(btn("刷新断点"));
  await advance();
  fireEvent.click(btn("批量续传…"));
  await checkAll();
  fireEvent.click(btn("确认续传 3 份"));
  await advance();
  expect(client.resumeTransferPartial.mock.calls.map(([key]) => key)).toEqual([identity(2), identity(1)]);
  await advance(1800);
  expect(client.resumeTransferPartial.mock.calls.map(([key]) => key)).toEqual([identity(2), identity(1), identity(3)]);
});

it.each(["cancelled", "failedReceipt", "busy", "timeout", "stopped"])("同库等待期间 %s 时不误提交余项", async state => {
  const { client } = await start(4);
  await checkAll();
  if (state === "busy") client.resumeTransferPartial.mockResolvedValueOnce(accepted)
    .mockRejectedValueOnce(new ApiError({ status: 409, code: "CORE_LIBRARY_BUSY", message: "private" }));
  else if (state === "failedReceipt") client.getOperation.mockRejectedValue(new Error("no answer"));
  else client.getOperation.mockImplementation(async id => ({ operation: { id, state: state === "cancelled" ? state : "running" } }));
  fireEvent.click(btn("确认续传 4 份"));
  await advance();
  if (state === "stopped") fireEvent.click(btn("停止后续提交"));
  await advance(25500);
  expect(client.resumeTransferPartial).toHaveBeenCalledTimes(2);
  if (state === "timeout") expect(dialog().getAllByText(/核对过期，未提交/)).toHaveLength(2);
  if (state === "busy" || state === "stopped") expect(client.getOperation).not.toHaveBeenCalled();
});

it("核对时被限流会停止后续联网，完全失败时允许重选", async () => {
  const { client } = await start(6);
  client.planTransferPartial.mockRejectedValue(new ApiError({ status: 429, code: "RATE_LIMITED", message: "hidden" }));
  await checkAll();
  expect(client.planTransferPartial).toHaveBeenCalledTimes(2);
  expect(screen.queryByText("确认续传 0 份")).toBeNull();
  expect(btn("重选")).toBeEnabled();
  expect(client.resumeTransferPartial).not.toHaveBeenCalled();
});

it("已接收的任务立即刷新队列，关闭进度后不再提交等待项", async () => {
  const { client } = await start(4);
  await checkAll();
  const reads = client.getTransfers.mock.calls.length;
  fireEvent.click(btn("确认续传 4 份"));
  await advance();
  expect(client.getTransfers.mock.calls.length).toBeGreaterThan(reads);
  fireEvent.click(btn("收起进度"));
  expect(screen.queryByRole("button", { name: "删除断点" })).toBeNull();
  fireEvent.click(btn("停止后续提交"));
  await advance(6000);
  expect(client.resumeTransferPartial).toHaveBeenCalledTimes(2);
  expect(client.getOperation).not.toHaveBeenCalled();
  expect(screen.getByText(/已停止后续提交/)).toBeVisible();
});

it("收到队列繁忙回执时不再提交其他项，不把限流说成版本变化", async () => {
  const { client } = await start(3);
  client.resumeTransferPartial.mockRejectedValueOnce(new ApiError({ status: 429, code: "RATE_LIMITED", message: "internal" }));
  await checkAll();
  fireEvent.click(btn("确认续传 3 份"));
  await advance();
  expect(dialog().getByText(/队列已满或请求频繁/)).toBeVisible();
  expect(client.resumeTransferPartial).toHaveBeenCalledOnce();
  expect(client.getOperation).not.toHaveBeenCalled();
});
