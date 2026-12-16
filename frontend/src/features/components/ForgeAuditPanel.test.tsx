import { act, fireEvent, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, it, vi } from "vitest";
import { ApiClient } from "../../api/client";
import type { ForgeAudit, ForgeIssue, InstanceDetail, Meta } from "../../api/types";
import { ComponentsPanel } from "./ComponentsPanel";
import { forgeReport } from "./auditReport";

const meta = { canOperateInstances: true, capabilities: { forgeAudit: true, marketplace: true,
  components: { list: true, install: true, lifecycle: true } } } as Meta;
function server(type: string, loader: string | null = type) {
  return { id: "private-server", name: "私有", mcVersion: "1.21.1", state: "stopped", core: { type, loader } } as InstanceDetail;
}
const missing: ForgeIssue = { kind: "missing", modId: "waystones", dependency: "balm", required: "[21.0.59,)" };
function result(issues: ForgeIssue[] = [missing], data: Partial<ForgeAudit> = {}) {
  return { audit: { scanned: 2, recognized: 2, skipped: 0, declared: 3,
    incomplete: false, issuesTotal: issues.length, issues, ...data } };
}

function setup(core = server("neoforge"), report = result(), config = meta) {
  const api = {
    auditForgeMods: vi.fn<ApiClient["auditForgeMods"]>().mockResolvedValue(report),
    auditPlugins: vi.fn(),
    auditFabricMods: vi.fn(),
    listComponents: vi.fn(async () => ({ components: [], restartRequired: false })),
    getImportedComponentInventory: vi.fn(async () => ({ imported: null })),
    searchMarketplace: vi.fn().mockResolvedValue({ source: "modrinth", kind: "mod", canInstall: true, results: [],
      target: { id: core.id, core: core.core.type, loader: core.core.type, gameVersion: core.mcVersion } }),
    installComponent: vi.fn(),
  };
  const panel = (instance: InstanceDetail, props: Meta) =>
    <ComponentsPanel api={api as unknown as ApiClient} instance={instance} meta={props} onNotify={vi.fn()} />;
  const view = render(panel(core, config));
  return { api, change: (instance = core, next = config) => view.rerender(panel(instance, next)) };
}
const button = (name: string) => screen.getByRole("button", { name });
async function check(label = "NeoForge") {
  fireEvent.click(await screen.findByRole("button", { name: "检查 " + label + " 模组" }));
}
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); });

it("posts once with just an empty object and no redirects, cache or retry", async () => {
  const fetchImpl = vi.fn<typeof fetch>(async () => new Response("{}", { status: 503 }));
  const signal = new AbortController().signal;
  await expect(new ApiClient({ fetchImpl }).auditForgeMods("a/b", signal)).rejects.toMatchObject({ status: 503 });
  expect(fetchImpl).toHaveBeenCalledExactlyOnceWith("/api/v1/instances/a%2Fb/components/forge-audit",
    expect.objectContaining({ method: "POST", body: "{}", signal, cache: "no-store", redirect: "error" }));
});

it.each(["NeoForge", "Forge"])("checks unmanaged %s mods and prefills only on explicit request", async label => {
  const user = userEvent.setup();
  const core = server(label.toLowerCase());
  const { api } = setup(core);
  await screen.findByRole("region", { name: label + " 模组检查" });
  expect(api.auditForgeMods).not.toHaveBeenCalled();
  await check(label);
  expect(await screen.findByText("未找到前置")).toBeVisible();
  expect(screen.getByText(/模组声明 3 项/)).toBeVisible();
  expect(screen.queryByText(/内嵌模组/)).toBeNull();
  expect(screen.getByText("waystones")).toBeVisible();
  expect(screen.getByText("[21.0.59,)")).toBeVisible();
  expect(screen.getByText(/至少 21.0.59/)).toBeVisible();
  expect(api.auditForgeMods).toHaveBeenCalledExactlyOnceWith(core.id, expect.any(AbortSignal));
  expect(api.auditPlugins).not.toHaveBeenCalled();
  expect(api.auditFabricMods).not.toHaveBeenCalled();
  await user.click(button("查找前置模组"));
  const box = screen.getByRole("textbox", { name: "搜索项目" });
  expect(box).toHaveFocus();
  expect(box).toHaveValue("balm");
  expect(api.searchMarketplace).not.toHaveBeenCalled();
  await user.keyboard("{Enter}");
  expect(api.searchMarketplace).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
    q: "balm", kind: "mod", instanceId: core.id,
  }), expect.any(AbortSignal));
  expect(api.installComponent).not.toHaveBeenCalled();
});

it("requires explicit permission, the correct core and a supporting manager", async () => {
  const { change } = setup();
  await screen.findByText("检查 NeoForge 模组");
  for (const config of [{ ...meta, canOperateInstances: false }, { ...meta, canOperateInstances: undefined },
    { ...meta, capabilities: { ...meta.capabilities, forgeAudit: undefined } }]) {
    change(server("neoforge"), config);
    expect(screen.queryByText("检查 NeoForge 模组")).toBeNull();
  }
  for (const type of ["fabric", "vanilla", "paper", "folia", "quilt"]) {
    change(server(type));
    expect(screen.queryByText("开服前检查")).toBeNull();
  }
});

it("shows explicit conflicts and separates certain misses from unknown version bounds", async () => {
  setup(server("forge"), result([
    { kind: "breaks", modId: "ore", dependency: "mine", required: "(2.0,3.1]" },
    { kind: "version", modId: "mine", dependency: "minecraft", required: "[1.20,1.21)", found: "1.21.1" },
    { kind: "duplicate", modId: "stone" }, { kind: "cycle", modId: "dirt" },
    { kind: "uncertain", modId: "ore", dependency: "forge", required: "[21-beta,)" }, missing,
  ]));
  await check("Forge");
  const list = await screen.findByRole("list", { name: "模组检查项" });
  for (const text of ["声明不兼容", "版本不符", "重复 ID", "加载顺序循环", "无法判断", "未找到前置"]) {
    expect(within(list).getByText(text)).toBeVisible();
  }
  expect(screen.getByText(/至少 1.20，低于 1.21/)).toBeVisible();
  expect(screen.getByText(/高于 2.0，最高 3.1/)).toBeVisible();
  expect(screen.getByText("[21-beta,)")).toBeVisible();
  expect(screen.getByText(/部分结果/)).toBeVisible();
  expect(screen.getAllByRole("button", { name: "查找前置模组" })).toHaveLength(1);
});

it.each(["minecraft", "java", "forge", "neoforge", "javafml", "lowcodefml", "fml", "waystones"])(
  "never suggests a marketplace install of runtime or self ID %s", async dependency => {
    setup(server("forge"), result([{ ...missing, dependency }]));
    await check("Forge");
    await screen.findByText("未找到前置");
    expect(screen.queryByText("查找前置模组")).toBeNull();
  },
);

it("withholds the shortcut for skipped archives, mismatched loaders and active servers", async () => {
  const { api, change } = setup(server("neoforge"), result([missing], { recognized: 1, skipped: 1 }));
  await check();
  await screen.findByText("未找到前置");
  expect(screen.queryByText("查找前置模组")).toBeNull();
  api.auditForgeMods.mockResolvedValue(result());
  for (const instance of [server("neoforge", "forge"), { ...server("neoforge"), state: "running" as const }]) {
    change(instance);
    await check();
    await screen.findByText("未找到前置");
    expect(screen.queryByText("查找前置模组")).toBeNull();
  }
});

it("discards late replies when changing loaders", async () => {
  const { api, change } = setup();
  let reply!: (value: ReturnType<typeof result>) => void;
  api.auditForgeMods.mockImplementationOnce(() => new Promise(resolve => { reply = resolve; }));
  await check();
  const signal = api.auditForgeMods.mock.calls[0]![1];
  change(server("forge"));
  expect(signal.aborted).toBe(true);
  await act(async () => reply(result()));
  expect(screen.queryByText("waystones")).toBeNull();
});

it("filters issues across pages and copies all matching IDs without the raw version strings", async () => {
  const writeText = vi.fn().mockResolvedValue(undefined);
  vi.stubGlobal("navigator", { clipboard: { writeText } });
  setup(server("neoforge"), result([missing, ...Array.from({ length: 12 }, (_, i) =>
    ({ kind: "version" as const, modId: "example_" + i, dependency: i % 2 ? "minecraft" : "neoforge", required: "[3,4)" }))]));
  await check();
  const input = await screen.findByRole("searchbox", { name: "按模组 ID 筛选检查项" });
  fireEvent.click(button("下一页"));
  expect(screen.queryByText("waystones")).toBeNull();
  fireEvent.change(screen.getByRole("combobox", { name: "问题类型" }), { target: { value: "version" } });
  expect(screen.getByText("example_0")).toBeVisible();
  expect(screen.queryByText("waystones")).toBeNull();
  fireEvent.click(button("复制 ID 清单（12 项）"));
  await screen.findByText("已复制检查类型和相关 ID。");
  expect(writeText).toHaveBeenCalledTimes(1);
  expect(writeText.mock.calls[0]![0]).toContain("example_11 → minecraft");
  expect(writeText.mock.calls[0]![0]).not.toMatch(/waystones|balm|\[3,4\)/);
  fireEvent.change(input, { target: { value: "MINECRAFT" } });
  expect(screen.queryByText("已复制检查类型和相关 ID。")).toBeNull();
  expect(screen.queryByText("下一页")).toBeNull();
  expect(screen.getByText("example_11")).toBeVisible();
  expect(screen.queryByText("example_0")).toBeNull();
  fireEvent.change(input, { target: { value: "NoMatch" } });
  expect(button("复制 ID 清单（0 项）")).toBeDisabled();
  expect(screen.getByText("没有匹配的检查项")).toBeVisible();
  fireEvent.click(button("清除筛选"));
  expect(screen.getByText("waystones")).toBeVisible();
  expect(button("上一页")).toBeDisabled();
});

it("separates unresolved loader requirements from established issues", async () => {
  const unresolved: ForgeIssue = { kind: "uncertain", modId: "waystones", dependency: "javafml", required: "[46,)" };
  const { api } = setup(server("forge"), result([missing, unresolved]));
  await check("Forge");
  expect(await screen.findByText("部分结果 · 发现 1 项问题，另有 1 项无法判断")).toBeVisible();
  expect(screen.getByText(/这是加载器的版本要求/)).toBeVisible();
  api.auditForgeMods.mockResolvedValue(result([unresolved]));
  fireEvent.click(button("重新检查"));
  expect(await screen.findByText("部分结果 · 1 项无法判断")).toBeVisible();
  expect(screen.queryByText("查找前置模组")).toBeNull();
});

it("retains raw ranges, avoids translating complex constraints and drops unsafe expressions", () => {
  const ranges = ["[1.20.1]", "(,2.0]", "(,1.0],[1.2,)", "[21-beta,)", "/secret", "a..b", "a".repeat(129)];
  const report = forgeReport(result(ranges.map(required => ({ ...missing, required }))).audit);
  expect(report.issues.map(x => x.rangeHint)).toEqual(["仅 1.20.1", "最高 2.0", ...Array(5).fill(undefined)]);
  expect(report.issues.map(x => x.required)).toEqual([...ranges.slice(0, 4), ...Array(3).fill(undefined)]);
  expect(report.incomplete).toBe(true);
  for (const issue of [{ modId: "Private.name" }, { modId: "weird-id" }, { dependency: undefined },
    { dependency: "../file" }, { kind: "client-only" }, { kind: "constructor" }]) {
    expect(() => forgeReport(result([{ ...missing, ...issue } as ForgeIssue]).audit)).toThrow();
  }
  for (const count of [1, -1, 2.5, Number.MAX_VALUE]) {
    expect(() => forgeReport(result([missing], { declared: count }).audit)).toThrow();
  }
});
