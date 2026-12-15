import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { expect, it, vi } from "vitest";
import type { ApiClient } from "../../api/client";
import { ApiError } from "../../api/errors";
import type { AvailableComponentUpdate, ComponentRecord, ComponentUpdate, InstanceDetail, Meta } from "../../api/types";
import { ComponentsPanel } from "./ComponentsPanel";
import { checkedBatch } from "./updateReview";

const instance = { id: "a", state: "stopped", mcVersion: "1.21.4", core: { type: "paper" } } as InstanceDetail;
const meta = { canOperateInstances: true, capabilities: {
  componentUpdates: true, components: { list: true, install: true, upgrade: true, lifecycle: true },
} } as Meta;
function record(i: number): ComponentRecord {
  const id = "P" + String(i).padStart(7, "0");
  return { id: "modrinth:" + id, file: "private-" + i + ".jar", source: "modrinth", kind: "plugin",
    project: { id, title: "插件 " + i }, version: "1.0.0", sha256: "a".repeat(64),
    artifact: { hashes: { sha512: "b".repeat(128) }, upstream: { versionId: "Older001" } } };
}
const first = record(1);
const candidate = { projectId: first.project!.id!, versionId: "Newer001", version: "2.0.0",
  publishedAt: "2026-03-11T12:00:00Z", size: 5000, sha512: "d".repeat(128) };
const available: AvailableComponentUpdate = { status: "available", componentId: first.id, currentSha256: first.sha256!, candidate };
const plan = { installable: true, source: "modrinth", kind: "plugin", project: { id: candidate.projectId },
  version: { id: candidate.versionId, versionNumber: candidate.version }, file: { sha512: candidate.sha512, size: 5000 },
  blockers: [] as { code: string; message: string }[], warnings: [] };
const button = (name: string) => screen.getByRole("button", { name });
function setup(records = [first], initial = instance, session = meta) {
  const api = {
    listComponents: vi.fn(async () => ({ components: records })),
    getImportedComponentInventory: vi.fn(async () => ({ imported: null })),
    checkComponentUpdates: vi.fn(async (_id: string, _ids: string[], _signal: AbortSignal): Promise<{ items: ComponentUpdate[] }> => ({ items: [available] })),
    planComponent: vi.fn(async () => ({ plan })),
    upgradeComponent: vi.fn(async () => ({ operation: { id: "op", instanceId: "a", kind: "components.upgrade", state: "succeeded" } })),
    installComponent: vi.fn(), componentAction: vi.fn(),
  };
  const notify = vi.fn();
  const panel = (target: InstanceDetail, permissions: Meta) =>
    <ComponentsPanel api={api as unknown as ApiClient} meta={permissions} instance={target} onNotify={notify} />;
  const user = userEvent.setup();
  const view = render(panel(initial, session));
  const change = (target = instance, permissions = meta) => view.rerender(panel(target, permissions));
  const check = async () => user.click(await screen.findByRole("button", { name: "检查更新" }));
  const preview = async () => user.click(await screen.findByRole("button", { name: "查看升级计划" }));
  return { api, notify, user, change, check, preview };
}

it("completes a prerequisite and still requires the exact original upgrade including its old file hash", async () => {
  const { api, check, preview, user } = setup();
  const blocked = { ...plan, installable: false, blockers: [{ code: "DEPENDENCY_MISSING", message: "缺少前置" }],
    dependencies: { missing: [{ projectId: "Library1", type: "required", installed: false }] } };
  const dep = { ...plan, project: { id: "Library1" }, newProjectOnly: true,
    file: { sha512: "e".repeat(128), size: 990 }, version: { id: "LibVers1", versionNumber: "1" } };
  api.planComponent.mockResolvedValueOnce({ plan: blocked }).mockResolvedValueOnce({ plan: dep });
  api.installComponent.mockResolvedValueOnce({ operation: { id: "pre", instanceId: "a", kind: "components.install", state: "succeeded" } });
  await check();
  await preview();
  expect(button("确认升级")).toBeDisabled();
  await user.click(button("查看前置 Library1"));
  await user.click(button("确认安装此前置"));
  await waitFor(() => expect(button("确认升级")).toBeEnabled());
  expect(api.planComponent).toHaveBeenLastCalledWith("a", {
    source: "modrinth", kind: "plugin", versionId: candidate.versionId, projectIdOrSlug: candidate.projectId,
  });
  expect(api.upgradeComponent).not.toHaveBeenCalled();
  await user.click(button("确认升级"));
  expect(api.upgradeComponent).toHaveBeenCalledExactlyOnceWith("a", first.id, {
    expectedCurrentSha256: first.sha256, expectedSha512: candidate.sha512, versionId: candidate.versionId, confirm: true,
  });
});

it("requires a deliberate check, a separate pinned plan, then an exact confirmation before the original task flow", async () => {
  const { api, notify, user, check, preview } = setup([first, { ...record(2), source: "local" }, { ...record(3), project: null }]);
  await screen.findByText(/另有 2 项/);
  expect(api.checkComponentUpdates).not.toHaveBeenCalled();
  await check();
  expect(api.checkComponentUpdates).toHaveBeenCalledWith("a", [first.id], expect.any(AbortSignal));
  expect(api.planComponent).not.toHaveBeenCalled();
  expect(screen.getByText("2.0.0").parentElement).toHaveTextContent("1.0.0 → 2.0.0");
  await preview();
  expect(api.planComponent).toHaveBeenCalledWith("a", { source: "modrinth", projectIdOrSlug: candidate.projectId,
    versionId: candidate.versionId, kind: "plugin" }, expect.any(AbortSignal));
  const dialog = await screen.findByRole("dialog");
  const details = dialog.querySelector("details")!;
  expect(details.open).toBe(false);
  expect(dialog).toHaveTextContent("当前版本");
  expect(dialog).toHaveTextContent("新版本");
  await user.click(within(dialog).getByText("文件与 SHA-512 校验值"));
  expect(details.open).toBe(true);
  expect(details).toHaveTextContent(available.currentSha256);
  expect(dialog).toHaveTextContent(candidate.sha512);
  expect(dialog).toHaveTextContent(candidate.versionId);
  expect(api.upgradeComponent).not.toHaveBeenCalled();
  await user.keyboard("{Escape}");
  expect(button("查看升级计划")).toHaveFocus();
  expect(api.upgradeComponent).not.toHaveBeenCalled();
  await preview();
  await user.click(button("确认升级"));
  expect(api.upgradeComponent).toHaveBeenCalledOnce();
  expect(api.upgradeComponent).toHaveBeenCalledWith("a", first.id, {
    versionId: candidate.versionId, expectedCurrentSha256: first.sha256, expectedSha512: candidate.sha512, confirm: true,
  });
  await waitFor(() => expect(notify).toHaveBeenCalledWith("组件升级完成，下次开服时生效。"));
  expect(screen.queryByText("2.0.0")).toBeNull();
  expect(api.checkComponentUpdates).toHaveBeenCalledOnce();
  expect(api.installComponent).not.toHaveBeenCalled();
  expect(api.componentAction).not.toHaveBeenCalled();
});

it("checks consecutive batches by ID despite reordered responses and separates unknowns from current", async () => {
  const records = Array.from({ length: 17 }, (_, i) => record(i + 1));
  const { api, user, check } = setup(records);
  api.checkComponentUpdates.mockImplementation(async (_, ids) => ({
    items: ids.map((componentId, i): ComponentUpdate => componentId === first.id ? available : {
      componentId, status: (["current", "unavailable", "unverified", "unsupported"] as const)[i % 4]!,
    }).reverse(),
  }));
  await check();
  expect(api.checkComponentUpdates.mock.calls.map(call => call[1])).toEqual([records.slice(0, 16).map(c => c.id), [records[16]!.id]]);
  const panel = within(screen.getByRole("region", { name: "组件更新" }));
  expect(panel.getByRole("status")).toHaveTextContent("已检查 17 / 17 项 · 1 项有更新 · 12 项未能判断");
  expect(panel.getAllByRole("listitem")).toHaveLength(6);
  expect(panel.getAllByRole("listitem")[0]).toHaveTextContent("插件 1");
  await user.click(panel.getByText(/查看更多结果/));
  await user.click(panel.getByText(/查看更多结果/));
  expect(panel.getAllByRole("listitem")).toHaveLength(17);
  expect(panel.getAllByText("未发现更新的兼容正式版")).toHaveLength(4);
  expect(api.checkComponentUpdates).toHaveBeenCalledTimes(2);
  expect(api.planComponent).not.toHaveBeenCalled();
});

it("retries just failed lookups in groups of four and never re-queries an unverified file or a confirmed result", async () => {
  const records = Array.from({ length: 12 }, (_, i) => record(i + 1));
  const { api, user, check } = setup(records);
  const reasons = ["timeout", "network", "rate-limit", undefined, "timeout", "network", "unpublished", "not-found"] as const;
  api.checkComponentUpdates.mockResolvedValueOnce({ items: [
    available,
    ...records.slice(1, 9).map(({ id }, i): ComponentUpdate => ({ componentId: id, status: "unavailable", reason: reasons[i] })),
    { componentId: records[9]!.id, status: "current" },
    { componentId: records[10]!.id, status: "unverified" },
    { componentId: records[11]!.id, status: "unsupported" },
  ].reverse() as ComponentUpdate[] });
  api.checkComponentUpdates.mockImplementation(async (_, ids) => ({
    items: ids.map((componentId): ComponentUpdate => ({ componentId, status: "current" })).reverse(),
  }));
  await check();
  const panel = within(screen.getByRole("region", { name: "组件更新" }));
  expect(panel.getByRole("status")).toHaveTextContent("已检查 12 / 12 项 · 1 项有更新 · 10 项未能判断");
  expect(api.checkComponentUpdates).toHaveBeenCalledOnce();
  await user.selectOptions(panel.getByRole("combobox"), "review");
  expect(panel.getAllByRole("listitem")).toHaveLength(4);
  expect(panel.getByText(/未找到此项目/)).toBeVisible();
  expect(panel.getByText(/暂未公开/)).toBeVisible();
  await user.selectOptions(panel.getByRole("combobox"), "retry");
  expect(panel.getAllByRole("listitem")).toHaveLength(6);
  expect(panel.getByText(/来源限制/)).toBeVisible();
  expect(panel.getAllByText(/查询超时/)).toHaveLength(2);
  expect(api.checkComponentUpdates).toHaveBeenCalledOnce();
  await user.click(button("补查 6 项"));
  expect(api.checkComponentUpdates.mock.calls.slice(1).map(call => call[1])).toEqual([
    records.slice(1, 5).map(c => c.id), records.slice(5, 7).map(c => c.id),
  ]);
  expect(panel.getByRole("status")).toHaveTextContent("已检查 12 / 12 项 · 1 项有更新 · 4 项未能判断");
  expect(button("重新检查")).toHaveFocus();
  expect(button("查看升级计划")).toBeVisible();
  expect(panel.queryByRole("button", { name: /补查/ })).toBeNull();
  await user.selectOptions(panel.getByRole("combobox"), "current");
  expect(panel.getAllByRole("listitem")).toHaveLength(6);
  await user.click(panel.getByText("查看更多结果（余 1 项）"));
  expect(panel.getAllByRole("listitem")).toHaveLength(7);
  expect(api.planComponent).not.toHaveBeenCalled();
  expect(api.upgradeComponent).not.toHaveBeenCalled();
});

it("combines missing and failed checks after an interrupted page, preserves order and never loops", async () => {
  const records = Array.from({ length: 21 }, (_, i) => record(i + 1));
  const { api, user, check } = setup(records);
  api.checkComponentUpdates.mockImplementationOnce(async (_, ids) => ({
    items: ids.map((componentId, i): ComponentUpdate => i === 0 ? available : {
      componentId, status: i === 3 ? "unavailable" : "current",
    }),
  })).mockRejectedValueOnce(new ApiError({ status: 503, code: "COMPONENT_UPDATE_TIMEOUT", message: "raw diagnostic" }))
    .mockImplementation(async (_, ids) => ({
      items: ids.map((componentId): ComponentUpdate => ({ componentId, status: componentId === records[3]!.id ? "unavailable" : "current" })),
    }));
  await check();
  expect(screen.getByText(/这批查询超时/)).toBeVisible();
  expect(screen.queryByText(/raw diagnostic/)).toBeNull();
  expect(screen.getByText(/只补查这些项/)).toHaveTextContent("查询失败 1 项，尚无结果 5 项");
  await user.click(button("补查 6 项"));
  expect(api.checkComponentUpdates.mock.calls.slice(2).map(call => call[1])).toEqual([
    [records[3]!.id, ...records.slice(16, 19).map(c => c.id)], records.slice(19).map(c => c.id),
  ]);
  expect(button("补查 1 项")).toBeVisible();
  const panel = within(screen.getByRole("region", { name: "组件更新" }));
  expect(panel.getByRole("status")).toHaveTextContent("已检查 21 / 21 项 · 1 项有更新 · 1 项未能判断");
  await user.click(button("清除检查结果"));
  expect(panel.queryByRole("button", { name: /补查/ })).toBeNull();
  expect(api.planComponent).not.toHaveBeenCalled();
});

it("shrinks even the first batch after a timeout and stops without merging a cancelled reply", async () => {
  const { api, user, check } = setup(Array.from({ length: 8 }, (_, i) => record(i + 1)));
  let release!: (value: { items: ComponentUpdate[] }) => void;
  api.checkComponentUpdates.mockRejectedValueOnce(new ApiError({ status: 503, code: "COMPONENT_UPDATE_TIMEOUT", message: "raw" }))
    .mockImplementationOnce(() => new Promise(resolve => { release = resolve; }));
  await check();
  await user.click(button("补查 8 项"));
  expect(screen.getByText("正在补查第 1 批，共 2 批…")).toBeVisible();
  const [, ids, signal] = api.checkComponentUpdates.mock.calls[1]!;
  expect(ids).toHaveLength(4);
  await user.click(button("停止检查"));
  expect(signal.aborted).toBe(true);
  await act(async () => release({ items: ids.map(componentId => ({ componentId, status: "current" })) }));
  expect(api.checkComponentUpdates).toHaveBeenCalledTimes(2);
  expect(button("补查 8 项")).toBeVisible();
  expect(screen.queryByText(/已检查 4/)).toBeNull();
});

it("keeps incomplete or out-of-scope replies out of partial results and clears on revoked access", async () => {
  const { api, user, check } = setup([first, record(2)]);
  api.checkComponentUpdates.mockResolvedValueOnce({ items: [available, {
    componentId: record(2).id, status: "unavailable", reason: "private response" as "timeout",
  }] }).mockResolvedValueOnce({ items: [available] })
    .mockRejectedValueOnce(new ApiError({ status: 403, code: "FORBIDDEN", message: "raw" }));
  await check();
  expect(screen.queryByText(/private response/)).toBeNull();
  await user.click(button("补查 1 项"));
  expect(button("查看升级计划")).toBeVisible();
  expect(screen.getByText(/未取得有效结果/)).toBeVisible();
  await user.click(button("补查 1 项"));
  expect(screen.queryByText("查看升级计划")).toBeNull();
  expect(screen.queryByRole("button", { name: /补查/ })).toBeNull();
  expect(screen.getByText(/核对操作权限/)).toBeVisible();
  expect(api.planComponent).not.toHaveBeenCalled();
});

it("shows partial coverage if a later batch fails and drops stale results when retrying", async () => {
  const { api, check, user } = setup(Array.from({ length: 17 }, (_, i) => record(i + 1)));
  api.checkComponentUpdates.mockImplementationOnce(async (_, ids) => ({
    items: ids.map(componentId => ({ componentId, status: "current" })),
  })).mockRejectedValueOnce(new Error("raw path")).mockRejectedValueOnce(new ApiError({ code: "MISSING", message: "raw", status: 404 }));
  await check();
  expect(screen.getByText(/已检查 16/)).toHaveTextContent("1 项尚无结果");
  await user.click(button("重新检查"));
  expect(screen.queryByText(/已检查 16/)).toBeNull();
  expect(screen.getByText(/核对管理器版本/)).toBeVisible();
  expect(screen.queryByText(/raw/)).toBeNull();
});

it.each(["cancel", "switch", "refresh", "revoke", "install"] as const)("discards late checks on %s", async action => {
  const { api, user, change, check } = setup();
  let finish!: (value: { items: ComponentUpdate[] }) => void;
  api.checkComponentUpdates.mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
  await check();
  const signal = api.checkComponentUpdates.mock.calls[0]![2];
  if (action === "switch") change({ ...instance, id: "b" });
  if (action === "revoke") change(instance, { ...meta, canOperateInstances: false });
  if (action === "refresh") await user.click(button("刷新"));
  if (action === "cancel") await user.click(button("停止检查"));
  if (action === "install") await user.click(button("安装组件"));
  expect(signal.aborted).toBe(true);
  await act(async () => finish({ items: [available] }));
  expect(screen.queryByText("查看升级计划")).toBeNull();
  expect(api.checkComponentUpdates).toHaveBeenCalledOnce();
});

it("requires explicit permission and capability, allows reading while running but no upgrades", async () => {
  const { api, user, change, check } = setup([first], { ...instance, state: "running" });
  await check();
  expect(screen.getByText(/请先停服，再重新检查/)).toBeVisible();
  expect(screen.queryByText("查看升级计划")).toBeNull();
  change(instance, { ...meta, capabilities: { ...meta.capabilities, componentUpdates: undefined } });
  await user.click(button("刷新"));
  await waitFor(() => expect(api.listComponents.mock.calls.length).toBeGreaterThan(1));
  expect(screen.queryByText("检查更新")).toBeNull();
  change(instance, { ...meta, canOperateInstances: undefined });
  expect(screen.queryByText("检查更新")).toBeNull();
  expect(api.checkComponentUpdates).toHaveBeenCalledOnce();
  expect(api.planComponent).not.toHaveBeenCalled();
});

it("drops late plans on revision change and a reviewed selection on losing upgrade permission", async () => {
  const { api, change, check, preview } = setup();
  let finish!: (value: { plan: typeof plan }) => void;
  api.planComponent.mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
  await check();
  await preview();
  change({ ...instance, mcVersion: "1.21.5" });
  await act(async () => finish({ plan }));
  expect(screen.queryByRole("dialog")).toBeNull();
  await check();
  await preview();
  expect(button("确认升级")).toBeEnabled();
  change({ ...instance, mcVersion: "1.21.5" }, { ...meta, capabilities: {
    ...meta.capabilities, components: { ...meta.capabilities.components!, upgrade: false },
  } });
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(api.upgradeComponent).not.toHaveBeenCalled();
});

it.each([
  { project: { id: "Other001" } }, { version: { ...plan.version, id: "Other002" } },
  { file: { ...plan.file, sha512: "0".repeat(128) } }, { kind: "mod" },
])("refuses a mismatched plan %j", async patch => {
  const { api, check, preview } = setup();
  api.planComponent.mockResolvedValueOnce({ plan: { ...plan, ...patch } });
  await check();
  await preview();
  expect(screen.getByText(/无法核对计划/)).toBeVisible();
  expect(screen.queryByText("确认升级")).toBeNull();
  expect(api.upgradeComponent).not.toHaveBeenCalled();
});

it("does not recommend changes to the same release, same content, another project or an unverified local record", () => {
  for (const patch of [{ versionId: "Older001" }, { sha512: "b".repeat(128) }, { version: "1.0.0" },
    { projectId: "Other001" }, { versionId: "" }, { size: -2 }, { publishedAt: "bad" }]) {
    expect(checkedBatch([first], [{ ...available, candidate: { ...candidate, ...patch } }])[0]!.update.status).toBe("unverified");
  }
  expect(checkedBatch([first], [{ ...available, currentSha256: "e".repeat(64) }])[0]!.update.status).toBe("unverified");
  expect(() => checkedBatch([first, record(2)], [available, available])).toThrow();
  expect(() => checkedBatch([first], [])).toThrow();
});

it("retains the original plan blockers and does not allow a blocked upgrade", async () => {
  const { api, check, preview } = setup();
  api.planComponent.mockResolvedValueOnce({ plan: { ...plan, installable: false,
    blockers: [{ code: "MISSING", message: "缺少所需的前置组件" }],
  } });
  await check();
  await preview();
  expect(await screen.findByText(/缺少所需的前置组件/)).toBeVisible();
  expect(button("确认升级")).toBeDisabled();
  expect(api.upgradeComponent).not.toHaveBeenCalled();
});

it("does not resubmit a rejected confirmation or fall back to the legacy body", async () => {
  const { api, user, check, preview } = setup();
  api.upgradeComponent.mockRejectedValueOnce(new ApiError({ code: "STALE", status: 409, message: "private detail" }));
  await check();
  await preview();
  await user.click(button("确认升级"));
  expect(await screen.findByText(/重新检查版本与文件/)).toBeVisible();
  expect(screen.queryByText(/private detail/)).toBeNull();
  await user.click(within(screen.getByRole("dialog")).getByText("关闭"));
  expect(screen.queryByText("查看升级计划")).toBeNull();
  expect(api.upgradeComponent).toHaveBeenCalledOnce();
});
