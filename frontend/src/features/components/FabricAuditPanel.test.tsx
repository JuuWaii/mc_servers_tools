import { act, fireEvent, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, it, vi } from "vitest";
import { ApiClient } from "../../api/client";
import { ApiError } from "../../api/errors";
import type { FabricAudit, FabricIssue, InstanceDetail, Meta } from "../../api/types";
import { ComponentsPanel } from "./ComponentsPanel";

const instance = { id: "private-id", name: "私人实例", state: "stopped", core: { type: "fabric" } } as InstanceDetail;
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
  await screen.findByText("部分结果 · 6 项需核对");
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
