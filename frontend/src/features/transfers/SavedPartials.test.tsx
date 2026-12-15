import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, it, vi } from "vitest";
import { ApiClient } from "../../api/client";
import { ApiError } from "../../api/errors";
import { TransfersPage } from "./TransfersPage";
import type { PartialItem, PartialList, Transfer, TransferList } from "./types";

const id = "a".repeat(64);
const second = "b".repeat(64);
function part(fields: Partial<PartialItem> = {}): PartialItem {
  return { id, kind: "core.library.download", label: "Paper 1.21.4", bytes: 2097152, total: 8388608,
    lastWriteMs: Date.now() - 1000, expiresAtMs: Date.now() + 86399000, ...fields };
}
const list = (...items: PartialItem[]): PartialList => ({ items, sampledAtMs: Date.now() });
const queue = (fields: Partial<TransferList> = {}): TransferList => ({
  canManagePartials: true, canConfigure: true, resumable: true, parallelism: 2, items: [], ...fields,
});
function api(data = queue()) {
  return {
    getTransfers: vi.fn(async () => data),
    getTransferPartials: vi.fn(async (_signal: AbortSignal) => list(part())),
    removeTransferPartial: vi.fn(async (_id: string, _signal: AbortSignal) => ({ removed: true })),
  };
}
type MockApi = ReturnType<typeof api>;
const page = (client: MockApi) => <TransfersPage api={client as unknown as ApiClient} />;
const btn = (name: string) => screen.getByRole("button", { name });
const open = async () => {
  fireEvent.click(await screen.findByRole("button", { name: "查看断点" }));
  return within(screen.getByRole("region", { name: "保留的断点" }));
};
const advance = (ms = 0) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
const active = { id: "task", kind: "core.install", state: "downloading", createdAtMs: 10, speed: 230, bytes: 100 } as Transfer;
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

const last = Date.now() - 89000;
const original = part({ lastWriteMs: last, expiresAtMs: last + 86400000 });
const kept = { ...original, id: second, extended: true as const, expiresAtMs: last + 7 * 86400000 };
const inventory = (...items: PartialItem[]): PartialList => ({ ...list(...items), canExtend: true });

function canKeep() {
  const client = api();
  client.getTransferPartials.mockResolvedValue(inventory(original));
  return { ...client, extendTransferPartial: vi.fn(async (_id: string, _signal: AbortSignal) => ({
    extended: true, expiresAtMs: kept.expiresAtMs,
  })) };
}

it("延长从最后写入算起，取消不写，成功后使用新断点标识且仍可删除", async () => {
  const client = canKeep();
  const user = userEvent.setup();
  render(page(client));
  const panel = await open();
  const trigger = await panel.findByRole("button", { name: "延长至 7 天…" });
  trigger.focus();
  await user.keyboard("{Enter}");
  const dialog = await screen.findByRole("dialog", { name: "将这份断点保留至 7 天？" });
  expect(dialog).toHaveTextContent("超过 1 GiB 或 32 份仍可能提前清理");
  expect(dialog.querySelector(".partial-deadline time")).toHaveAttribute("datetime", new Date(kept.expiresAtMs).toISOString());
  expect(dialog).toHaveTextContent("Paper 1.21.4");
  await user.keyboard("{Escape}");
  expect(client.extendTransferPartial).not.toHaveBeenCalled();
  expect(trigger).toHaveFocus();
  await user.click(trigger);
  client.getTransferPartials.mockResolvedValue(inventory(kept));
  await user.click(btn("确认延长"));
  expect(await panel.findByText("已延长至 7 天")).toBeVisible();
  expect(panel.queryByText("延长至 7 天…")).toBeNull();
  expect(client.extendTransferPartial).toHaveBeenCalledExactlyOnceWith(id, expect.any(AbortSignal));
  expect(client.removeTransferPartial).not.toHaveBeenCalled();
  fireEvent.click(btn("删除断点"));
  fireEvent.click(btn("确认删除"));
  await waitFor(() => expect(client.removeTransferPartial).toHaveBeenCalledExactlyOnceWith(second, expect.any(AbortSignal)));
});

it.each([list(original), inventory(kept), inventory({ ...original, bytes: 0 }),
  inventory({ ...original, expiresAtMs: original.expiresAtMs + 1000 }),
  inventory({ ...original, extended: true })])("隐藏未获支持、已延长或期限不一致的入口 %#", async data => {
  const client = canKeep();
  client.getTransferPartials.mockResolvedValue(data);
  render(page(client));
  const panel = await open();
  await panel.findByRole("button", { name: "删除断点" });
  expect(panel.queryByText("延长至 7 天…")).toBeNull();
  expect(client.extendTransferPartial).not.toHaveBeenCalled();
});

it("提交中禁止重复点击，延长回执不符时重新读取且不重放", async () => {
  const client = canKeep();
  let finish!: (result: { extended: boolean; expiresAtMs: number }) => void;
  client.extendTransferPartial.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
  render(page(client));
  const panel = await open();
  fireEvent.click(await panel.findByText("延长至 7 天…"));
  const submit = btn("确认延长");
  fireEvent.click(submit);
  fireEvent.click(submit);
  expect(submit).toBeDisabled();
  expect(btn("取消")).toBeDisabled();
  client.getTransferPartials.mockResolvedValue(inventory(kept));
  await act(async () => finish({ extended: true, expiresAtMs: kept.expiresAtMs + 100 }));
  expect(await panel.findByRole("alert")).toHaveTextContent("未能确认延长结果");
  expect(await panel.findByText("已延长至 7 天")).toBeVisible();
  expect(client.extendTransferPartial).toHaveBeenCalledTimes(1);
});

it.each([403, 409, 500])("延长失败 %i 后不泄露错误细节或操作旧断点", async status => {
  const client = canKeep();
  client.extendTransferPartial.mockRejectedValueOnce(new ApiError({ status, code: "FAILED", message: "/private/details" }));
  render(page(client));
  const panel = await open();
  fireEvent.click(await panel.findByText("延长至 7 天…"));
  client.getTransferPartials.mockResolvedValue(inventory());
  fireEvent.click(btn("确认延长"));
  expect(await panel.findByRole("alert")).toHaveTextContent(status === 409 ? /已变化/ : status === 403 ? /无权延长/ : /未能确认/);
  await panel.findByText("暂无可用断点");
  expect(document.body.textContent).not.toMatch(/private/);
  expect(client.extendTransferPartial).toHaveBeenCalledTimes(1);
  expect(client.removeTransferPartial).not.toHaveBeenCalled();
});

it("切换连接时丢弃还未提交的延长确认", async () => {
  const first = canKeep(), next = canKeep();
  const view = render(page(first));
  const panel = await open();
  fireEvent.click(await panel.findByText("延长至 7 天…"));
  expect(btn("确认延长")).toBeVisible();
  view.rerender(page(next));
  await waitFor(() => expect(screen.queryByText("确认延长")).toBeNull());
  expect(first.extendTransferPartial).not.toHaveBeenCalled();
  expect(next.extendTransferPartial).not.toHaveBeenCalled();
});

it("延长仅对合法断点发起一次固定的同源 POST", async () => {
  const request = vi.fn(async (_url: string | URL | Request, _init?: RequestInit) => { throw new Error("offline"); });
  const client = new ApiClient({ tokenProvider: () => "test", fetchImpl: request });
  await expect(client.extendTransferPartial("../bad")).rejects.toBeTruthy();
  expect(request).not.toHaveBeenCalled();
  await expect(client.extendTransferPartial(id)).rejects.toBeTruthy();
  expect(request).toHaveBeenCalledTimes(1);
  expect(String(request.mock.calls[0]![0])).toContain("/transfers/partials/" + id + "/extend");
  expect(request.mock.calls[0]![1]).toMatchObject({
    method: "POST", mode: "same-origin", redirect: "error", cache: "no-store", body: '{"days":7}',
  });
});


it.each([{ canManagePartials: undefined }, { canManagePartials: false }, { canConfigure: false }, { resumable: false }])(
  "旧服务、非管理员或断点目录不可用时完全不请求或显示 %o", async capability => {
    const client = api(queue(capability));
    render(page(client));
    await screen.findByText("没有进行中的下载");
    expect(screen.queryByText("保留的断点")).toBeNull();
    expect(client.getTransferPartials).not.toHaveBeenCalled();
  });

it("独立同源读取和单次无正文删除，仅接受规范 ID，网络失败不重放", async () => {
  const fetchImpl = vi.fn<typeof fetch>().mockResolvedValueOnce(Response.json(list())).mockRejectedValueOnce(new TypeError("offline"));
  const client = new ApiClient({ fetchImpl, tokenProvider: () => "synthetic", retries: 3 });
  const { signal } = new AbortController();
  await client.getTransferPartials(signal);
  for (const bad of ["", "../", id + "/", id + "?x", id.toUpperCase(), id.slice(1)]) {
    await expect(client.removeTransferPartial(bad)).rejects.toThrow();
  }
  await expect(client.removeTransferPartial(id, signal)).rejects.toThrow();
  expect(fetchImpl).toHaveBeenCalledTimes(2);
  const opts = { signal, cache: "no-store", mode: "same-origin", redirect: "error",
    headers: expect.objectContaining({ Authorization: "Bearer synthetic" }) };
  expect(fetchImpl).toHaveBeenNthCalledWith(1, "/api/v1/transfers/partials", expect.objectContaining({ ...opts, method: "GET" }));
  expect(fetchImpl).toHaveBeenNthCalledWith(2, "/api/v1/transfers/partials/" + id, expect.objectContaining({ ...opts, method: "DELETE" }));
  expect(fetchImpl.mock.calls[1]?.[1]?.body).toBeUndefined();
});

it("按缺口显示空间不足，刷新后重新计算并保留原有操作", async () => {
  const client = api();
  const snapshot = list(part(), part({ id: second, label: "另一份", bytes: 5 * 1024 ** 2 }));
  client.getTransferPartials.mockResolvedValueOnce({ ...snapshot, availableBytes: 4 * 1024 ** 2 })
    .mockResolvedValueOnce({ ...snapshot, availableBytes: 6 * 1024 ** 2 });
  render(page(client));
  expect(await screen.findByText("下载可用 4.0 MiB · 空间不足")).toBeVisible();
  const panel = await open();
  expect(panel.getByText("还需下载 6.0 MiB，空间约差 2.0 MiB")).toBeVisible();
  expect(panel.getAllByText(/空间约差/)).toHaveLength(1);
  expect(panel.getByText(/请先在服务器所在设备腾出空间/)).toBeVisible();
  expect(panel.getByText(/解压和安装还需额外空间/)).not.toBeVisible();
  fireEvent.click(panel.getByText("可用空间与保留规则"));
  expect(panel.getByText(/解压和安装还需额外空间/)).toBeVisible();
  expect(panel.getAllByRole("button", { name: "删除断点" })).toHaveLength(2);
  fireEvent.click(btn("刷新断点"));
  expect(await panel.findByText("下载可用 6.0 MiB")).toBeVisible();
  expect(panel.queryByText(/空间约差/)).not.toBeInTheDocument();
  expect(client.removeTransferPartial).not.toHaveBeenCalled();
});

it("空间用尽时也显示真实零值，即使没有断点", async () => {
  const client = api();
  client.getTransferPartials.mockResolvedValue({ ...list(), availableBytes: 0 });
  render(page(client));
  expect(await screen.findByText("下载可用 0 B")).toBeVisible();
  expect(screen.getByText("暂无可用断点")).toBeVisible();
});

it.each([undefined, null, -1, 1.2, 2 ** 54, "error"])("旧后台或空间采样 %s 不可靠时保留列表，不推测容量", async free => {
  const client = api();
  client.getTransferPartials.mockResolvedValue({ ...list(part()), availableBytes: free } as PartialList);
  render(page(client));
  const panel = await open();
  expect(await panel.findByText("Paper 1.21.4")).toBeVisible();
  expect(panel.queryByText(/下载可用|空间约差/)).toBeNull();
});

it("展开时显示分段已写量、保留期限和安全目标，不暴露内部标识或自动发起操作", async () => {
  const client = api();
  client.getTransferPartials.mockResolvedValue(list(
    part(), part({ id: second, label: null, kind: null }),
    part({ id: "c".repeat(64), kind: "runtime.library.install", label: null }),
    part({ id: "d".repeat(64), kind: "import.commit", label: "https://example.org/private" }),
    part({ id: "e".repeat(64), kind: "components.upgrade", label: "/home/user/private.jar" }),
  ));
  render(page(client));
  await screen.findByText("5 份 · 已写约 10.0 MiB");
  expect(screen.queryByRole("article")).toBeNull();
  const area = await open();
  fireEvent.click(area.getByText("断点保留规则"));
  expect(area.getByText(/不代表实际磁盘占用/)).toHaveTextContent("最多可少传约 10.0 MiB");
  expect(area.getByText(/24 小时/)).toHaveTextContent("1 GiB 或 32 份");
  expect(area.getByText("旧版下载")).toBeVisible();
  expect(area.getAllByText(/预计失效/)).toHaveLength(5);
  expect(area.getAllByText(/上次写入/)).toHaveLength(5);
  for (const [label, hash] of [["去 Java 库", "#/library/runtimes"], ["去核心库", "#/library/cores"],
    ["去导入页", "#/library/imports"], ["去实例列表", "#/instances"]] as const) {
    expect(area.getByRole("link", { name: label })).toHaveAttribute("href", hash);
  }
  expect(document.body.innerHTML).not.toMatch(/private|example\.org|[a-f0-9]{64}|core\.library\.download/);
  expect(client.getTransferPartials).toHaveBeenCalledOnce();
  expect(client.removeTransferPartial).not.toHaveBeenCalled();
});

it("任务先入队再占用旧断点时，移除已接手的断点，后续进度不重复查", async () => {
  vi.useFakeTimers();
  const client = api(queue({ items: [{ ...active, state: "preparing", resumedBytes: 0 }] }));
  render(page(client));
  await advance();
  fireEvent.click(btn("查看断点"));
  expect(btn("删除断点")).toBeVisible();
  client.getTransfers.mockResolvedValue(queue({ items: [{ ...active, resumedBytes: 1024 }] }));
  client.getTransferPartials.mockResolvedValue(list());
  await advance(1000);
  expect(screen.queryByText("删除断点")).toBeNull();
  client.getTransfers.mockResolvedValue(queue({ items: [{ ...active, resumedBytes: 2048, bytes: 8000 }] }));
  await advance(1000);
  expect(client.getTransferPartials).toHaveBeenCalledTimes(2);
});

it("任务采样不重读或打断键盘操作，任务进入或离开占用时才更新", async () => {
  vi.useFakeTimers();
  const client = api(queue({ items: [active] }));
  render(page(client));
  await advance();
  fireEvent.click(btn("查看断点"));
  btn("删除断点").focus();
  client.getTransfers.mockResolvedValue(queue({ items: [{ ...active, state: "paused", bytes: 300 }] }));
  for (let i = 0; i < 10; i++) await advance(1000);
  expect(client.getTransfers).toHaveBeenCalledTimes(11);
  expect(client.getTransferPartials).toHaveBeenCalledOnce();
  expect(btn("删除断点")).toHaveFocus();
  client.getTransfers.mockResolvedValue(queue());
  client.getTransferPartials.mockResolvedValue(list());
  await advance(1000);
  expect(client.getTransferPartials).toHaveBeenCalledTimes(2);
  expect(screen.queryByText("删除断点")).toBeNull();
  client.getTransfers.mockResolvedValue(queue({ items: [active] }));
  await advance(5000);
  expect(client.getTransferPartials).toHaveBeenCalledTimes(3);
});

it("只删除选中版本，默认取消，Esc 归还焦点，等待时不可重复提交，成功后重读", async () => {
  const user = userEvent.setup();
  const client = api();
  client.getTransferPartials.mockResolvedValueOnce(list(part(), part({ id: second, label: "Forge 47.0.0" })));
  let finish!: () => void;
  client.removeTransferPartial.mockImplementationOnce(() => new Promise(resolve => { finish = () => resolve({ removed: true }); }));
  render(page(client));
  const area = await open();
  const trigger = (await area.findAllByRole("button", { name: "删除断点" }))[1]!;
  await user.click(trigger);
  expect(btn("取消")).toHaveFocus();
  expect(screen.getByRole("dialog")).toHaveTextContent("Forge 47.0.0");
  expect(screen.getByRole("dialog")).not.toHaveTextContent("Paper");
  await user.keyboard("{Escape}");
  expect(trigger).toHaveFocus();
  expect(client.removeTransferPartial).not.toHaveBeenCalled();
  await user.click(trigger);
  const confirm = btn("确认删除");
  fireEvent.click(confirm);
  fireEvent.click(confirm);
  expect(client.removeTransferPartial).toHaveBeenCalledExactlyOnceWith(second, expect.any(AbortSignal));
  // Native browsers can blur a disabled confirmation while the request is pending.
  (document.activeElement as HTMLElement)?.blur();
  await act(async () => finish());
  expect(await area.findByText(/已删除这份断点/)).toBeVisible();
  expect(area.queryByText("Forge 47.0.0")).toBeNull();
  expect(client.getTransferPartials).toHaveBeenCalledTimes(2);
  expect(btn("收起断点")).toHaveFocus();
});

it.each([400, 404, 409, 502, 503])("删除响应 %i 不重放旧 ID，重读并要求重新确认", async status => {
  const client = api();
  let finish!: (items: PartialList) => void;
  client.getTransferPartials.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }))
    .mockResolvedValue(list(part({ id: second, label: "Paper 1.21.5" })));
  client.removeTransferPartial.mockRejectedValue(new ApiError({ status, code: status === 502 ? "RESUME_LOOKUP_FAILED" : "ERROR", message: "/private/internal" }));
  render(page(client));
  const area = await open();
  // The panel can open before the first read returns. No stale row can be
  // removed while the latest list is pending.
  expect(area.queryByText("删除断点")).toBeNull();
  await act(async () => finish(list(part())));
  fireEvent.click(await area.findByRole("button", { name: "删除断点" }));
  fireEvent.click(btn("确认删除"));
  expect(await area.findByRole("alert")).toHaveTextContent(status >= 500 ? /未能确认删除结果/ : /断点已变化.*核对最新列表/);
  await area.findByText("Paper 1.21.5");
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(document.body.innerHTML).not.toContain("/private");
  expect(client.removeTransferPartial).toHaveBeenCalledExactlyOnceWith(id, expect.any(AbortSignal));
});

it("隐藏关闭确认框，过期自动刷新，后台不继续读取，前台重新核对", async () => {
  vi.useFakeTimers();
  const client = api();
  client.getTransferPartials.mockResolvedValueOnce(list(part({ expiresAtMs: Date.now() + 2000 })));
  render(page(client));
  await advance();
  fireEvent.click(btn("查看断点"));
  fireEvent.click(btn("删除断点"));
  await advance(2000);
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(client.getTransferPartials).toHaveBeenCalledTimes(2);
  fireEvent.click(btn("删除断点"));
  const hidden = vi.spyOn(document, "hidden", "get").mockReturnValue(true);
  fireEvent(document, new Event("visibilitychange"));
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(screen.queryByText("Paper 1.21.4")).toBeNull();
  await advance(90000);
  expect(client.getTransferPartials).toHaveBeenCalledTimes(2);
  hidden.mockReturnValue(false);
  fireEvent(document, new Event("visibilitychange"));
  await advance();
  expect(client.getTransferPartials).toHaveBeenCalledTimes(3);
  expect(client.removeTransferPartial).not.toHaveBeenCalled();
});

it("旧会话的延迟读取、权限变化与手动刷新失败不能恢复先前的可删列表", async () => {
  const first = api(), next = api();
  let finish!: (snapshot: PartialList) => void;
  first.getTransferPartials.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
  const view = render(page(first));
  await open();
  view.rerender(page(next));
  const fresh = await open();
  await fresh.findByRole("button", { name: "删除断点" });
  await act(async () => finish(list(part({ label: "旧会话" }))));
  expect(first.getTransferPartials.mock.calls[0]?.[0].aborted).toBe(true);
  expect(screen.queryByText("旧会话")).toBeNull();
  next.getTransferPartials.mockRejectedValueOnce(new ApiError({ status: 403, code: "FORBIDDEN", message: "private" }));
  fireEvent.click(btn("刷新断点"));
  await screen.findByText(/无权查看断点/);
  expect(screen.queryByText("删除断点")).toBeNull();
  fireEvent.click(btn("刷新断点"));
  await screen.findByText("删除断点");
  fireEvent.click(btn("删除断点"));
  next.getTransfers.mockResolvedValue(queue({ canManagePartials: undefined }));
  fireEvent.click(btn("刷新"));
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  expect(screen.queryByText("保留的断点")).toBeNull();
  expect(next.removeTransferPartial).not.toHaveBeenCalled();
});

it("禁用已过期和不完整的记录，手动刷新可恢复", async () => {
  const client = api();
  client.getTransferPartials.mockResolvedValueOnce(list(part({ bytes: 99999999 })))
    .mockResolvedValueOnce(list(part({ expiresAtMs: Date.now() - 1 })));
  render(page(client));
  const area = await open();
  await area.findByRole("alert");
  expect(screen.queryByText("删除断点")).toBeNull();
  fireEvent.click(btn("刷新断点"));
  await area.findByText("暂无可用断点");
  expect(screen.queryByText("删除断点")).toBeNull();
  fireEvent.click(btn("刷新断点"));
  await area.findByText("删除断点");
  expect(client.removeTransferPartial).not.toHaveBeenCalled();
});

it("过期重读尚未结束时清除旧进度，旧页面不能提交确认", async () => {
  vi.useFakeTimers();
  const client = api();
  client.getTransferPartials.mockResolvedValueOnce(list(part({ expiresAtMs: Date.now() + 1700 })))
    .mockImplementationOnce(() => new Promise<PartialList>(() => {}));
  render(page(client));
  await advance();
  fireEvent.click(btn("查看断点"));
  fireEvent.click(btn("删除断点"));
  await advance(1700);
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(screen.queryByText("Paper 1.21.4")).toBeNull();
  expect(client.removeTransferPartial).not.toHaveBeenCalled();
});

it("切换会话时终止等待中的删除请求，迟到响应不显示或刷新新会话", async () => {
  const first = api(), next = api();
  let finish!: () => void;
  first.removeTransferPartial.mockImplementationOnce(() => new Promise(resolve => { finish = () => resolve({ removed: true }); }));
  const view = render(page(first));
  const area = await open();
  fireEvent.click(await area.findByRole("button", { name: "删除断点" }));
  fireEvent.click(btn("确认删除"));
  view.rerender(page(next));
  await open();
  expect(first.removeTransferPartial.mock.calls[0]?.[1].aborted).toBe(true);
  await act(async () => finish());
  expect(screen.queryByText(/已删除这份/)).toBeNull();
  expect(next.getTransferPartials).toHaveBeenCalledOnce();
  expect(next.removeTransferPartial).not.toHaveBeenCalled();
});

const fingerprint = "snapshot-test-v1";
const digest = "d".repeat(64);
function resumableClient() {
  const core = part({ resumeKind: "core" });
  const java = part({ id: second, kind: "runtime.library.install", label: "Temurin 21.0.7+6", resumeKind: "java" });
  const common = { bytes: core.bytes, total: core.total, expiresAtMs: core.expiresAtMs - 2000, fingerprint, algorithm: "sha256", digest };
  const corePlan = { ...common, id, kind: "core", core: { source: "paper", gameVersion: "1.21.4", build: "232" } };
  const javaPlan = { ...common, id: second, kind: "java", java: { major: 21, architecture: "arm64", version: "21.0.7+6" } };
  const client = {
    ...api(), planTransferPartial: vi.fn().mockImplementation(async key => ({ plan: key === id ? corePlan : javaPlan })),
    resumeTransferPartial: vi.fn().mockResolvedValue({ operation: { id: "new-task", kind: "core.library.download", state: "running" } }),
  };
  client.getTransferPartials.mockResolvedValue(list(core, java));
  return { client, core, java, corePlan, javaPlan };
}

it("核对与续传只发同源 POST，指纹只在确认时提交，拒绝非法标识、不重放", async () => {
  const { corePlan } = resumableClient();
  const fetchImpl = vi.fn<typeof fetch>().mockResolvedValueOnce(Response.json({ plan: corePlan }))
    .mockRejectedValue(new TypeError("lost"));
  const client = new ApiClient({ fetchImpl, tokenProvider: () => "synthetic", retries: 3 });
  const { signal } = new AbortController();
  for (const invalid of ["", "../", id + "/", second + "?query", id.toUpperCase()]) {
    await expect(client.planTransferPartial(invalid)).rejects.toThrow();
    await expect(client.resumeTransferPartial(invalid, fingerprint)).rejects.toThrow();
  }
  await expect(client.resumeTransferPartial(id, " ")).rejects.toThrow();
  expect(await client.planTransferPartial(id, signal)).toEqual({ plan: corePlan });
  await expect(client.resumeTransferPartial(id, fingerprint, signal)).rejects.toThrow();
  await expect(client.planTransferPartial(second, signal)).rejects.toThrow();
  expect(fetchImpl.mock.calls.map(([url, options]) => [url, options?.body])).toEqual([
    ["/api/v1/transfers/partials/" + id + "/plan", "{}"],
    ["/api/v1/transfers/partials/" + id + "/resume", JSON.stringify({ confirm: true, fingerprint })],
    ["/api/v1/transfers/partials/" + second + "/plan", "{}"],
  ]);
  for (const [, options] of fetchImpl.mock.calls) expect(options).toMatchObject({
    method: "POST", cache: "no-store", mode: "same-origin", redirect: "error", signal, headers: { Authorization: "Bearer synthetic" },
  });
});

it("只在点击续传后核对 Java，展示架构和剩余量，取消归还焦点并保留原入口", async () => {
  const { client, core, java } = resumableClient();
  client.getTransferPartials.mockResolvedValue(list(core, java, part({ id: "c".repeat(64), kind: "import.commit" })));
  const user = userEvent.setup();
  render(page(client));
  const area = await open();
  const actions = await area.findAllByRole("button", { name: "继续下载…" });
  expect(actions).toHaveLength(2);
  expect(area.getAllByRole("button", { name: "删除断点" })).toHaveLength(3);
  expect(area.getByRole("link", { name: "去 Java 库" })).toHaveAttribute("href", "#/library/runtimes");
  expect(client.planTransferPartial).not.toHaveBeenCalled();
  await user.click(actions[1]!);
  expect(client.planTransferPartial).toHaveBeenCalledExactlyOnceWith(second, expect.any(AbortSignal));
  const dialog = screen.getByRole("dialog");
  expect(dialog).toHaveTextContent("Java 21 · 21.0.7+6 · arm64");
  expect(dialog).toHaveTextContent("Eclipse Adoptium");
  expect(dialog).toHaveTextContent("还需约 6.0 MiB");
  expect(dialog).toHaveTextContent("已写 2,097,152 字节");
  expect(dialog).toHaveTextContent(/安装到全局 Java 库.*不会绑定实例/);
  expect(dialog.querySelector("time")).toBeVisible();
  expect(btn("取消")).toHaveFocus();
  expect(screen.getByText(digest)).not.toBeVisible();
  await user.click(screen.getByText(/查看校验摘要 · SHA-256/));
  expect(screen.getByText(digest)).toBeVisible();
  expect(document.body.innerHTML).not.toContain(fingerprint);
  await user.keyboard("{Escape}");
  expect(actions[1]).toHaveFocus();
  expect(client.resumeTransferPartial).not.toHaveBeenCalled();
  expect(client.removeTransferPartial).not.toHaveBeenCalled();
});

it("只确认选中的核心与指纹，提交期间禁用重复操作，成功后重读队列和断点", async () => {
  const { client, java } = resumableClient();
  let finish!: () => void;
  client.resumeTransferPartial.mockImplementationOnce(() => new Promise(resolve => {
    finish = () => resolve({ operation: { id: "accepted", kind: "core.library.download", state: "running" } });
  }));
  render(page(client));
  const area = await open();
  const trigger = (await area.findAllByRole("button", { name: "继续下载…" }))[0]!;
  fireEvent.click(trigger);
  fireEvent.click(trigger);
  const confirm = await screen.findByRole("button", { name: "确认继续下载" });
  expect(client.planTransferPartial).toHaveBeenCalledExactlyOnceWith(id, expect.any(AbortSignal));
  expect(screen.getByRole("dialog")).toHaveTextContent(/Minecraft 1.21.4 · 构建 232.*Paper.*下载到全局核心库/);
  expect(client.resumeTransferPartial).not.toHaveBeenCalled();
  fireEvent.click(confirm);
  fireEvent.click(confirm);
  expect(client.resumeTransferPartial).toHaveBeenCalledExactlyOnceWith(id, fingerprint, expect.any(AbortSignal));
  expect(trigger).toBeDisabled();
  expect(area.getAllByRole("button", { name: "删除断点" })[0]).toBeDisabled();
  client.getTransferPartials.mockResolvedValue(list(java));
  await act(async () => finish());
  expect(await area.findByText(/已提交续传任务/)).toBeVisible();
  expect(area.getAllByRole("article")).toHaveLength(1);
  expect(client.getTransfers).toHaveBeenCalledTimes(2);
  expect(client.getTransferPartials).toHaveBeenCalledTimes(2);
  expect(client.removeTransferPartial).not.toHaveBeenCalled();
});

it("取消等待请求并换行重新核对，旧响应不能替换新的指纹", async () => {
  const { client, corePlan, javaPlan } = resumableClient();
  let finish!: () => void;
  client.planTransferPartial.mockImplementationOnce(() => new Promise(resolve => {
    finish = () => resolve({ plan: corePlan });
  })).mockResolvedValueOnce({ plan: { ...javaPlan, fingerprint: "another" } });
  render(page(client));
  const area = await open();
  const actions = await area.findAllByRole("button", { name: "继续下载…" });
  fireEvent.click(actions[0]!);
  expect(screen.getByText(/正在联网核对/)).toBeVisible();
  expect(screen.queryByRole("button", { name: "确认继续下载" })).toBeNull();
  fireEvent.click(btn("取消"));
  expect(client.planTransferPartial.mock.calls[0]?.[1].aborted).toBe(true);
  fireEvent.click(actions[1]!);
  await act(async () => finish());
  expect(screen.getByRole("dialog")).toHaveTextContent("Java 21");
  await act(async () => { fireEvent.click(btn("确认继续下载")); });
  expect(client.resumeTransferPartial).toHaveBeenCalledExactlyOnceWith(second, "another", expect.any(AbortSignal));
});

it.each([{ id: second }, { kind: "java" }, { bytes: 42 }, { total: 1 }, { fingerprint: "" },
  { java: { major: 11 } }, { core: { source: "/private/path", gameVersion: "1.21.4", build: "232" } },
  { algorithm: "md5" }, { digest: "z".repeat(64) }])("拒绝与选中断点不符或不完整的计划 %o", async bad => {
  const { client, corePlan } = resumableClient();
  client.planTransferPartial.mockResolvedValueOnce({ plan: { ...corePlan, ...bad } });
  render(page(client));
  const area = await open();
  fireEvent.click((await area.findAllByRole("button", { name: "继续下载…" }))[0]!);
  expect(await area.findByRole("alert")).toHaveTextContent(/未能核对/);
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(document.body.innerHTML).not.toContain("/private");
  expect(client.resumeTransferPartial).not.toHaveBeenCalled();
});

it.each(["plan", "resume"] as const)("遇到 %s 冲突时刷新并保留跳回资源库的路径，不重试", async action => {
  const { client } = resumableClient();
  const conflict = new ApiError({ status: 409, code: "CONFLICT", message: "/private/path" });
  (action === "plan" ? client.planTransferPartial : client.resumeTransferPartial).mockRejectedValueOnce(conflict);
  render(page(client));
  const area = await open();
  const trigger = (await area.findAllByRole("button", { name: "继续下载…" }))[0]!;
  client.getTransferPartials.mockResolvedValue(list());
  fireEvent.click(trigger);
  if (action === "resume") fireEvent.click(await screen.findByRole("button", { name: "确认继续下载" }));
  const alert = await area.findByRole("alert");
  expect(alert).toHaveTextContent(/重新核对最新列表/);
  expect(within(alert).getByRole("link", { name: "去核心库" })).toHaveAttribute("href", "#/library/cores");
  expect(document.body.innerHTML).not.toContain("/private");
  // The conflict alert renders before the effect that reads the new revision.
  // Observe the new empty list too, so a stale snapshot cannot pass this test.
  expect(await area.findByText("暂无可用断点")).toBeVisible();
  expect(area.queryByRole("button", { name: "继续下载…" })).toBeNull();
  expect(client.getTransferPartials).toHaveBeenCalledTimes(2);
  expect(client.planTransferPartial).toHaveBeenCalledOnce();
  expect(client.resumeTransferPartial).toHaveBeenCalledTimes(action === "plan" ? 0 : 1);
});

it("计划早于断点过期时，按服务器时间关闭确认，点击时再次检查", async () => {
  vi.useFakeTimers();
  const { client, core, corePlan } = resumableClient();
  const sampledAtMs = Date.now() - 50000;
  client.getTransferPartials.mockResolvedValue({ sampledAtMs, items: [core] });
  client.planTransferPartial.mockResolvedValue({ plan: { ...corePlan, expiresAtMs: sampledAtMs + 1300 } });
  render(page(client));
  await advance();
  fireEvent.click(btn("查看断点"));
  fireEvent.click(btn("继续下载…"));
  await advance();
  expect(btn("确认继续下载")).toBeVisible();
  await advance(1300);
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(screen.getByRole("alert")).toHaveTextContent(/已过期/);
  fireEvent.click(btn("继续下载…"));
  await advance();
  vi.setSystemTime(Date.now() + 5000);
  fireEvent.click(btn("确认继续下载"));
  expect(screen.queryByRole("dialog")).toBeNull();
  await advance();
  expect(client.resumeTransferPartial).not.toHaveBeenCalled();
});

it("标签页隐藏、队列占用变化与权限收回都会废弃核对", async () => {
  vi.useFakeTimers();
  const { client, core } = resumableClient();
  client.getTransferPartials.mockResolvedValue(list(core));
  client.planTransferPartial.mockReturnValueOnce(new Promise(() => {}));
  render(page(client));
  await advance();
  fireEvent.click(btn("查看断点"));
  fireEvent.click(btn("继续下载…"));
  const hidden = vi.spyOn(document, "hidden", "get").mockReturnValue(true);
  fireEvent(document, new Event("visibilitychange"));
  expect(client.planTransferPartial.mock.calls[0]?.[1].aborted).toBe(true);
  hidden.mockReturnValue(false);
  fireEvent(document, new Event("visibilitychange"));
  await advance();
  expect(client.planTransferPartial).toHaveBeenCalledOnce();
  fireEvent.click(btn("继续下载…"));
  await advance();
  expect(btn("确认继续下载")).toBeVisible();
  client.getTransfers.mockResolvedValue(queue({ items: [active] }));
  await advance(5000);
  expect(screen.queryByRole("dialog")).toBeNull();
  fireEvent.click(btn("继续下载…"));
  await advance();
  client.getTransfers.mockResolvedValue(queue({ canConfigure: false }));
  await advance(1000);
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(screen.queryByText("保留的断点")).toBeNull();
  expect(screen.getByRole("alert")).toHaveTextContent(/断点管理权限/);
  expect(client.resumeTransferPartial).not.toHaveBeenCalled();
});

it("提交后切换会话，旧回执不能刷新另一会话或再次发起操作", async () => {
  const { client } = resumableClient();
  const next = api();
  let finish!: () => void;
  client.resumeTransferPartial.mockImplementationOnce(() => new Promise(resolve => {
    finish = () => resolve({ operation: { id: "late" } });
  }));
  const view = render(page(client));
  const area = await open();
  fireEvent.click((await area.findAllByRole("button", { name: "继续下载…" }))[0]!);
  fireEvent.click(await screen.findByRole("button", { name: "确认继续下载" }));
  view.rerender(page(next));
  const fresh = await open();
  expect(client.resumeTransferPartial.mock.calls[0]?.[2].aborted).toBe(true);
  await act(async () => finish());
  expect(fresh.queryByText(/已提交续传/)).toBeNull();
  expect(fresh.queryByRole("button", { name: "继续下载…" })).toBeNull();
  expect(next.getTransferPartials).toHaveBeenCalledOnce();
  expect(next.getTransfers).toHaveBeenCalledOnce();
});

it.each([403, 503])("收到 %i 时显示权限或未知结果提示，核对队列而不自动重新下载", async status => {
  const { client } = resumableClient();
  client.resumeTransferPartial.mockRejectedValueOnce(new ApiError({ status, code: "FAILED", message: "/private/details" }));
  render(page(client));
  const area = await open();
  fireEvent.click((await area.findAllByRole("button", { name: "继续下载…" }))[1]!);
  fireEvent.click(await screen.findByRole("button", { name: "确认继续下载" }));
  expect(await area.findByRole("alert")).toHaveTextContent(status === 403 ? /无权续传/ : /避免重复提交/);
  expect(document.body.innerHTML).not.toContain("/private");
  expect(client.resumeTransferPartial).toHaveBeenCalledOnce();
  expect(client.planTransferPartial).toHaveBeenCalledOnce();
  expect(client.getTransfers).toHaveBeenCalledTimes(2);
  expect(client.removeTransferPartial).not.toHaveBeenCalled();
});

it.each(["plan", "resume"] as const)("来源查询暂时失败时只标记对应的 %s 断点，重新核对后仍要确认", async stage => {
  const { client, corePlan } = resumableClient();
  const problem = new ApiError({ status: 502, code: "RESUME_LOOKUP_FAILED", message: "private url" });
  (stage === "plan" ? client.planTransferPartial : client.resumeTransferPartial).mockRejectedValueOnce(problem);
  render(page(client));
  const area = await open();
  fireEvent.click((await area.findAllByRole("button", { name: "继续下载…" }))[0]!);
  if (stage === "resume") fireEvent.click(await screen.findByRole("button", { name: "确认继续下载" }));
  expect(await area.findByRole("alert")).toHaveTextContent("本次没有提交下载");
  const retry = await area.findByRole("button", { name: "重新核对版本…" });
  expect(retry).toBeEnabled();
  expect(area.getAllByRole("button", { name: "继续下载…" })).toHaveLength(1);
  expect(document.body.innerHTML).not.toContain("private url");
  expect(client.planTransferPartial).toHaveBeenCalledOnce();
  client.planTransferPartial.mockResolvedValueOnce({ plan: { ...corePlan, fingerprint: "new-version-check" } });
  fireEvent.click(retry);
  const submit = await screen.findByRole("button", { name: "确认继续下载" });
  expect(client.planTransferPartial).toHaveBeenCalledTimes(2);
  expect(client.resumeTransferPartial).toHaveBeenCalledTimes(stage === "plan" ? 0 : 1);
  expect(document.body.innerHTML).not.toContain("new-version-check");
  fireEvent.click(submit);
  await area.findByText(/已提交续传任务/);
  expect(client.resumeTransferPartial).toHaveBeenLastCalledWith(id, "new-version-check", expect.any(AbortSignal));
});

it("代理的 502 不能证明续传请求未生效，不提示直接重试", async () => {
  const { client } = resumableClient();
  client.resumeTransferPartial.mockRejectedValueOnce(new ApiError({ status: 502, code: "GATEWAY", message: "unknown" }));
  render(page(client));
  const area = await open();
  fireEvent.click((await area.findAllByRole("button", { name: "继续下载…" }))[0]!);
  fireEvent.click(await screen.findByRole("button", { name: "确认继续下载" }));
  expect(await area.findByRole("alert")).toHaveTextContent("请先查看下载队列");
  expect(area.queryByRole("button", { name: "重新核对版本…" })).toBeNull();
  expect(client.resumeTransferPartial).toHaveBeenCalledOnce();
});
