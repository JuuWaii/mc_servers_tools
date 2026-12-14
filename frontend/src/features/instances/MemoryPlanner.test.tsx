import { useState } from "react";
import { act, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { expect, it, vi } from "vitest";
import { ConsoleClient } from "../../api/console-client";
import type { InstanceSummary, MemoryPreview, Meta } from "../../api/types";
import { InstancesPage } from "./InstancesPage";
import { MemoryPlanner } from "./MemoryPlanner";
import { changeOrder, consistentPreview } from "./memory-preview";

const item = (id: string, port = 25565): InstanceSummary => ({
  id, name: "服 " + id, state: "stopped", stateReason: null, core: "paper", mcVersion: "1.21.4",
  coreVersion: null, loader: null, loaderVersion: null, rootDir: "/not-sent", port, createdAtMs: 1, updatedAtMs: 1,
});
const ids = ["A", "B", "C"];
const all = ids.map((id, i) => item(id, 25565 + i));
const heap = { initialMiB: 512, maxMiB: 1024, nativeMiB: 448, requestedMiB: 1472 };
const missing = {
  instanceId: "C", mode: "auto" as const, status: "java-binding" as const,
  initialMiB: null, maxMiB: null, nativeMiB: null, requestedMiB: null, minimumRequiredMiB: null,
  shortfallMiB: null, budgetMiB: 1600, remainingMiB: 1600,
};
const result = (): MemoryPreview => ({
  sampledAtMs: 1797112345678, remainingMiB: 1600,
  budget: { budgetMiB: 3072, systemReserveMiB: 2048, otherCommittedMiB: 768 },
  items: [
    { instanceId: "A", mode: "auto", status: "fits", budgetMiB: 3072, ...heap,
      shortfallMiB: 0, minimumRequiredMiB: 1216, remainingMiB: 1600 },
    { instanceId: "B", mode: "manual", status: "insufficient-memory", budgetMiB: 1600, ...heap,
      maxMiB: 2048, nativeMiB: 576, requestedMiB: 2624, shortfallMiB: 1024,
      minimumRequiredMiB: 1216, remainingMiB: 1600 },
    { ...missing },
  ],
  balanced: { count: 2, minimumRequiredMiB: 2432, shortfallMiB: 0, remainingMiB: 128,
    items: [{ instanceId: "A", ...heap }, { instanceId: "B", ...heap }] },
});

const button = (name: string | RegExp) => screen.getByRole("button", { name });

function display(fetchImpl: typeof fetch, initial = ids, list = all) {
  const api = new ConsoleClient({ fetchImpl, tokenProvider: () => "preview-test" });
  const reload = vi.fn();
  function Planner({ items, refreshing = false }: { items: InstanceSummary[]; refreshing?: boolean }) {
    const [selection, select] = useState<string[] | null>(initial);
    return selection && <MemoryPlanner api={api} selection={selection} select={select} items={items}
      reload={reload} refreshing={refreshing} />;
  }
  const ui = render(<Planner items={list} />);
  return { ...ui, update: (items: InstanceSummary[], refreshing = false) => ui.rerender(<Planner items={items} refreshing={refreshing} />),
    user: userEvent.setup(), reload };
}

it("shows the planner only with an explicit preview capability", async () => {
  const api = new ConsoleClient({ fetchImpl: vi.fn() });
  const select = vi.fn();
  const home = (allowed?: boolean) => <InstancesPage api={api} canCreate onCreate={vi.fn()} onOpen={vi.fn()}
    instances={{ status: "success", loadedAtMs: 1, error: null, data: { items: all, nextCursor: null } }}
    meta={{ capabilities: { memoryPreview: allowed } } as Meta} reload={vi.fn()} preview={{ ids: null, select }} />;
  const view = render(home());
  expect(screen.queryByText("内存预演")).toBeNull();
  view.rerender(home(false));
  expect(screen.queryByText("内存预演")).toBeNull();
  view.rerender(home(true));
  await userEvent.click(button("内存预演"));
  expect(select).toHaveBeenCalledWith([]);
});

it("sends only the chosen IDs in order, highlights the first deficit, and reuses the same sample for both modes", async () => {
  const fetcher = vi.fn<typeof fetch>(async () => new Response(JSON.stringify(result())));
  const { user, reload } = display(fetcher, []);
  expect(button("预演内存")).toBeDisabled();
  await user.click(button("全部添加"));
  expect(fetcher).not.toHaveBeenCalled();
  await user.click(button("预演内存"));
  expect(await screen.findByText("1 台符合当前预算，1 台不足")).toBeVisible();
  expect(fetcher).toHaveBeenCalledWith("/api/v1/memory/preview", expect.objectContaining({
    method: "POST", signal: expect.any(AbortSignal), body: JSON.stringify({ instanceIds: ids }),
    headers: expect.objectContaining({ Authorization: "Bearer preview-test" }),
  }));
  await user.click(button(/服 B.*还差 1,024 MiB/));
  expect(button("上移 服 B").closest("li")).toHaveFocus();
  expect(button("绑定 Java")).toBeVisible();
  await user.click(button("均衡建议"));
  expect(button("均衡建议")).toHaveAttribute("aria-pressed", "true");
  expect(screen.getByText("可为 2 台分配内存")).toBeVisible();
  expect(screen.getAllByText("建议最大堆")).toHaveLength(2);
  await user.click(button("当前设置"));
  await user.click(button("刷新列表"));
  expect(reload).toHaveBeenCalledOnce();
  expect(fetcher).toHaveBeenCalledOnce();
  expect(screen.queryByLabelText("预演结果")).toBeNull();
});

it("filters by port, excludes running rows, caps selections and clears only matching rows", async () => {
  const fetcher = vi.fn();
  const list = Array.from({ length: 17 }, (_, i) => item(String(i), 30000 + i));
  const { user } = display(fetcher, [], [...list, { ...item("X"), state: "running" }]);
  expect(screen.getAllByRole("checkbox")).toHaveLength(17);
  await user.click(button("添加前 16 台"));
  expect(button("已达上限")).toBeDisabled();
  expect(screen.getByRole("checkbox", { name: /服 16 / })).toBeDisabled();
  const input = screen.getByRole("searchbox");
  await user.type(input, "30002");
  await user.click(button("取消选择搜索结果"));
  expect(screen.getByText("15 / 16")).toBeVisible();
  await user.clear(input);
  await user.click(screen.getByRole("checkbox", { name: /服 16 / }));
  expect(screen.getByText("16 / 16")).toBeVisible();
  await user.click(button("移除 服 16"));
  expect(screen.getByText("15 / 16")).toBeVisible();
  await user.click(button("返回实例列表"));
  expect(screen.queryByText("多服内存预演")).toBeNull();
  expect(fetcher).not.toHaveBeenCalled();
});

function pending() {
  let resolve!: (response: Response) => void;
  const fetcher = vi.fn<typeof fetch>(() => new Promise<Response>(done => { resolve = done; }));
  const finish = () => act(async () => { resolve(new Response(JSON.stringify(result()))); });
  return { fetcher, finish, signal: () => fetcher.mock.calls[0]![1]!.signal! };
}

it.each([false, true])("keeps Enter available during background refresh and checks the new revision (changed %s)", async changed => {
  const request = pending();
  const { user, update } = display(request.fetcher);
  const trigger = button("预演内存");
  trigger.focus();
  update([...all], true);
  expect(button("刷新列表")).toBeDisabled();
  expect(trigger).toHaveFocus();
  expect(trigger).toBeEnabled();
  await user.keyboard("{Enter}");
  expect(request.fetcher).toHaveBeenCalledTimes(1);
  update(changed ? all.map(item => ({ ...item, updatedAtMs: 2 })) : [...all]);
  expect(request.signal().aborted).toBe(changed);
  await request.finish();
  if (changed) {
    expect(screen.queryByLabelText("预演结果")).toBeNull();
    expect(screen.getByText(/实例信息已变化/)).toBeVisible();
  } else {
    expect(screen.getByText("1 台符合当前预算，1 台不足")).toBeVisible();
  }
  expect(request.fetcher).toHaveBeenCalledTimes(1);
});

it("cancels a pending sample when order changes and ignores late replies", async () => {
  const request = pending();
  const { user } = display(request.fetcher);
  await user.click(button("预演内存"));
  expect(button("上移 服 A")).toHaveAttribute("aria-disabled", "true");
  await user.click(button("上移 服 A"));
  expect(request.signal().aborted).toBe(false);
  await user.click(button("下移 服 A"));
  expect(request.signal().aborted).toBe(true);
  await request.finish();
  expect(screen.queryByLabelText("预演结果")).toBeNull();
  expect(within(screen.getByLabelText(/开服顺序/)).getAllByRole("listitem")[0]).toHaveTextContent("服 B");
  await user.click(button("预演内存"));
  expect(request.fetcher.mock.calls[1]![1]?.body).toEqual(JSON.stringify({ instanceIds: ["B", "A", "C"] }));
});

it.each(["cancel", "refresh", "unmount", "revision", "hidden"] as const)("discards a late sample on %s", async action => {
  const request = pending();
  const { user, update, unmount } = display(request.fetcher);
  await user.click(button("预演内存"));
  if (action === "cancel") await user.click(button("取消预演"));
  if (action === "refresh") await user.click(button("刷新列表"));
  if (action === "unmount") unmount();
  if (action === "revision") update(all.map(entry => ({ ...entry, updatedAtMs: 2 })));
  if (action === "hidden") update([{ ...all[0]!, state: "starting" }, all[1]!]);
  expect(request.signal().aborted).toBe(true);
  await request.finish();
  expect(screen.queryByLabelText("预演结果")).toBeNull();
  if (action === "hidden") {
    expect(screen.getByText("1 / 16")).toBeVisible();
    expect(screen.getByText(/已从队列移除/)).toBeVisible();
    expect(screen.queryByText("服 C")).toBeNull();
  }
});

it.each([[403, "权限"], [404, "刷新列表"], [429, "频繁"], [503, "连接"], [200, "不一致"]] as const)(
  "gives a safe, actionable message without retrying status %i", async (status, message) => {
    const fetcher = vi.fn(async () => new Response(JSON.stringify({ message: "/private/x" }), { status }));
    const { user } = display(fetcher);
    await user.click(button("预演内存"));
    expect(await screen.findByRole("alert")).toHaveTextContent(message);
    expect(screen.queryByText(/private/)).toBeNull();
    expect(fetcher).toHaveBeenCalledOnce();
  });

it("handles a queue with no eligible instances and a change of running state", async () => {
  const sample = result();
  sample.items = [{ ...missing, status: "not-stopped" }];
  sample.budget.budgetMiB = 1600;
  sample.balanced = { count: 0, minimumRequiredMiB: 0, shortfallMiB: 0, items: [], remainingMiB: null };
  const { user } = display(async () => new Response(JSON.stringify(sample)), ["C"]);
  await user.click(button("预演内存"));
  expect(await screen.findByText("没有可估算的实例")).toBeVisible();
  expect(screen.queryByText("内存设置")).toBeNull();
  expect(screen.queryByText("绑定 Java")).toBeNull();
  await user.click(button("均衡建议"));
  expect(screen.queryByText("建议最大堆")).toBeNull();
});

it("shows the minimum shortfall without a fabricated recommendation at zero capacity", async () => {
  const sample = result();
  sample.items = [{ ...sample.items[1]!, budgetMiB: 0, remainingMiB: 0, shortfallMiB: 2624 }];
  sample.budget.budgetMiB = sample.remainingMiB = 0;
  sample.balanced = { count: 1, minimumRequiredMiB: 1216, shortfallMiB: 1216, items: [], remainingMiB: null };
  const { user } = display(async () => new Response(JSON.stringify(sample)), ["B"]);
  await user.click(button("预演内存"));
  await user.click(await screen.findByRole("button", { name: "均衡建议" }));
  expect(screen.getByText("最低配置还差 1,216 MiB")).toBeVisible();
  expect(screen.getByText("最低需要 1,216 MiB")).toBeVisible();
  expect(screen.queryByText("建议最大堆")).toBeNull();
});

it("rejects stale names, unsafe sums, skipped allocations and incomplete suggestions", () => {
  expect(changeOrder(ids, "C", 1)).toBe(ids);
  expect(changeOrder(ids, "missing", 1)).toBe(ids);
  expect(changeOrder(ids, "C", -1)).toEqual(["A", "C", "B"]);
  expect(consistentPreview(result(), ids)).toBe(true);
  expect(consistentPreview(result(), ["B", "A", "C"])).toBe(false);
  expect(consistentPreview(result(), ["A", "B", "B"])).toBe(false);
  const corruptions: Array<(s: MemoryPreview) => void> = [
    s => s.items[1]!.budgetMiB--,
    s => s.items[1]!.remainingMiB--,
    s => s.items[1]!.shortfallMiB = 1,
    s => s.items[1]!.initialMiB = 8192,
    s => s.items[2]!.maxMiB = 0,
    s => s.remainingMiB = 0,
    s => s.sampledAtMs = Number.MAX_SAFE_INTEGER,
    s => s.budget.otherCommittedMiB = 1.5,
    s => s.balanced.count = 1,
    s => s.balanced.items.reverse(),
    s => s.balanced.items.pop(),
    s => s.balanced.items[0]!.requestedMiB--,
    s => s.balanced.shortfallMiB++,
    s => s.balanced.remainingMiB = -1,
  ];
  for (const corrupt of corruptions) {
    const data = result();
    corrupt(data);
    expect(consistentPreview(data, ids)).toBe(false);
  }
});
