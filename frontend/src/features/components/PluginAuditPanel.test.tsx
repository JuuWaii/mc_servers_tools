import { act, fireEvent, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, it, vi } from "vitest";
import { ApiClient } from "../../api/client";
import type { ComponentRecord, InstanceDetail, Meta, PluginAudit, PluginIssue } from "../../api/types";
import { ApiError } from "../../api/errors";
import { ComponentsPanel } from "./ComponentsPanel";
import { pluginReport } from "./auditReport";

const missing: PluginIssue = { kind: "missing", plugin: "ViaBackwards", dependency: "ViaVersion" };
const report = (issues = [missing], data: Partial<PluginAudit> = {}) => ({
  audit: { scanned: 3, recognized: 3, skipped: 0, incomplete: false, issuesTotal: issues.length, issues, ...data },
});
const meta = { canOperateInstances: true, capabilities: { pluginAudit: true, marketplace: true,
  components: { list: true, install: true, lifecycle: true, upgrade: true } } } as Meta;
const instance = { id: "private-id", name: "私人实例", mcVersion: "1.21.4", state: "stopped", core: { type: "paper" } } as InstanceDetail;
const item = { id: "ab", file: "private-name.jar", enabled: true, kind: "plugin" };
const button = (name: string | RegExp) => screen.getByRole("button", { name });
const start = async () => fireEvent.click(await screen.findByRole("button", { name: "检查插件" }));

function setup(base = instance, config = meta, components: ComponentRecord[] = [item]) {
  const api = {
    auditPlugins: vi.fn<ApiClient["auditPlugins"]>().mockResolvedValue(report()),
    auditFabricMods: vi.fn(),
    listComponents: vi.fn(async () => ({ components, restartRequired: false })),
    getImportedComponentInventory: vi.fn(async () => ({ imported: null })),
    searchMarketplace: vi.fn().mockResolvedValue({
      source: "modrinth", kind: "plugin", canInstall: true, results: [],
      target: { id: base.id, core: base.core.type, loader: base.core.type, gameVersion: base.mcVersion },
    }),
    installComponent: vi.fn(),
  };
  const page = (data: InstanceDetail, options: Meta) => <ComponentsPanel api={api as unknown as ApiClient}
    instance={data} meta={options} onNotify={vi.fn()} />;
  const view = render(page(base, config));
  return { api, change: (data = instance, options = meta) => view.rerender(page(data, options)) };
}
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); });

it("only posts an empty object for this instance, without redirects or automatic retry", async () => {
  const fetchImpl = vi.fn<typeof fetch>(async () => new Response("{}", { status: 503 }));
  const signal = new AbortController().signal;
  await expect(new ApiClient({ fetchImpl }).auditPlugins("a/b", signal)).rejects.toMatchObject({ status: 503 });
  expect(fetchImpl).toHaveBeenCalledExactlyOnceWith("/api/v1/instances/a%2Fb/components/plugin-audit",
    expect.objectContaining({ method: "POST", body: "{}", signal, cache: "no-store", redirect: "error" }));
});

it.each(["paper", "purpur", "folia"] as const)("runs on request for %s and keeps lookup local until Search", async type => {
  const server = { ...instance, core: { ...instance.core, type } };
  const user = userEvent.setup();
  const { api } = setup(server);
  await screen.findByRole("region", { name: "服务端插件检查" });
  expect(api.auditPlugins).not.toHaveBeenCalled();
  await start();
  expect(await screen.findByText("未找到前置")).toBeVisible();
  expect(screen.getByText("ViaBackwards")).toBeVisible();
  expect(api.auditPlugins).toHaveBeenCalledExactlyOnceWith(instance.id, expect.any(AbortSignal));
  expect(api.auditFabricMods).not.toHaveBeenCalled();
  const find = button("查找前置插件");
  find.focus();
  await user.keyboard("{Enter}");
  const query = screen.getByRole("textbox", { name: "搜索项目" });
  expect(query).toHaveFocus();
  expect(query).toHaveValue("ViaVersion");
  expect(query).toHaveAccessibleDescription(/前置插件名仅供搜索.*Modrinth/);
  expect(api.searchMarketplace).not.toHaveBeenCalled();
  await user.keyboard("{Enter}");
  expect(api.searchMarketplace).toHaveBeenCalledTimes(1);
  expect(JSON.stringify(api.searchMarketplace.mock.calls)).toContain("ViaVersion");
  expect(api.installComponent).not.toHaveBeenCalled();
});

it("requires the right core, the feature flag and instance operation permission", async () => {
  const { api, change } = setup();
  await screen.findByText("检查插件");
  for (const config of [{ ...meta, canOperateInstances: false }, { ...meta, canOperateInstances: undefined },
    { ...meta, capabilities: { ...meta.capabilities, pluginAudit: undefined } }]) {
    change(instance, config);
    expect(screen.queryByText("检查插件")).toBeNull();
  }
  for (const type of ["fabric", "forge", "neoforge", "vanilla"] as const) {
    change({ ...instance, core: { ...instance.core, type } });
    expect(screen.queryByText("检查插件")).toBeNull();
  }
  expect(api.auditPlugins).not.toHaveBeenCalled();
});

it("paginates findings and copies only bounded names, never filenames or server identifiers", async () => {
  const copy = vi.fn().mockResolvedValue(undefined);
  vi.stubGlobal("navigator", { clipboard: { writeText: copy } });
  const { api } = setup({ ...instance, state: "running" });
  api.auditPlugins.mockResolvedValue(report([missing, { kind: "cycle", plugin: "A", dependency: "B" },
    { kind: "folia", plugin: "C" }, ...["D","E","F","G"].map(plugin => ({ kind: "duplicate" as const, plugin }))]));
  await start();
  const list = await screen.findByRole("list", { name: "插件检查项" });
  expect(within(list).getAllByRole("listitem")).toHaveLength(6);
  expect(within(list).getByText("未声明支持 Folia")).toBeVisible();
  expect(screen.queryByText("查找前置插件")).toBeNull();
  fireEvent.click(button("下一页"));
  expect(screen.getByText("G")).toBeVisible();
  fireEvent.click(button(/复制插件名称清单/));
  await screen.findByText("已复制检查类型和插件名称。");
  const text = copy.mock.calls[0]![0];
  expect(text).toContain("未找到前置 · ViaBackwards → ViaVersion");
  expect(text).toContain("循环依赖 · A → B");
  expect(text).not.toMatch(/private|\.jar|私人实例/);
});

it("identifies incomplete scans and never offers a possibly redundant installation", async () => {
  const { api } = setup();
  api.auditPlugins.mockResolvedValue(report([missing], { recognized: 2, skipped: 1 }));
  await start();
  expect(await screen.findByText(/部分结果/)).toBeVisible();
  expect(screen.queryByText("查找前置插件")).toBeNull();
  api.auditPlugins.mockResolvedValue(report([]));
  fireEvent.click(button("重新检查"));
  await screen.findByText("已检查的声明中未发现问题");
  expect(screen.queryByText("ViaBackwards")).toBeNull();
});

it("aborts a scan and discards late results after changing instance", async () => {
  const { api, change } = setup();
  let reply!: (result: ReturnType<typeof report>) => void;
  api.auditPlugins.mockImplementationOnce(() => new Promise(resolve => { reply = resolve; }));
  await start();
  const signal = api.auditPlugins.mock.calls[0]![1];
  change({ ...instance, id: "other" });
  expect(signal.aborted).toBe(true);
  await act(async () => { reply(report()); });
  expect(screen.queryByText("ViaBackwards")).toBeNull();
});

it("jumps to registered disabled files without requesting or activating a plugin", async () => {
  const user = userEvent.setup();
  const disabled = { ...item, id: "hidden", file: "Older-Via.jar.disabled", enabled: false,
    project: { title: "ViaVersion", slug: "viaversion", id: "P1OZGk5p" }, artifactVersion: "5.7.0" };
  const { api, change } = setup(instance, meta, [item, disabled]);
  const input = await screen.findByRole("searchbox", { name: "筛选已安装组件" });
  await user.type(input, "private");
  expect(screen.queryByText(disabled.file)).toBeNull();
  await start();
  await user.click(await screen.findByRole("button", { name: "查看已禁用组件（1）" }));
  expect(input).toHaveFocus();
  expect(input).toHaveValue("");
  expect(screen.getByRole("combobox", { name: "组件启用状态" })).toHaveValue("disabled");
  expect(screen.getByText(disabled.file)).toBeVisible();
  expect(screen.queryByText(item.file)).toBeNull();
  expect(button("启用")).toBeEnabled();
  for (const keyword of ["VIAVERSION", "5.7", "p1ozgk5p", "older", "hidden"]) {
    fireEvent.change(input, { target: { value: keyword } });
    expect(screen.getByText(disabled.file)).toBeVisible();
  }
  await user.type(input, "x");
  expect(screen.getByText("没有匹配的组件")).toBeVisible();
  await user.click(button("显示全部组件"));
  expect(screen.getByText(item.file)).toBeVisible();
  expect(screen.getByText(disabled.file)).toBeVisible();
  await user.click(button("查看已禁用组件（1）"));
  expect(api.searchMarketplace).not.toHaveBeenCalled();
  expect(api.installComponent).not.toHaveBeenCalled();
  expect(api.listComponents).toHaveBeenCalledTimes(1);
  change({ ...instance, id: "next" });
  expect(await screen.findByText(item.file)).toBeVisible();
  expect(screen.queryByText("查看已禁用组件（1）")).toBeNull();
});

it("never filters a pending removal out of the list", async () => {
  setup(instance, meta, [item, { ...item, id: "pending", file: "other.jar", enabled: false, removalPending: true }]);
  expect(await screen.findByText("other.jar")).toBeVisible();
  expect(screen.queryByRole("searchbox", { name: "筛选已安装组件" })).toBeNull();
  expect(screen.queryByText("检查插件")).toBeNull();
});

it.each([
  [409, "PLUGIN_AUDIT_CHANGED", "检查期间文件或实例发生变化"],
  [503, "PLUGIN_AUDIT_TIMEOUT", "检查超时"],
  [403, "FORBIDDEN", "请核对操作权限"],
] as const)("offers specific retry guidance for %s without private server text", async (status, code, hint) => {
  const { api } = setup();
  api.auditPlugins.mockRejectedValueOnce(new ApiError({ status, code, message: "PRIVATE /data/hidden.jar" }));
  await start();
  const message = await screen.findByRole("alert");
  expect(message).toHaveTextContent(hint);
  expect(message).not.toHaveTextContent("PRIVATE");
  expect(api.auditPlugins).toHaveBeenCalledTimes(1);
  fireEvent.click(button("重试检查"));
  await screen.findByText("未找到前置");
});

it("does not display malformed server output", () => {
  for (const fields of [{ plugin: "../secret" }, { plugin: "A\nB" }, { plugin: "." }, { plugin: "A..B" }, { plugin: "--_" }, { dependency: undefined },
    { dependency: "name".repeat(30) }, { dependency: "https://invalid/" }, { kind: "toString" }]) {
    expect(() => pluginReport(report([{ ...missing, ...fields } as PluginIssue]).audit)).toThrow();
  }
  for (const fields of [{ recognized: 8 }, { recognized: 2 }, { skipped: -1 }, { issuesTotal: 0 }, { scanned: Infinity }]) {
    expect(() => pluginReport(report([missing], fields).audit)).toThrow();
  }
});
