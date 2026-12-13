import { render, renderHook, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, it, vi } from "vitest";
import type { ApiClient } from "../../api/client";
import type { InstanceSummary, Meta } from "../../api/types";
import { useRecentInstances } from "../../app/ConsoleNavigation";
import { InstancesPage } from "./InstancesPage";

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
  await user.selectOptions(order, "attention");
  expect(screen.getAllByRole("listitem")[0]).toHaveTextContent("一号");
  await user.selectOptions(order, "running");
  expect(screen.getAllByRole("listitem")[0]).toHaveTextContent("二号");
  expect(getInstanceMetrics).toHaveBeenCalledTimes(1);
  expect(items.map(value => value.name)).toEqual(["二号", "一号", "三号"]);
  expect(screen.queryByRole("button", { name: /任务记录/ })).toBeNull();
});
