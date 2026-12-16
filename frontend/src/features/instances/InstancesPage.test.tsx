import { act, fireEvent, render, renderHook, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, it, vi } from "vitest";
import type { ApiClient } from "../../api/client";
import type { InstanceSummary, Meta } from "../../api/types";
import { useRecentInstances } from "../../app/ConsoleNavigation";
import { InstancesPage, type FleetView } from "./InstancesPage";

const item = (name: string, state: InstanceSummary["state"]): InstanceSummary => ({
  id: name, name, state, stateReason: null, core: "paper", mcVersion: "1.21.4", coreVersion: null,
  loader: null, loaderVersion: null, rootDir: "/fixture", port: 33770, createdAtMs: 1, updatedAtMs: 1,
});

function display(items: InstanceSummary[], editable = true) {
  const getInstanceMetrics = vi.fn(async (id: string, _signal?: AbortSignal) => ({
    metrics: { instanceId: id, players: id === "A" ? { online: 0, max: 12 } : null },
  }));
  const meta = { capabilities: { instances: { create: true }, metrics: true, console: true }, canPrepareCore: editable } as Meta;
  const instances = { status: "success" as const, loadedAtMs: 2, error: null, data: { items, nextCursor: null } };
  const onOpen = vi.fn();
  render(<InstancesPage api={{ getInstanceMetrics } as unknown as ApiClient} meta={meta}
    instances={instances} canCreate={editable} reload={vi.fn()} onCreate={vi.fn()} onOpen={onOpen} />);
  return { getInstanceMetrics, onOpen };
}

afterEach(() => localStorage.removeItem("mc001.recentInstances"));

it("shows sampled zero players separately from absent samples and does not probe stopped instances", async () => {
  const { getInstanceMetrics } = display([item("A", "running"), item("B", "stopped"), item("C", "running")]);
  expect(await screen.findByText("0 / 12")).toBeVisible();
  expect(getInstanceMetrics.mock.calls).toEqual([["A", expect.any(AbortSignal)], ["C", expect.any(AbortSignal)]]);
  expect(screen.getAllByText("—")).toHaveLength(2);
});

it("filters transitions and failures without counting either as running", async () => {
  const user = userEvent.setup();
  const { onOpen } = display([item("A", "installing"), item("B", "crashed"), item("C", "unknown")]);
  await user.click(screen.getByRole("button", { name: /异常.*2/ }));
  expect(document.querySelector("[data-idle-list]")).toBeNull();
  expect(screen.getAllByRole("listitem")).toHaveLength(2);
  await user.click(screen.getByRole("button", { name: /处理中.*1/ }));
  const row = within(screen.getByRole("listitem"));
  await user.click(row.getByRole("button", { name: "A" }));
  expect(onOpen).toHaveBeenCalledWith("A");
});

it("keeps the empty screen read-only without operate permission", () => {
  display([], false);
  expect(screen.getByText("还没有可查看的实例")).toBeVisible();
  expect(screen.queryByRole("button", { name: "新建实例" })).toBeNull();
});

it("resolves recent IDs only against the currently authorized instance list", () => {
  const a = item("A", "running");
  const b = item("B", "stopped");
  const { result, rerender } = renderHook(({ id, list }) =>
    useRecentInstances({ kind: "instance", id, tab: "overview" }, list),
  { initialProps: { id: a.id, list: [a, b] } });
  rerender({ id: b.id, list: [a, b] });
  expect(result.current).toEqual([b, a]);
  rerender({ id: b.id, list: [b] });
  expect(result.current).toEqual([b]);
  rerender({ id: a.id, list: [] });
  expect(result.current).toEqual([]);
});

it("sorts only the visible list without refetching or reordering the source records", async () => {
  const user = userEvent.setup();
  const items = [item("二号", "running"), item("一号", "crashed"), item("三号", "stopped")];
  const { getInstanceMetrics } = display(items);
  const order = screen.getByRole("combobox", { name: "实例排序" });
  expect(document.querySelector("[data-idle-list]")).toBeVisible();
  await user.selectOptions(order, "attention");
  expect(document.querySelector("[data-idle-list]")).toBeNull();
  expect(screen.getAllByRole("listitem")[0]).toHaveTextContent("一号");
  await user.selectOptions(order, "running");
  expect(screen.getAllByRole("listitem")[0]).toHaveTextContent("二号");
  expect(getInstanceMetrics).toHaveBeenCalledTimes(1);
  expect(items.map(value => value.name)).toEqual(["二号", "一号", "三号"]);
  expect(screen.queryByRole("button", { name: /任务记录/ })).toBeNull();
});

it("polls only nearby missing samples, resuming with fresh data and observing visibility", async () => {
  let intersect!: (visible: boolean) => void;
  const observe = vi.fn();
  const disconnect = vi.fn();
  vi.stubGlobal("IntersectionObserver", class {
    constructor(cb: (entries: { isIntersecting: boolean }[]) => void) {
      intersect = visible => cb([{ isIntersecting: visible }]);
    }
    observe = observe;
    disconnect = disconnect;
  });
  vi.useFakeTimers();
  const hidden = vi.spyOn(document, "hidden", "get").mockReturnValue(false);
  try {
    const { getInstanceMetrics } = display([item("A", "running"), item("B", "stopped"),
      { ...item("C", "running"), players: { online: 4, max: 12 } }]);
    expect(observe).toHaveBeenCalledOnce();
    expect(screen.getByText("4 / 12")).toBeVisible();
    expect(getInstanceMetrics).not.toHaveBeenCalled();
    await act(async () => intersect(true));
    expect(screen.getByText("0 / 12")).toBeVisible();
    await act(async () => intersect(false));
    await act(() => vi.advanceTimersByTimeAsync(60_000));
    expect(getInstanceMetrics).toHaveBeenCalledOnce();
    hidden.mockReturnValue(true);
    await act(async () => intersect(true));
    await act(() => vi.advanceTimersByTimeAsync(60_000));
    expect(getInstanceMetrics).toHaveBeenCalledOnce();
    hidden.mockReturnValue(false);
    await act(async () => { document.dispatchEvent(new Event("visibilitychange")); });
    expect(getInstanceMetrics).toHaveBeenCalledTimes(2);
    await act(() => vi.advanceTimersByTimeAsync(15_000));
    expect(getInstanceMetrics).toHaveBeenCalledTimes(3);
  } finally {
    hidden.mockRestore();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  }
});

it("updates an existing row across new callbacks, core formats, permissions and process restarts", async () => {
  const getInstanceMetrics = vi.fn(async () => ({ metrics: { instanceId: "A", players: { online: 1, max: 5 } } }));
  const api = { getInstanceMetrics } as unknown as ApiClient;
  const first = item("A", "running");
  const onOpen = vi.fn();
  const row = (entry: InstanceSummary, canConsole: boolean, open = onOpen) => <InstancesPage api={api}
    meta={{ capabilities: { metrics: true, console: canConsole } } as Meta}
    instances={{ status: "success", loadedAtMs: 2, error: null, data: { items: [entry], nextCursor: null } }}
    canCreate={false} reload={vi.fn()} onCreate={vi.fn()} onOpen={open} />;
  const view = render(row(first, true, vi.fn()));
  expect(await screen.findByText("1 / 5")).toBeVisible();
  expect(screen.getByRole("button", { name: /玩家与终端/ })).toBeVisible();
  view.rerender(row({ ...first }, false));
  expect(getInstanceMetrics).toHaveBeenCalledOnce();
  expect(screen.queryByRole("button", { name: /玩家与终端/ })).toBeNull();
  const changed = { ...first, name: "新名称", port: 31111, mcVersion: "1.21.5",
    core: { type: "neoforge", version: null, loader: null, loaderVersion: null },
    isolation: { pid: 42, startedAtMs: 12, rootDir: "/fixture", trustBoundary: "fixture" } };
  getInstanceMetrics.mockResolvedValueOnce({ metrics: { instanceId: "A", players: { online: 2, max: 5 } } });
  view.rerender(row(changed, false));
  expect(await screen.findByText("2 / 5")).toBeVisible();
  const list = screen.getByRole("listitem");
  expect(list).toHaveTextContent("NeoForge 1.21.5");
  expect(list).toHaveTextContent("31111");
  await userEvent.setup().click(screen.getByRole("button", { name: "新名称" }));
  expect(onOpen).toHaveBeenCalledWith("A");
  view.rerender(row({ ...changed, state: "stopped" }, false));
  expect(list).toHaveTextContent("已停止");
  expect(list).not.toHaveTextContent("2 / 5");
  expect(getInstanceMetrics).toHaveBeenCalledTimes(2);
});

const fleet = (size: number) => Array.from({ length: size }, (_, i) => ({
  ...item("岛 " + (i + 1), i % 7 === 0 ? "crashed" : "stopped"), port: 30000 - i,
}));

it("applies status and ordering to all pages and only observes the current page", async () => {
  const user = userEvent.setup();
  const items = fleet(83);
  items[82]!.state = "running";
  const { getInstanceMetrics, onOpen } = display(items);
  const entries = () => document.querySelectorAll(".fleet-row");
  expect(entries()).toHaveLength(40);
  expect(getInstanceMetrics).not.toHaveBeenCalled();
  expect(document.querySelector("[data-idle-list]")).toBeVisible();
  const page = screen.getByLabelText("实例页码");
  await user.selectOptions(page, "3");
  expect(entries()).toHaveLength(3);
  expect(document.querySelector("[data-idle-list]")).toBeNull();
  expect(getInstanceMetrics).toHaveBeenCalledWith("岛 83", expect.any(AbortSignal));
  expect(screen.getByLabelText("下一页")).toBeDisabled();
  await user.click(screen.getByText("岛 83"));
  expect(onOpen).toHaveBeenCalledWith("岛 83");
  await user.click(screen.getByLabelText("上一页"));
  expect(entries()[0]).toHaveTextContent("岛 41");
  await user.selectOptions(screen.getByLabelText("实例排序"), "port");
  expect(page).toHaveValue("1");
  expect(entries()[0]).toHaveTextContent("岛 83");
  await user.click(screen.getByText("异常", { selector: "button" }));
  expect(entries()).toHaveLength(12);
  expect(entries()[0]).toHaveTextContent("岛 78");
  expect(screen.queryByLabelText("实例页码")).toBeNull();
  expect(items[0]!.name).toBe("岛 1");
});

it("uses normalized words only from the visible summary and updates totals before state filtering", async () => {
  const user = userEvent.setup();
  const items = fleet(41);
  items[40]!.name = "岛 1";
  items[40]!.core = { type: "neoforge" } as InstanceSummary["core"];
  const { getInstanceMetrics } = display(items, false);
  const search = screen.getByLabelText("筛选实例列表");
  fireEvent.change(search, { target: { value: "岛 ＮＥＯ 1.21 ２９９６０" } });
  expect(screen.getAllByRole("listitem")).toHaveLength(1);
  expect(screen.getByRole("button", { name: /已停止.*1/ })).toBeVisible();
  expect(document.querySelector("[data-idle-list]")).toBeNull();
  fireEvent.keyDown(search, { key: "Escape", isComposing: true });
  expect(search).not.toHaveValue("");
  await user.click(screen.getByLabelText("清除实例搜索"));
  expect(search).toHaveFocus();
  expect(document.querySelector("[data-idle-list]")).toBeVisible();
  fireEvent.change(search, { target: { value: "fixture" } });
  expect(screen.queryAllByRole("listitem")).toHaveLength(0);
  fireEvent.change(search, { target: { value: "岛 41" } });
  expect(screen.queryAllByRole("listitem")).toHaveLength(0);
  await user.click(screen.getByText("查看全部实例"));
  expect(search).toHaveValue("");
  fireEvent.change(search, { target: { value: " " } });
  expect(document.querySelector("[data-idle-list]")).toBeNull();
  fireEvent.keyDown(search, { key: "Escape" });
  expect(document.querySelector("[data-idle-list]")).toBeVisible();
  expect(getInstanceMetrics).not.toHaveBeenCalled();
});

it("restores only view controls within one shell and clamps a removed page without rebounding", async () => {
  const user = userEvent.setup();
  const returnView = { current: null } as { current: FleetView | null };
  const view = (size: number, saved = true) => <InstancesPage api={{} as ApiClient}
    meta={{ capabilities: {} } as Meta} onOpen={vi.fn()} onCreate={vi.fn()} reload={vi.fn()}
    instances={{ status: "success", loadedAtMs: 2, error: null, data: { items: fleet(size), nextCursor: null } }}
    canCreate={false} returnView={saved ? returnView : undefined} />;
  const first = render(view(100));
  fireEvent.change(screen.getByLabelText("筛选实例列表"), { target: { value: "paper" } });
  await user.selectOptions(screen.getByLabelText("实例排序"), "port");
  await user.click(screen.getByText("已停止", { selector: "button" }));
  await user.selectOptions(screen.getByLabelText("实例页码"), "3");
  expect(returnView.current).toEqual({ query: "paper", order: "port", page: 3, filter: "stopped" });
  first.unmount();
  const second = render(view(100));
  expect(screen.getByLabelText("实例页码")).toHaveValue("3");
  expect(screen.getByLabelText("筛选实例列表")).toHaveValue("paper");
  expect(screen.getAllByRole("listitem")).toHaveLength(5);
  second.rerender(view(50));
  expect(screen.getByLabelText("实例页码")).toHaveValue("2");
  second.rerender(view(100));
  expect(screen.getByLabelText("实例页码")).toHaveValue("2");
  second.unmount();
  render(view(100, false));
  expect(screen.getByLabelText("实例页码")).toHaveValue("1");
  expect(screen.getByLabelText("筛选实例列表")).toHaveValue("");
  expect(document.querySelector("[data-idle-list]")).toBeVisible();
});

it("returns to the same server action only once and does not focus a replacement", async () => {
  const user = userEvent.setup();
  const returnView = { current: null } as { current: FleetView | null };
  const view = (items: InstanceSummary[], console = true) => <InstancesPage api={{} as ApiClient}
    meta={{ capabilities: { console } } as Meta} onOpen={vi.fn()} onCreate={vi.fn()} reload={vi.fn()}
    instances={{ status: "success", loadedAtMs: 2, error: null, data: { items, nextCursor: null } }}
    canCreate={false} returnView={returnView} />;
  const first = render(view(fleet(5)));
  await user.click(screen.getByText("岛 5"));
  expect(returnView.current?.origin).toEqual({ id: "岛 5", tab: "overview" });
  first.unmount();
  const next = render(view(fleet(5).reverse()));
  expect(screen.getByRole("button", { name: "岛 5" })).toHaveFocus();
  expect(returnView.current?.origin).toBeUndefined();
  next.unmount();
  returnView.current = { ...returnView.current!, origin: { id: "岛 5", tab: "console" } };
  const actions = render(view(fleet(5)));
  expect(screen.getByLabelText("打开 岛 5 的玩家与终端")).toHaveFocus();
  actions.unmount();
  returnView.current = { ...returnView.current!, origin: { id: "岛 5", tab: "console" } };
  const changed = render(view(fleet(5), false));
  expect(screen.queryByLabelText("打开 岛 5 的玩家与终端")).toBeNull();
  expect(screen.getByRole("button", { name: "岛 5" })).toHaveFocus();
  changed.unmount();
  returnView.current = { ...returnView.current!, origin: { id: "岛 5", tab: "overview" } };
  const removed = render(view([item("岛 6", "stopped")]));
  expect(document.body).toHaveFocus();
  removed.rerender(view(fleet(5)));
  expect(document.body).toHaveFocus();
});
