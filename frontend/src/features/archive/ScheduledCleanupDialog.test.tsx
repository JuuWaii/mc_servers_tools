import { afterEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { ApiClient } from "../../api/client";
import { ApiError } from "../../api/errors";
import type { InstanceDetail, Meta, ScheduledCleanupItem, ScheduledCleanupReview } from "../../api/types";
import { ArchivePanel } from "./ArchivePanel";
import { cleanupComplete, cleanupPlan } from "./cleanupReview";

const instance = { id: "inst", state: "stopped" } as InstanceDetail;
const worlds = [{ id: "one", relPath: "world" }, { id: "two", relPath: "mine", levelName: "矿坑" }];
const policy = { keepLast: 1, maxAgeMs: 86_400_000, maxTotalBytes: 8192, protectIds: ["keep"] };
const input = { worldId: "two", policy };
const remove: ScheduledCleanupItem = { snapshotId: "old", createdAtMs: 200, totalBytes: 1024, action: "delete", reason: "expired" };
const keep: ScheduledCleanupItem = { ...remove, snapshotId: "keep", createdAtMs: 400, action: "keep", reason: "latest" };
const review: ScheduledCleanupReview = {
  worldId: "two", evaluatedAtMs: 123456789, expiresAtMs: 123756789, token: "opaque", items: [remove, keep],
};
const result = { worldId: "two", deletedIds: ["old"], skipped: [] };
const button = (name: string) => screen.getByRole("button", { name });
const click = (name: string) => fireEvent.click(button(name));

function setup({ supported = true, operate = true, blocked = false } = {}) {
  const api = {
    listWorlds: vi.fn(async () => ({ items: worlds })),
    listBackups: vi.fn(async () => ({ items: [] })),
    previewScheduledCleanup: vi.fn().mockResolvedValue({ review }),
    applyScheduledCleanup: vi.fn().mockResolvedValue({ cleanup: result }),
    listSchedules: vi.fn(async () => ({ items: [
      { id: "save", kind: "save" }, { id: "empty", kind: "snapshot", snapshotOptions: { worldId: "one" } },
      { id: "test", kind: "snapshot", snapshotOptions: { worldId: "two", retention: policy } },
    ].map(row => ({ ...row, enabled: true, timezone: "UTC", rrule: "FREQ=DAILY;BYHOUR=3;BYMINUTE=0" })) })),
    updateSchedule: vi.fn(), deleteBackup: vi.fn(),
  };
  const meta = { canOperateInstances: operate,
    capabilities: { backups: true, schedules: { snapshot: true }, scheduledCleanup: supported } } as unknown as Meta;
  const view = (inst: InstanceDetail) => <ArchivePanel api={api as unknown as ApiClient} instance={inst} meta={meta}
    restoreBlocked={blocked} onNotify={vi.fn()} />;
  const rendered = render(view(instance));
  return { ...api, swap: () => rendered.rerender(view({ ...instance, id: "other" })) };
}

async function open() {
  await waitFor(() => expect(button("清理自动备份…")).toBeEnabled());
  click("清理自动备份…");
  fireEvent.change(screen.getByLabelText("清理范围"), { target: { value: "two" } });
  fireEvent.change(screen.getByLabelText("保留份数"), { target: { value: "1" } });
}

async function confirm() {
  await open();
  click("预览清单");
  await screen.findByText("待删除 1 份");
  click("清理 1 份…");
}

afterEach(() => vi.useRealTimers());

describe("自动备份清理", () => {
  it.each([{ supported: false }, { operate: false }, { blocked: true }])("在不支持或被限制时移除两个入口 %j", async options => {
    setup(options);
    await screen.findByText("暂无备份");
    expect(screen.queryByText("清理自动备份…")).toBeNull();
    click("定时计划");
    await screen.findAllByText("编辑计划");
    expect(screen.queryByText("按计划预览清理")).toBeNull();
  });

  it("按世界/天数预览，展示名称和逻辑大小，返回时不发送写请求", async () => {
    const api = setup();
    await waitFor(() => expect(button("清理自动备份…")).toBeEnabled());
    click("清理自动备份…");
    expect(button("预览清单")).toBeDisabled();
    fireEvent.change(screen.getByLabelText("清理范围"), { target: { value: "two" } });
    fireEvent.change(screen.getByLabelText("保留方式"), { target: { value: "days" } });
    for (const value of ["", "1.5", "-3", "36501"]) {
      fireEvent.change(screen.getByLabelText("保留天数"), { target: { value } });
      expect(button("预览清单")).toBeDisabled();
    }
    fireEvent.change(screen.getByLabelText("保留天数"), { target: { value: "3" } });
    click("预览清单");
    await screen.findByText("已超过保留时间");
    expect(api.previewScheduledCleanup).toHaveBeenCalledWith("inst", { worldId: "two", policy: { keepLast: 0, maxAgeMs: 259200000 } }, expect.any(AbortSignal));
    const dialog = screen.getByRole("dialog");
    expect(dialog).toHaveTextContent("矿坑（mine）");
    expect(dialog).toHaveTextContent("逻辑大小 1.0 KiB");
    expect(dialog).not.toHaveTextContent("opaque");
    click("保留 1 份");
    expect(screen.getByText("最新一份自动备份")).toBeVisible();
    click("调整规则");
    expect(screen.getByLabelText("保留天数")).toHaveValue(3);
    click("取消");
    expect(api.applyScheduledCleanup).not.toHaveBeenCalled();
    expect(api.deleteBackup).not.toHaveBeenCalled();
  });

  it("从计划保留组合规则与保护名单，一次清理不改写计划", async () => {
    const api = setup();
    click("定时计划");
    fireEvent.click(await screen.findByText("按计划预览清理"));
    expect(screen.queryByLabelText("清理范围")).toBeNull();
    click("预览清单");
    await screen.findByText("待删除 1 份");
    expect(api.previewScheduledCleanup).toHaveBeenCalledWith("inst", input, expect.any(AbortSignal));
    click("清理 1 份…");
    expect(button("返回核对")).toHaveFocus();
    expect(api.applyScheduledCleanup).not.toHaveBeenCalled();
    click("返回核对");
    click("清理 1 份…");
    const historyRequests = api.listBackups.mock.calls.length;
    click("确认删除 1 份");
    await screen.findByText("已删除 1 份自动备份。");
    expect(api.applyScheduledCleanup).toHaveBeenCalledWith("inst", input, "opaque");
    expect(api.updateSchedule).not.toHaveBeenCalled();
    await waitFor(() => expect(api.listBackups).toHaveBeenCalledTimes(historyRequests + 1));
  });

  it("编辑定时计划时只读试算，调整规则或世界会立即撤下旧清单", async () => {
    const api = setup();
    click("定时计划");
    await screen.findByText("按计划预览清理");
    fireEvent.click(screen.getAllByRole("button", { name: "编辑计划" })[2]!);
    const dialog = within(screen.getByRole("dialog"));
    expect(api.previewScheduledCleanup).not.toHaveBeenCalled();
    click("试算保留规则");
    await dialog.findByText("待删除 1 份");
    expect(dialog.queryByText(/清理 1 份…/)).toBeNull();
    expect(api.previewScheduledCleanup).toHaveBeenCalledWith("inst", input, expect.any(AbortSignal));
    fireEvent.change(dialog.getByLabelText("保留方式"), { target: { value: "count" } });
    expect(dialog.queryByText("待删除 1 份")).toBeNull();
    fireEvent.change(dialog.getByLabelText("保留份数"), { target: { value: "2" } });
    click("试算保留规则");
    await dialog.findByText("待删除 1 份");
    expect(api.previewScheduledCleanup).toHaveBeenLastCalledWith("inst",
      { worldId: "two", policy: { keepLast: 2, maxTotalBytes: 8192, protectIds: ["keep"] } }, expect.any(AbortSignal));
    fireEvent.change(dialog.getByLabelText("备份世界"), { target: { value: "one" } });
    expect(dialog.queryByText("待删除 1 份")).toBeNull();
    fireEvent.change(dialog.getByLabelText("保留份数"), { target: { value: "-3" } });
    expect(dialog.queryByText("试算保留规则")).toBeNull();
    expect(button("保存计划")).toBeDisabled();
    click("取消");
    expect(api.updateSchedule).not.toHaveBeenCalled();
    expect(api.applyScheduledCleanup).not.toHaveBeenCalled();
    expect(api.previewScheduledCleanup).toHaveBeenCalledTimes(2);
  });

  it("确认中防止连击，遇到部分失败仅列出未完成的项", async () => {
    const api = setup();
    const items = [keep, ...Array.from({ length: 11 }, (_, i) => ({ ...remove, snapshotId: "id-" + i }))];
    api.previewScheduledCleanup.mockResolvedValue({ review: { ...review, items } });
    let resolve!: (value: unknown) => void;
    api.applyScheduledCleanup.mockReturnValue(new Promise(done => { resolve = done; }));
    await open();
    click("预览清单");
    await screen.findByText("待删除 11 份");
    const rows = within(screen.getByRole("region", { name: "待删除明细" }));
    expect(rows.getAllByRole("listitem")).toHaveLength(10);
    click("下一页");
    expect(rows.getAllByRole("listitem")).toHaveLength(1);
    click("清理 11 份…");
    click("确认删除 11 份");
    fireEvent.keyDown(document, { key: "Escape" });
    expect(button("正在删除…")).toBeDisabled();
    click("正在删除…");
    expect(api.applyScheduledCleanup).toHaveBeenCalledTimes(1);
    resolve({ cleanup: { worldId: "two", deletedIds: items.slice(1,11).map(x => x.snapshotId), skipped: [{ snapshotId: "id-10", code: "STORAGE_SNAPSHOT_PROTECTED" }] } });
    await screen.findByText(/已删除 10 份自动备份，跳过 1 份/);
    expect(screen.getByText("id-10")).toBeVisible();
    expect(screen.getByText("备份受保护")).toBeVisible();
    expect(screen.queryByText("id-0")).toBeNull();
  });

  it("本地倒计时采用服务端给出的时长，到期撤销确认", async () => {
    const api = setup();
    await confirm();
    const now = Date.now();
    vi.useFakeTimers();
    vi.setSystemTime(now + 301000);
    click("确认删除 1 份");
    expect(screen.getByText(/清单已过期/)).toBeInTheDocument();
    expect(api.applyScheduledCleanup).not.toHaveBeenCalled();
  });

  it.each([
    [new ApiError({ code: "STORAGE_RETENTION_STALE", message: "expired", status: 409 }), /清单已过期/],
    [new Error("connection lost"), /无法确认清理结果/],
    [null, /无法确认清理结果/],
  ] as const)("过期、失联及残缺回执均拒绝直接重试 %#", async (failure, pattern) => {
    const api = setup();
    if (failure) api.applyScheduledCleanup.mockRejectedValue(failure);
    else api.applyScheduledCleanup.mockResolvedValue({ cleanup: { ...result, deletedIds: [] } });
    await confirm();
    const historyRequests = api.listBackups.mock.calls.length;
    click("确认删除 1 份");
    await screen.findByText(pattern);
    expect(api.applyScheduledCleanup).toHaveBeenCalledTimes(1);
    expect(screen.queryByText("确认删除 1 份")).toBeNull();
    expect(button("预览清单")).toBeEnabled();
    await waitFor(() => expect(api.listBackups).toHaveBeenCalledTimes(historyRequests + 1));
  });

  it("切换实例立即撤销挂起的预览，不让旧响应显示", async () => {
    const api = setup();
    let resolve!: (value: unknown) => void;
    api.previewScheduledCleanup.mockReturnValue(new Promise(done => { resolve = done; }));
    await open();
    click("预览清单");
    const signal = api.previewScheduledCleanup.mock.calls[0]![2] as AbortSignal;
    api.swap();
    expect(signal.aborted).toBe(true);
    await act(async () => resolve({ review }));
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(api.applyScheduledCleanup).not.toHaveBeenCalled();
  });

  it.each([{ rows: [] }, { rows: [keep] }])("空列表或全部保留时不给删除入口 %#", async ({ rows }) => {
    const api = setup();
    api.previewScheduledCleanup.mockResolvedValue({ review: { ...review, items: rows } });
    await open();
    click("预览清单");
    await screen.findByText(/暂无可评估|没有需要清理/);
    expect(screen.queryByRole("button", { name: /^清理 \d/ })).toBeNull();
  });
});

describe("拒绝含糊或不完整的清单", () => {
  it.each([
    { worldId: "wrong" }, { token: "" }, { expiresAtMs: 100 }, { items: [remove] },
    { items: [keep, keep] }, { items: [keep, { ...remove, reason: "protected" }] },
    { items: [keep, { ...remove, totalBytes: -1 }] }, { items: [keep, { ...remove, createdAtMs: 800 }] },
  ])("拒绝异常预览 %#", change => {
    expect(cleanupPlan(input, { ...review, ...change } as ScheduledCleanupReview, 0)).toBeNull();
  });

  it("禁止跨世界、重复删除或遗漏条目的成功提示", () => {
    const plan = cleanupPlan(input, review, 0)!;
    expect(cleanupComplete(plan, result)).toBe(true);
    expect(cleanupComplete(plan, { ...result, worldId: "wrong" })).toBe(false);
    expect(cleanupComplete(plan, { ...result, deletedIds: ["old", "old"] })).toBe(false);
    expect(cleanupComplete(plan, { ...result, skipped: [{ snapshotId: "old", code: "PROTECTED" }] })).toBe(false);
    expect(cleanupComplete(plan, { ...result, deletedIds: [] })).toBe(false);
    expect(cleanupComplete(plan, { ...result, deletedIds: ["keep"] })).toBe(false);
  });

  it("只向专用路由提交清单，旧服务 404 时绝不退回通用策略接口", async () => {
    const calls: unknown[] = [];
    const api = new ApiClient({ fetchImpl: async (path, init) => {
      calls.push([String(path).split("/api/v1").pop(), init?.method, JSON.parse(String(init?.body))]);
      return new Response(JSON.stringify({ error: { code: "NOT_FOUND", message: "旧版" } }), { status: 404, headers: { "Content-Type": "application/json" } });
    } });
    await expect(api.previewScheduledCleanup("a/b", input)).rejects.toMatchObject({ status: 404 });
    await expect(api.applyScheduledCleanup("a/b", input, "signature")).rejects.toMatchObject({ status: 404 });
    expect(calls).toEqual([
      ["/instances/a%2Fb/retention/scheduled-preview", "POST", input],
      ["/instances/a%2Fb/retention/scheduled-apply", "POST", { ...input, token: "signature", confirm: true }],
    ]);
  });
});
