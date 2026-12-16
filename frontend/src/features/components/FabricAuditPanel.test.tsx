import { act, fireEvent, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, it, vi } from "vitest";
import { ApiClient } from "../../api/client";
import { ApiError } from "../../api/errors";
import type { FabricAudit, FabricIssue, InstanceDetail, Meta } from "../../api/types";
import { ComponentsPanel } from "./ComponentsPanel";

const instance = { id: "private-id", name: "私人实例", mcVersion: "1.21.4", state: "stopped", core: { type: "fabric" } } as InstanceDetail;
const meta = { canOperateInstances: true, capabilities: {
  fabricAudit: true, components: { list: true, install: true, lifecycle: true, upgrade: true },
} } as Meta;
const issue: FabricIssue = { kind: "missing", modId: "sea-island", dependency: "fabric_api", required: ">=0.92.1" };
function result(issues: FabricIssue[] = [issue], overrides: Partial<FabricAudit> = {}) {
  return { audit: { scanned: 8, recognized: 8, skipped: 0, nested: 13, incomplete: false,
    issuesTotal: issues.length, issues, ...overrides } };
}
const button = (name: string | RegExp) => screen.getByRole("button", { name });
const start = async () => fireEvent.click(await screen.findByRole("button", { name: "检查 Fabric 模组" }));
const region = () => screen.getByRole("region", { name: "Fabric 模组检查" });
function setup() {
  const audit = vi.fn<ApiClient["auditFabricMods"]>().mockResolvedValue(result());
  const component = { id: "test", file: "private.jar", enabled: true, kind: "mod" };
  const client = {
    auditFabricMods: audit,
    searchMarketplace: vi.fn().mockResolvedValue({
      source: "modrinth", kind: "mod", canInstall: true,
      target: { id: instance.id, core: "fabric", loader: "fabric", gameVersion: instance.mcVersion },
      results: [{ id: "AB123456", title: "Forest API", slug: "forest", compatibleVersionId: "CD123456" }],
    }),
    planComponent: vi.fn().mockResolvedValue({ plan: {
      source: "modrinth", kind: "mod", installable: true, project: { id: "AB123456" },
      version: { id: "CD123456" }, file: { sha512: "a".repeat(128) }, blockers: [], warnings: [],
    } }),
    installComponent: vi.fn().mockResolvedValue({ operation: {
      id: "pending", state: "queued", instanceId: instance.id, kind: "components.install",
    } }),
    listComponents: vi.fn(async () => ({ components: [component], restartRequired: false })),
    componentAction: vi.fn(async () => ({ component: { ...component, enabled: false }, restartRequired: true })),
    getImportedComponentInventory: vi.fn(async () => ({ imported: null })),
  };
  const page = (data = instance, config = meta) => <ComponentsPanel api={client as unknown as ApiClient}
    instance={data} meta={config} onNotify={vi.fn()} />;
  const view = render(page());
  return { audit, client, change: (data = instance, config = meta) => view.rerender(page(data, config)) };
}
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); });

it("posts only an empty JSON object for the encoded instance with no retry", async () => {
  const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(new Response("{}", { status: 503 }));
  const signal = new AbortController().signal;
  await expect(new ApiClient({ fetchImpl }).auditFabricMods("a/b", signal)).rejects.toMatchObject({ status: 503 });
  expect(fetchImpl).toHaveBeenCalledExactlyOnceWith("/api/v1/instances/a%2Fb/components/fabric-audit",
    expect.objectContaining({ method: "POST", body: "{}", signal, cache: "no-store", redirect: "error" }));
});

it("requires Fabric, explicit operate permission and capability, never runs on mount", async () => {
  const { audit, change } = setup();
  await screen.findByText("检查 Fabric 模组");
  for (const config of [{ ...meta, canOperateInstances: false }, { ...meta, canOperateInstances: undefined },
    { ...meta, capabilities: { ...meta.capabilities, fabricAudit: undefined } }]) {
    change(instance, config);
    expect(screen.queryByText("检查 Fabric 模组")).toBeNull();
  }
  change({ ...instance, core: { ...instance.core, type: "forge" } });
  expect(screen.queryByText("检查 Fabric 模组")).toBeNull();
  expect(audit).not.toHaveBeenCalled();
});

it("shows all six kinds with distinct client, conflict range and uncertainty guidance, copies validated IDs only", async () => {
  const user = userEvent.setup();
  const { audit } = setup();
  const extra = { ...issue, line: "private", token: "secret", url: "https://test.invalid" };
  audit.mockResolvedValue(result([extra, { kind: "duplicate", modId: "map_tools" },
    { kind: "client-only", modId: "shaders" }, { kind: "breaks", modId: "alpha", dependency: "beta", required: "<2", found: "1.2" },
    { kind: "version", modId: "core", dependency: "java", required: ">=21", found: "17" },
    { kind: "uncertain", modId: "unknown", required: "/private/name", found: "x\nsecret" }], { skipped: 1, recognized: 7 }));
  (await screen.findByText("检查 Fabric 模组")).focus();
  await user.keyboard("{Enter}");
  await screen.findByText("部分结果 · 有 6 项需要核对");
  expect(audit).toHaveBeenCalledExactlyOnceWith("private-id", expect.any(AbortSignal));
  expect(region()).toHaveTextContent("顶层 JAR 8 个 · 识别 7 个 · 跳过 1 个 · 另读内嵌模组 13 个");
  expect(region()).toHaveTextContent("冲突范围 <2");
  expect(region()).toHaveTextContent("要求 >=21");
  expect(region()).toHaveTextContent("发现 17");
  expect(region()).not.toHaveTextContent(/private|secret|https|私人/);
  await user.click(button(/复制 ID 清单/));
  expect(await navigator.clipboard.readText()).toBe([
    "未找到前置 · sea-island → fabric_api", "重复 ID · map_tools", "仅客户端 · shaders",
    "声明不兼容 · alpha → beta", "版本不符 · core → java", "无法判断 · unknown",
  ].join("\n"));
});

it.each([
  [{ scanned: 0, recognized: 0, nested: 0 }, "未找到已启用的模组文件"],
  [{}, "已检查的声明中未发现问题"],
  [{ incomplete: true }, "检查不完整，暂无法判断"],
  [{ skipped: 1, recognized: 7 }, "检查不完整，暂无法判断"],
] as const)("distinguishes zero issues and missing coverage %s", async (fields, label) => {
  const { audit, client, change } = setup();
  client.listComponents.mockResolvedValue({ components: [], restartRequired: false });
  change({ ...instance, id: "empty" });
  await screen.findByText("暂无登记的组件");
  audit.mockResolvedValue(result([], fields));
  await start();
  await screen.findByText(label);
  expect(region()).toHaveTextContent("不阻止开服，也不能保证兼容");
  expect(within(region()).queryByRole("list")).toBeNull();
  expect(screen.queryByText(/复制 ID/)).toBeNull();
});

it("shows client-only declarations as informational without implying incompatibility", async () => {
  const { audit } = setup();
  audit.mockResolvedValue(result([{ kind: "client-only", modId: "night_sky" }]));
  await start();
  await screen.findByText("仅发现客户端模组提示 · 1 项");
  expect(region()).toHaveTextContent("服务端通常不会加载它");
  expect(region()).not.toHaveTextContent("声明不兼容");
});

it("pages through bounded results, labels truncation and offers a safe manual list", async () => {
  const { audit } = setup();
  vi.stubGlobal("navigator", { clipboard: { writeText: vi.fn().mockRejectedValue(new Error("/private/clipboard")) } });
  audit.mockResolvedValue(result(Array.from({ length: 100 }, (_, i) => ({ ...issue, modId: "test_" + i })), { issuesTotal: 318 }));
  await start();
  await screen.findByText(/仅展示和复制前 100 项/);
  expect(within(region()).getAllByRole("listitem")).toHaveLength(6);
  fireEvent.click(button("下一页"));
  expect(screen.queryByText("test_0")).toBeNull();
  expect(screen.getByText(/第 7–12 项/)).toHaveFocus();
  fireEvent.click(button("上一页"));
  fireEvent.click(button(/复制 ID 清单/));
  const manual = await screen.findByRole("textbox", { name: /请手动复制/ });
  expect(manual).toHaveAttribute("readonly");
  expect((manual as HTMLTextAreaElement).value.split("\n")).toHaveLength(100);
  expect((manual as HTMLTextAreaElement).value).toContain("test_99");
  expect(region()).not.toHaveTextContent("private");
  fireEvent.click(button("收起"));
  expect(button("检查 Fabric 模组")).toHaveFocus();
  expect(screen.queryByRole("textbox")).toBeNull();
});

it.each([
  { issues: [{ ...issue, kind: "constructor" }] }, { issues: [{ ...issue, modId: "../private" }] },
  { issues: [{ ...issue, dependency: "private\n" }] }, { issuesTotal: -1 }, { scanned: NaN },
  { issues: Array(101).fill(issue), issuesTotal: 101 },
])("rejects malformed or unsafe metadata %#", async fields => {
  const { audit } = setup();
  audit.mockResolvedValue(result([issue], fields as Partial<FabricAudit>));
  await start();
  expect(await screen.findByRole("alert")).not.toHaveTextContent(/private/);
  expect(screen.queryByText(/复制 ID/)).toBeNull();
});

it("does not expose failed response text or allow reuse of a previous success", async () => {
  const { audit } = setup();
  await start();
  await screen.findByText("sea-island");
  audit.mockRejectedValueOnce(new ApiError({ status: 403, code: "FORBIDDEN", message: "private" }));
  fireEvent.click(button("重新检查"));
  await screen.findByText(/请核对操作权限/);
  expect(region()).not.toHaveTextContent(/private|sea-island/);
  fireEvent.click(button("重试检查"));
  await screen.findByText("sea-island");
  expect(audit).toHaveBeenCalledTimes(3);
});

it.each(["close", "switch", "revoke", "refresh", "mutate", "revision"])("aborts and ignores stale work on %s", async mode => {
  const { audit, change } = setup();
  let finish!: () => void;
  audit.mockImplementationOnce(() => new Promise(resolve => { finish = () => resolve(result()); }));
  await start();
  const signal = audit.mock.calls[0]![1];
  fireEvent.click(button("正在检查…"));
  expect(audit).toHaveBeenCalledOnce();
  if (mode === "close") fireEvent.click(button("停止等待"));
  if (mode === "switch") change({ ...instance, id: "second" });
  if (mode === "revoke") change(instance, { ...meta, canOperateInstances: false });
  if (mode === "refresh") fireEvent.click(button("刷新"));
  if (mode === "mutate") fireEvent.click(button("禁用"));
  if (mode === "revision") change({ ...instance, updatedAtMs: 123 });
  await act(async () => finish());
  expect(signal.aborted).toBe(true);
  expect(screen.queryByText("sea-island")).toBeNull();
  expect(audit).toHaveBeenCalledOnce();
});

it("clears the old result when a deployed component changes", async () => {
  const { client } = setup();
  await start();
  await screen.findByText("sea-island");
  fireEvent.click(button("禁用"));
  await screen.findByText("检查 Fabric 模组");
  expect(client.componentAction).toHaveBeenCalledWith(instance.id, "test", "disable");
  expect(screen.queryByText("sea-island")).toBeNull();
});

const searchMeta: Meta = { ...meta, capabilities: { ...meta.capabilities, marketplace: true } };
const input = () => screen.getByRole("textbox", { name: "搜索项目" });
async function lookup() {
  const view = setup();
  view.change(instance, searchMeta);
  await start();
  const find = await screen.findByRole("button", { name: "查找前置模组" });
  find.focus();
  const user = userEvent.setup();
  await user.keyboard("{Enter}");
  return { ...view, find, user };
}

it("prefills an editable local hint, searches only on explicit confirmation and clears it on close", async () => {
  const { user, client, find } = await lookup();
  expect(region()).not.toHaveTextContent("1–1");
  expect(input()).toHaveFocus();
  expect(input()).toHaveValue("fabric_api");
  expect(input()).toHaveAccessibleDescription(/仅供搜索.*Modrinth.*来源、版本和服务端适用环境/);
  expect(button("确认安装")).toBeDisabled();
  await user.clear(input());
  await user.type(input(), "forest api");
  fireEvent.keyDown(input(), { key: "Enter", isComposing: true });
  fireEvent.keyDown(input(), { key: "Enter", repeat: true });
  await user.click(screen.getByRole("tab", { name: "本地 JAR" }));
  await user.click(screen.getByRole("tab", { name: "来源搜索" }));
  expect(client.searchMarketplace).not.toHaveBeenCalled();
  await user.click(button("搜索"));
  expect(client.searchMarketplace).toHaveBeenCalledExactlyOnceWith({
    kind: "mod", q: "forest api", instanceId: instance.id, offset: 0, verifyRelease: true,
  }, expect.any(AbortSignal));
  expect(button("生成安装计划")).toBeEnabled();
  expect(client.planComponent).not.toHaveBeenCalled();
  expect(client.installComponent).not.toHaveBeenCalled();
  await user.keyboard("{Escape}");
  expect(find).toHaveFocus();
  await user.click(button("安装组件"));
  expect(input()).toHaveValue("");
  expect(screen.queryByText(/前置 ID 仅供搜索/)).toBeNull();
  expect(client.searchMarketplace).toHaveBeenCalledOnce();
});

it("keeps the pinned install plan and confirmation separate, invalidates search when switching source", async () => {
  const { user, client } = await lookup();
  await user.keyboard("{Enter}");
  expect(client.searchMarketplace).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ q: "fabric_api" }), expect.any(AbortSignal));
  await user.click(button("生成安装计划"));
  expect(client.planComponent).toHaveBeenCalledWith(instance.id, {
    source: "modrinth", projectIdOrSlug: "AB123456", versionId: "CD123456", kind: "mod",
  });
  expect(button("确认安装")).toBeEnabled();
  await user.click(screen.getByRole("tab", { name: "本地 JAR" }));
  expect(button("确认安装")).toBeDisabled();
  await user.click(screen.getByRole("tab", { name: "来源搜索" }));
  expect(screen.queryByText("生成安装计划")).toBeNull();
  expect(client.installComponent).not.toHaveBeenCalled();
  await user.click(button("搜索"));
  await user.click(button("生成安装计划"));
  await user.click(button("确认安装"));
  expect(client.installComponent).toHaveBeenCalledExactlyOnceWith(instance.id, {
    source: "modrinth", projectIdOrSlug: "AB123456", versionId: "CD123456", kind: "mod",
    expectedSha512: "a".repeat(128), confirm: true,
  });
  expect(screen.queryByText("查找前置模组")).toBeNull();
  expect(await screen.findByText("正在排队")).toBeVisible();
});

it("does not offer a search for unresolved, unrelated or built-in IDs", async () => {
  const { change, audit } = setup();
  change(instance, searchMeta);
  audit.mockResolvedValue(result([
    { ...issue, kind: "uncertain" }, { ...issue, kind: "version" }, { ...issue, kind: "breaks" },
    { ...issue, dependency: undefined }, { ...issue, dependency: "minecraft" }, { ...issue, dependency: "fabricloader" },
  ]));
  await start();
  await screen.findByText("检查详情");
  expect(screen.queryByText("查找前置模组")).toBeNull();
  audit.mockResolvedValue(result([issue], { skipped: 2, recognized: 6, incomplete: true }));
  fireEvent.click(button("重新检查"));
  await screen.findByText("fabric_api");
  expect(screen.queryByText("查找前置模组")).toBeNull();
});

it.each(["running", "revoked", "marketplace", "install", "switch", "loader"])(
  "does not retain the prefill when the target or access changes: %s", async reason => {
    const { change, client } = await lookup();
    expect(input()).toHaveValue("fabric_api");
    const next = { ...searchMeta, capabilities: { ...searchMeta.capabilities } };
    const target = { ...instance };
    if (reason === "running") target.state = "running";
    if (reason === "switch") target.id = "different";
    if (reason === "loader") target.core = { ...instance.core, loader: "forge" };
    if (reason === "revoked") next.canOperateInstances = false;
    if (reason === "marketplace") next.capabilities.marketplace = false;
    if (reason === "install") next.capabilities.components = { ...meta.capabilities.components!, install: false };
    change(target, next);
    expect(screen.queryByRole("dialog")).toBeNull();
    if (reason !== "revoked") {
      if (screen.queryByText("检查 Fabric 模组") || !screen.queryByText("检查详情")) await start();
      await screen.findByText("检查详情");
      if (reason !== "switch") expect(screen.queryByText("查找前置模组")).toBeNull();
    }
    change(instance, searchMeta);
    await screen.findByText("private.jar");
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(client.searchMarketplace).not.toHaveBeenCalled();
  },
);
