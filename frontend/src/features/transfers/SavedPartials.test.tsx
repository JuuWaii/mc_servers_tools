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

it.each([400, 404, 409, 503])("删除响应 %i 不重放旧 ID，重读并要求重新确认", async status => {
  const client = api();
  let finish!: (items: PartialList) => void;
  client.getTransferPartials.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }))
    .mockResolvedValue(list(part({ id: second, label: "Paper 1.21.5" })));
  client.removeTransferPartial.mockRejectedValue(new ApiError({ status, code: "ERROR", message: "/private/internal" }));
  render(page(client));
  const area = await open();
  // The panel can open before the first read returns. No stale row can be
  // removed while the latest list is pending.
  expect(area.queryByText("删除断点")).toBeNull();
  await act(async () => finish(list(part())));
  fireEvent.click(await area.findByRole("button", { name: "删除断点" }));
  fireEvent.click(btn("确认删除"));
  expect(await area.findByRole("alert")).toHaveTextContent(status === 503 ? /未能确认/ : /断点已变化.*核对最新列表/);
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
