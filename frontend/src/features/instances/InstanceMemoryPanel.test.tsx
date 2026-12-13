import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { expect, it, vi } from "vitest";
import type { ApiClient } from "../../api/client";
import { ApiError } from "../../api/errors";
import type { InstanceDetail, InstanceMemory, InstanceMemorySetting } from "../../api/types";
import { InstanceMemoryPanel } from "./InstanceMemoryPanel";

const instance = { id: "island", core: { type: "neoforge" }, state: "stopped", javaBinding: { runtimeId: "java25" } } as InstanceDetail;
const manual = { mode: "manual", initialMiB: 1024, maxMiB: 4096 } as const;
const recommendation = { mode: "auto", initialMiB: 768, maxMiB: 1536, nativeMiB: 704 } as const;
function snapshot(budgetMiB = 3100, setting: InstanceMemorySetting = manual): InstanceMemory {
  const fit = Math.min(65536, Math.floor((budgetMiB - 512) * 8 / 9));
  const auto = budgetMiB >= 2240 ? recommendation : null;
  const heap = setting.mode === "manual" ? { ...setting, nativeMiB: 512 + Math.ceil(setting.maxMiB / 8) } : auto;
  const requestedMiB = heap ? heap.maxMiB + heap.nativeMiB : 2240;
  return {
    editable: true, setting, limits: { minMiB: 128, maxMiB: 65536 },
    budget: { budgetMiB, systemReserveMiB: 3072, otherCommittedMiB: 2816 },
    capacity: { minimumHeapMiB: 1536, preferredHeapMiB: 4096, baseNativeMiB: 512,
      minimumRequiredMiB: 2240, requestedMiB, shortfallMiB: Math.max(0, requestedMiB - budgetMiB),
      maxFittingHeapMiB: fit < 128 ? null : fit },
    running: null, recommendation: auto, next: requestedMiB <= budgetMiB ? heap : null,
    blocked: requestedMiB > budgetMiB ? "insufficient-memory" : null,
  };
}

const button = (name: string) => screen.getByRole("button", { name });
const save = () => button("保存内存设置");
const refresh = () => button("刷新内存采样");
const maxField = () => screen.getByRole("spinbutton", { name: /最大 Java 堆/ });
const initialField = () => screen.getByRole("spinbutton", { name: /初始 Java 堆/ });
const input = (field: HTMLElement, value: string) => fireEvent.change(field, { target: { value } });
function setup(start = snapshot(), folded = false) {
  let stored = start;
  const get = vi.fn(async (_id: string) => stored);
  const put = vi.fn(async (_id: string, next: InstanceMemorySetting) => {
    stored = snapshot(start.budget.budgetMiB, next);
    return stored;
  });
  const api = { getInstanceMemory: get, updateInstanceMemory: put } as unknown as ApiClient;
  const panel = (target: InstanceDetail) => <InstanceMemoryPanel api={api} instance={target} />;
  const view = render(folded ? <details><summary>内存设置</summary>{panel(instance)}</details> : panel(instance));
  const user = userEvent.setup();
  const ready = () => screen.findByRole("combobox");
  return { user, get, put, ready, change: (target: InstanceDetail) => view.rerender(panel(target)) };
}

it("shows the exact automatic minimum deficit and no fill action when no recommendation fits", async () => {
  const { user, ready, put } = setup(snapshot(1800, { mode: "auto" }));
  await ready();
  expect(screen.getByText(/预计还差 440 MiB/)).toBeVisible();
  expect(screen.getByText(/自动模式最低需要 2240 MiB/)).toBeVisible();
  expect(screen.getByText(/关闭不需要的应用/)).toBeVisible();
  expect(screen.queryByText("填入自动建议")).toBeNull();
  await user.click(screen.getByText("查看预算明细"));
  expect(screen.getByText("3072 MiB")).toBeVisible();
  expect(screen.getByText("2816 MiB")).toBeVisible();
  expect(screen.getByText(/最多 1144 MiB/)).toBeVisible();
  expect(put).not.toHaveBeenCalled();
});

it("separates the saved shortfall from the automatic draft and previews available headroom", async () => {
  const { user, put, ready } = setup();
  const mode = await ready();
  await user.selectOptions(mode, "auto");
  expect(screen.getByText("按已保存设置估算")).toBeVisible();
  expect(screen.getByText(/预计还差 2020 MiB/)).toBeVisible();
  expect(screen.getByText(/自动草稿预计需要 2240 MiB/)).toBeVisible();
  expect(screen.getByText(/预计余量 860 MiB/)).toBeVisible();
  await user.click(button("取消修改"));
  expect(screen.queryByText("按已保存设置估算")).toBeNull();
  expect(screen.queryByText(/预计余量/)).toBeNull();
  expect(put).not.toHaveBeenCalled();
});

it("previews the exact one-MiB boundary, keeps the saved estimate separate, cancels, then explicitly saves", async () => {
  const { user, ready, put } = setup();
  await ready();
  expect(screen.getByText(/预计还差 2020 MiB/)).toBeVisible();
  await user.click(button("填入自动建议"));
  expect(initialField()).toHaveValue(768);
  expect(maxField()).toHaveValue(1536);
  expect(screen.getByText(/手动草稿预计需要 2240 MiB/)).toBeVisible();
  input(maxField(), "2300");
  expect(screen.getByText("在当前预算内")).toBeVisible();
  input(maxField(), "2301");
  expect(screen.getByText("超出预算 1 MiB")).toBeVisible();
  expect(screen.getByText(/预计还差 2020 MiB/)).toBeVisible();
  expect(save()).toBeEnabled();
  await user.click(button("取消修改"));
  expect(maxField()).toHaveValue(4096);
  expect(save()).toBeDisabled();
  expect(put).not.toHaveBeenCalled();
  await user.click(button("填入自动建议"));
  await user.click(save());
  expect(put).toHaveBeenCalledExactlyOnceWith("island", { mode: "manual", initialMiB: 768, maxMiB: 1536 });
  expect(await screen.findByText(/已保存内存设置/)).toBeVisible();
  expect(screen.queryByText(/预计还差/)).toBeNull();
});

it("does not turn budget estimates or the automatic minimum into new manual save restrictions", async () => {
  const { user, ready, put } = setup(snapshot(0, { mode: "auto" }));
  await user.click(await screen.findByText("查看预算明细"));
  expect(screen.getByText(/不足以容纳手动下限 128/)).toBeVisible();
  await user.selectOptions(await ready(), "manual");
  input(initialField(), "128");
  input(maxField(), "128");
  expect(screen.getByText(/可能影响稳定运行/)).toBeVisible();
  expect(screen.getByText("超出预算 656 MiB")).toBeVisible();
  await user.click(save());
  expect(put).toHaveBeenCalledExactlyOnceWith("island", { mode: "manual", initialMiB: 128, maxMiB: 128 });
});

it("rejects invalid draft ranges, accepts both exact limits and never writes fields in automatic mode", async () => {
  const { user, ready, put } = setup();
  await ready();
  for (const [initial, max] of [["127", "128"], ["512", "256"], ["256", "65537"], ["256", "512.5"], ["", "512"]]) {
    input(initialField(), initial!);
    input(maxField(), max!);
    expect(save()).toBeDisabled();
    expect(screen.queryByText(/手动草稿预计需要/)).toBeNull();
  }
  input(initialField(), "128");
  input(maxField(), "65536");
  expect(save()).toBeEnabled();
  await user.selectOptions(await ready(), "auto");
  await user.click(save());
  expect(put).toHaveBeenCalledExactlyOnceWith("island", { mode: "auto" });
});

it("keeps measured process memory and current heap distinct from saved settings for a read-only session", async () => {
  const { user, get, put } = setup({ ...snapshot(), editable: false,
    running: { mode: "auto", initialMiB: 384, maxMiB: 768, rssBytes: 913 * 1024 ** 2 } });
  expect(await screen.findByText(/913 MiB · 驻留内存/)).toBeVisible();
  expect(screen.getByText(/初始 384 MiB \/ 最大 768 MiB/)).toBeVisible();
  expect(screen.getByText(/初始 1024 MiB \/ 最大 4096 MiB/)).toBeVisible();
  expect(screen.queryByRole("combobox")).toBeNull();
  expect(screen.queryByText("填入自动建议")).toBeNull();
  expect(screen.queryByText("保存内存设置")).toBeNull();
  get.mockResolvedValueOnce({ ...snapshot(), editable: false,
    running: { mode: null, initialMiB: null, maxMiB: null, rssBytes: null } });
  await user.click(refresh());
  expect(await screen.findByText(/暂无采样/)).toBeVisible();
  expect(put).not.toHaveBeenCalled();
});

it("retains a draft on refresh but discards it after losing permission", async () => {
  const { user, ready, get, put } = setup();
  await ready();
  input(maxField(), "2301");
  get.mockResolvedValueOnce(snapshot(3101));
  await user.click(refresh());
  expect(maxField()).toHaveValue(2301);
  expect(screen.getByText("在当前预算内")).toBeVisible();
  get.mockResolvedValueOnce({ ...snapshot(), editable: false });
  await user.click(refresh());
  expect(screen.queryByRole("combobox")).toBeNull();
  await user.click(refresh());
  expect(maxField()).toHaveValue(4096);
  expect(save()).toBeDisabled();
  expect(put).not.toHaveBeenCalled();
});

it("preserves failed edits, but hides write controls on permission errors", async () => {
  const { user, ready, put } = setup();
  await ready();
  input(maxField(), "2301");
  put.mockRejectedValueOnce(new Error("锁定中"));
  await user.click(save());
  expect(await screen.findByRole("alert")).toHaveTextContent("锁定中");
  expect(maxField()).toHaveValue(2301);
  put.mockRejectedValueOnce(new ApiError({ code: "FORBIDDEN", message: "权限变化", status: 403 }));
  await user.click(save());
  expect(screen.queryByText("保存内存设置")).toBeNull();
  expect(screen.getByText(/当前会话仅可查看/)).toBeVisible();
  expect(screen.queryByText(/已保存内存设置/)).toBeNull();
});

it("does not reuse a late read or save across instances", async () => {
  const { user, ready, get, put, change } = setup();
  await ready();
  let finish!: (value: InstanceMemory) => void;
  get.mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
  await user.click(refresh());
  expect(save()).toBeDisabled();
  change({ ...instance, id: "second" });
  await ready();
  await act(async () => finish(snapshot(999)));
  expect(screen.queryByText(/当前预算 999 MiB/)).toBeNull();
  put.mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
  input(maxField(), "3000");
  await user.click(save());
  expect(refresh()).toBeDisabled();
  change({ ...instance, id: "third" });
  await ready();
  await act(async () => finish(snapshot(999)));
  expect(maxField()).toHaveValue(4096);
  expect(screen.queryByText(/已保存内存设置/)).toBeNull();
  expect(get).toHaveBeenLastCalledWith("third");
});

it("samples on expanding and reopening, not for a closed fold or equivalent detail renders", async () => {
  const { user, get, ready } = setup(snapshot(), true);
  expect(get).not.toHaveBeenCalled();
  const toggle = screen.getByText("内存设置");
  await user.click(toggle);
  await ready();
  expect(get).toHaveBeenCalledTimes(1);
  input(maxField(), "2301");
  await user.click(toggle);
  await waitFor(() => expect(screen.queryByRole("combobox", { hidden: true })).toBeNull());
  await user.click(toggle);
  await ready();
  expect(get).toHaveBeenCalledTimes(2);
  expect(maxField()).toHaveValue(2301);
});

it("invalidates a sample for a new process but not an identical core object", async () => {
  const { get, ready, change } = setup();
  await ready();
  change({ ...instance, core: { ...instance.core } });
  expect(get).toHaveBeenCalledTimes(1);
  change({ ...instance, state: "running" });
  await ready();
  expect(get).toHaveBeenCalledTimes(2);
});

it.each([null, undefined, { ...snapshot().capacity!, shortfallMiB: -1 }])("never invents a deficit for absent or invalid capacity %j", async capacity => {
  const { ready } = setup({ ...snapshot(), capacity });
  await ready();
  expect(screen.getByText("当前内存预算不足")).toBeVisible();
  input(maxField(), "2301");
  expect(screen.queryByText(/超出预算|预计还差/)).toBeNull();
  expect(screen.getByText(/未提供草稿预算估算/)).toBeVisible();
  expect(save()).toBeEnabled();
});

it("shows the binding prerequisite while preserving the existing unbound save path", async () => {
  const { ready, put, user } = setup({ ...snapshot(), blocked: "java-binding", recommendation: null, capacity: null });
  await ready();
  expect(screen.getByText(/绑定 Java 后可估算/)).toBeVisible();
  expect(screen.queryByText("填入自动建议")).toBeNull();
  input(maxField(), "2050");
  await user.click(save());
  expect(put).toHaveBeenCalledExactlyOnceWith("island", { mode: "manual", initialMiB: 1024, maxMiB: 2050 });
});

it("keeps draft edits through failed refreshes and reports recovery only after a new sample", async () => {
  const { user, get, ready, put } = setup();
  await ready();
  input(maxField(), "2999");
  get.mockRejectedValueOnce(new Error("无法采样"));
  await user.click(refresh());
  expect(await screen.findByRole("alert")).toHaveTextContent("无法采样");
  expect(screen.queryByText(/已刷新内存采样/)).toBeNull();
  expect(screen.getByText(/草稿仍保留在此页/)).toBeVisible();
  await user.click(button("重试"));
  expect(await screen.findByText(/已刷新内存采样，保留了未保存的草稿/)).toBeVisible();
  expect(maxField()).toHaveValue(2999);
  await user.click(button("取消修改"));
  expect(await ready()).toHaveFocus();
  expect(put).not.toHaveBeenCalled();
});

it("fills both manual fields from auto without writing or altering a running process", async () => {
  const { ready, user, put } = setup({ ...snapshot(3100, { mode: "auto" }),
    running: { mode: "manual", initialMiB: 384, maxMiB: 900, rssBytes: 930 * 1024 ** 2 } });
  expect(await ready()).toHaveValue("auto");
  const fill = button("填入自动建议");
  fill.focus();
  await user.keyboard("{Enter}");
  expect(await ready()).toHaveValue("manual");
  expect(maxField()).toHaveValue(1536);
  expect(initialField()).toHaveValue(768);
  expect(screen.getByText(/初始 384 MiB \/ 最大 900 MiB/)).toBeVisible();
  expect(put).not.toHaveBeenCalled();
});
