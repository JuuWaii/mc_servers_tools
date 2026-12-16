import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { ApiError, NetworkError } from "../../api/errors";
import type { ApiClient } from "../../api/client";
import type { InstanceSummary } from "../../api/types";
import { MarketplacePage } from "./MarketplacePage";
import type { MarketplaceInstallLookup, MarketplaceSearchResponse } from "./types";

const ID = "00000000-0000-4000-8000-000000000001";
const NEW_ID = "00000000-0000-4000-8000-000000000002";
const PROJECT = "Ab123CdE";
const VERSION = "aB12CD3e";
const sha512 = "cd".repeat(64);
const sha1 = "ab".repeat(20);
const file = { fileName: "release.jar", size: 200, url: "https://cdn.modrinth.com/release.jar", sha512, sha1 };
const instance = { id: ID, name: "Synthetic Paper", state: "stopped", mcVersion: "1.21.4", core: "paper" } as InstanceSummary;
const target = { id: ID, name: instance.name, state: "stopped", gameVersion: instance.mcVersion, core: "paper", loader: "paper" };
const item = { id: PROJECT, slug: "demo", title: "Demo Resource", serverSide: "required", license: "MIT" };
const project = { id: PROJECT, slug: item.slug, title: item.title, license: { id: "MIT" } };
const version = { id: VERSION, name: "Demo release", versionNumber: "1.0.0" };

function setup(recoveryScope?: string) {
  const searchMarketplace = vi.fn<ApiClient["searchMarketplace"]>(async ({ kind, instanceId }) => ({
    kind, source: "modrinth", target: instanceId ? target : null, canInstall: true,
    incompatibility: null, results: [item], offset: 0, limit: 20, totalHits: 1,
  }));
  const planComponent = vi.fn<ApiClient["planComponent"]>(async () => ({ plan: {
    installable: true, source: "modrinth", project, version, file, gameVersions: ["1.21.4", "1.21.5"],
    loaders: ["bukkit", "paper"], blockers: [], warnings: [],
  } }));
  const planMarketplacePack = vi.fn<ApiClient["planMarketplacePack"]>(async (_project, _target, gameVersion, loader) => ({ plan: {
    project, version, artifact: { ...file, fileName: "release.mrpack", hashes: { sha512, sha1 } }, gameVersion: gameVersion ?? "1.21.4",
    loaders: [loader ?? "fabric"], loader: loader ?? null, target: "new-instance", canImport: true, warnings: [], serverSide: "required",
  } }));
  const installComponent = vi.fn<ApiClient["installComponent"]>(async () => ({
    operation: { id: "op-component", kind: "components.install", instanceId: ID, state: "succeeded" },
  }));
  const importMarketplacePack = vi.fn<ApiClient["importMarketplacePack"]>(async () => ({
    operation: { id: "op-pack", kind: "import.commit", state: "succeeded", result: { instanceId: NEW_ID } },
  }));
  const getMarketplaceInstallAttempt = vi.fn(async (_key: string): Promise<MarketplaceInstallLookup> => ({
    operation: { id: "op-recovered", kind: "import.commit", state: "succeeded", result: { instanceId: NEW_ID } },
    retryable: false,
  }));
  const onOpen = vi.fn();
  const onInstalled = vi.fn();
  const listCustomSources = vi.fn(async () => ({ sources: [], canManage: false }));
  const api = { searchMarketplace, planComponent, planMarketplacePack, installComponent, importMarketplacePack, getMarketplaceInstallAttempt, listCustomSources } as unknown as ApiClient;
  const view = (active: boolean, mount = 0) => <MarketplacePage key={mount} api={api} available active={active}
    recoveryScope={recoveryScope} instances={[instance]} onOpen={onOpen} onInstalled={onInstalled} />;
  const { rerender } = render(view(true));
  return { searchMarketplace, planComponent, planMarketplacePack, installComponent, importMarketplacePack,
    getMarketplaceInstallAttempt, onOpen, onInstalled, showMarket: (active: boolean) => rerender(view(active)),
    reloadMarket: () => rerender(view(true, 1)) };
}

describe("Modrinth marketplace", () => {
  it("recovers the accepted install after a lost response and page reload without another POST", async () => {
    const user = userEvent.setup();
    const api = setup("market-test-recovery");
    api.importMarketplacePack.mockRejectedValueOnce(new NetworkError("fixture response was dropped"));
    await user.click(screen.getByRole("button", { name: "搜索 Modrinth" }));
    await user.click(await screen.findByRole("button", { name: /查看安装计划/ }));
    await screen.findByText(sha512);
    await user.click(screen.getByRole("checkbox", { name: /导入为上述新实例/ }));
    await user.click(screen.getByRole("button", { name: "确认下载并创建实例" }));
    await waitFor(() => expect(api.importMarketplacePack).toHaveBeenCalledTimes(1));
    api.reloadMarket();
    const tasks = await screen.findByRole("region", { name: "安装任务" });
    await within(tasks).findByText("新实例已创建。");
    expect(api.getMarketplaceInstallAttempt).toHaveBeenCalledWith(expect.stringMatching(/^[0-9a-f-]{36}$/));
    expect(api.importMarketplacePack).toHaveBeenCalledTimes(1);
    await user.click(within(tasks).getByRole("button", { name: "打开新实例" }));
    expect(api.onOpen).toHaveBeenCalledWith(NEW_ID, "overview");
  });

  it("continues a missing submission only when asked and reuses the confirmed body and key", async () => {
    const user = userEvent.setup();
    const api = setup("market-test-missing");
    api.importMarketplacePack.mockRejectedValueOnce(new NetworkError("fixture request was dropped"));
    api.getMarketplaceInstallAttempt.mockRejectedValue(new ApiError({ status: 404, code: "MARKETPLACE_ATTEMPT_NOT_FOUND", message: "安装任务不存在" }));
    await user.click(screen.getByRole("button", { name: "搜索 Modrinth" }));
    await user.click(await screen.findByRole("button", { name: /查看安装计划/ }));
    await screen.findByText(sha512);
    await user.click(screen.getByRole("checkbox", { name: /导入为上述新实例/ }));
    await user.click(screen.getByRole("button", { name: "确认下载并创建实例" }));
    await user.click(screen.getByRole("button", { name: /^关闭$/ }));
    const tasks = await screen.findByRole("region", { name: "安装任务" });
    const resume = await within(tasks).findByRole("button", { name: "继续原提交" });
    expect(api.importMarketplacePack).toHaveBeenCalledTimes(1);
    await user.click(resume);
    await within(tasks).findByText("新实例已创建。");
    expect(api.importMarketplacePack).toHaveBeenCalledTimes(2);
    expect(api.importMarketplacePack.mock.calls[0]).toEqual(api.importMarketplacePack.mock.calls[1]);
  });

  it.each([true, false])("allows a new key only for a failed task with retryable=%s", async (retryable) => {
    const user = userEvent.setup();
    const api = setup(`market-test-retry-${retryable}`);
    api.importMarketplacePack.mockResolvedValueOnce({
      operation: { id: "failed-op", kind: "import.commit", state: "failed", error: { code: "ECONNRESET", message: "https://example.invalid/secret/path" } }, retryable,
    });
    await user.click(screen.getByRole("button", { name: "搜索 Modrinth" }));
    await user.click(await screen.findByRole("button", { name: /查看安装计划/ }));
    await screen.findByText(sha512);
    await user.click(screen.getByRole("checkbox", { name: /导入为上述新实例/ }));
    await user.click(screen.getByRole("button", { name: "确认下载并创建实例" }));
    await screen.findByText("安装失败。");
    expect(screen.getByText(/下载连接中断/)).toBeVisible();
    expect(screen.queryByText(/secret/)).toBeNull();
    expect(Boolean(screen.queryByText(/请先核对实例列表/))).toBe(!retryable);
    const retry = screen.queryByRole("button", { name: "重新发起安装" });
    if (retryable) {
      await user.click(retry!);
      await screen.findByText("新实例已创建。");
      expect(api.importMarketplacePack).toHaveBeenCalledTimes(2);
      expect(api.importMarketplacePack.mock.calls[1]?.[0]).toEqual(api.importMarketplacePack.mock.calls[0]?.[0]);
      expect(api.importMarketplacePack.mock.calls[1]?.[1]).not.toBe(api.importMarketplacePack.mock.calls[0]?.[1]);
    } else {
      expect(retry).not.toBeInTheDocument();
      expect(api.importMarketplacePack).toHaveBeenCalledTimes(1);
    }
  });

  it("resets confirmation when switching channels and installs only the rechecked version", async () => {
    const user = userEvent.setup(), api = setup("market-test-release-pick");
    const stable = { id: VERSION, version: version.versionNumber, publishedAt: "2026-01-01T07:00:00Z", size: file.size, sha512, channel: "release" } as const;
    const beta = { ...stable, id: "Beta0001", version: "1.1.0-test", channel: "beta", sha512: "a".repeat(128) } as const;
    api.searchMarketplace.mockResolvedValueOnce({ kind: "plugin", source: "modrinth", target, canInstall: true,
      incompatibility: null, results: [{ ...item, compatibleVersionId: VERSION, compatibleVersions: [stable, beta] }],
      offset: 0, limit: 20, totalHits: 1 });
    api.planComponent.mockImplementation(async (_, body) => {
      const row = body.versionId === VERSION ? stable : beta;
      return { plan: { source: "modrinth", installable: true, kind: "plugin", project,
        version: { id: row.id, versionNumber: row.version, channel: row.channel }, file: { ...file, sha512: row.sha512 },
        blockers: [], warnings: [] } };
    });
    await user.selectOptions(screen.getByLabelText("资源类型"), "plugin");
    await user.selectOptions(screen.getByLabelText("安装目标实例"), ID);
    await user.click(screen.getByLabelText("核对兼容发行文件"));
    await user.click(screen.getByRole("button", { name: "搜索 Modrinth" }));
    await user.click(await screen.findByRole("button", { name: /查看安装计划/ }));
    await user.click(await screen.findByText("来源与文件校验"));
    expect(await screen.findByText(sha512)).toBeVisible();
    await user.click(screen.getByRole("checkbox", { name: /安装到所选实例/ }));
    const submit = screen.getByRole("button", { name: "确认下载并安装组件" });
    expect(submit).toBeEnabled();
    await user.selectOptions(screen.getByLabelText("安装版本"), beta.id);
    expect(submit).toBeDisabled();
    await user.click(await screen.findByText("来源与文件校验"));
    expect(await screen.findByText(beta.sha512)).toBeVisible();
    expect(screen.queryByText(sha512)).toBeNull();
    expect(screen.getByText(/这是测试版本/)).toBeVisible();
    expect(api.installComponent).not.toHaveBeenCalled();
    await user.click(screen.getByRole("checkbox", { name: /安装到所选实例/ }));
    await user.click(submit);
    expect(api.installComponent).toHaveBeenCalledExactlyOnceWith(ID, {
      source: "modrinth", kind: "plugin", projectIdOrSlug: PROJECT, versionId: beta.id,
      expectedSha512: beta.sha512, confirm: true,
    }, expect.any(String));
  });

  it("searches using a selected instance and submits the reviewed exact component after confirmation", async () => {
    const user = userEvent.setup();
    const api = setup();
    await user.selectOptions(screen.getByLabelText("资源类型"), "plugin");
    const search = screen.getByRole("button", { name: "搜索 Modrinth" });
    expect(search).toBeDisabled();
    await user.selectOptions(screen.getByLabelText("安装目标实例"), ID);
    await user.type(screen.getByLabelText("搜索名称"), "demo");
    await user.click(search);
    expect(screen.getByText(/按 Minecraft 1\.21\.4 · Paper 筛选/)).toBeVisible();
    await user.click(await screen.findByRole("button", { name: /查看安装计划 Demo Resource/ }));
    expect(await screen.findByText(sha512)).toBeVisible();
    expect(screen.getByText("Bukkit · Paper")).toBeVisible();
    expect(screen.getByText("1.21.4 · 1.21.5")).toBeVisible();
    expect(api.searchMarketplace).toHaveBeenCalledWith({ kind: "plugin", q: "demo", instanceId: ID }, expect.any(AbortSignal));
    expect(api.planComponent).toHaveBeenCalledWith(ID, { source: "modrinth", projectIdOrSlug: PROJECT, kind: "plugin" });
    const install = screen.getByRole("button", { name: "确认下载并安装组件" });
    expect(install).toBeDisabled();
    expect(api.installComponent).not.toHaveBeenCalled();
    await user.click(screen.getByRole("checkbox", { name: /安装到所选实例/ }));
    await user.click(install);
    expect(api.installComponent).toHaveBeenCalledWith(ID, {
      source: "modrinth", projectIdOrSlug: PROJECT, kind: "plugin", versionId: VERSION, expectedSha512: sha512, confirm: true,
    });
    await user.click(await screen.findByRole("button", { name: "查看已安装组件" }));
    expect(api.onOpen).toHaveBeenCalledWith(ID, "components");
  });

  it("uses the reviewed hash and a confirmed name to create and open a stopped pack instance", async () => {
    const user = userEvent.setup();
    const api = setup();
    await user.click(screen.getByRole("button", { name: "搜索 Modrinth" }));
    await user.click(await screen.findByRole("button", { name: /查看安装计划/ }));
    expect(await screen.findByText(sha512)).toBeVisible();
    expect(api.planMarketplacePack).toHaveBeenCalledWith(PROJECT, undefined, undefined, undefined);
    const name = screen.getByRole("textbox", { name: "新实例名称" });
    const confirm = screen.getByRole("checkbox", { name: /导入为上述新实例/ });
    const submit = screen.getByRole("button", { name: "确认下载并创建实例" });
    await user.click(confirm);
    expect(submit).toBeEnabled();
    await user.clear(name);
    await user.type(name, "Pack Fixture");
    expect(confirm).not.toBeChecked();
    expect(submit).toBeDisabled();
    await user.click(confirm);
    await user.click(submit);
    expect(api.importMarketplacePack).toHaveBeenCalledWith({
      projectId: PROJECT, versionId: VERSION, expectedSha512: sha512, gameVersion: "1.21.4",
      loader: null, name: "Pack Fixture", confirm: true,
    });
    expect(api.installComponent).not.toHaveBeenCalled();
    await user.click(await screen.findByRole("button", { name: "打开新实例" }));
    expect(api.onOpen).toHaveBeenCalledWith(NEW_ID, "overview");
  });

  it("uses optional Minecraft and loader filters only for pack browsing without a target", async () => {
    const user = userEvent.setup();
    const api = setup();
    const search = screen.getByRole("button", { name: "搜索 Modrinth" });
    const versionInput = screen.getByRole("textbox", { name: "Minecraft 版本（选填）" });
    await user.type(versionInput, "1.21.x");
    expect(search).toBeDisabled();
    await user.clear(versionInput);
    await user.type(versionInput, "1.21.5");
    await user.selectOptions(screen.getByRole("combobox", { name: "加载器" }), "neoforge");
    await user.click(search);
    expect(api.searchMarketplace).toHaveBeenLastCalledWith({ kind: "modpack", q: "", gameVersion: "1.21.5", loader: "neoforge" }, expect.any(AbortSignal));
    await user.click(await screen.findByRole("button", { name: /查看安装计划/ }));
    const dialog = await screen.findByRole("dialog", { name: item.title });
    expect(await within(dialog).findByText("NeoForge")).toBeVisible();
    expect(api.planMarketplacePack).toHaveBeenCalledWith(PROJECT, undefined, "1.21.5", "neoforge");
    await user.keyboard("{Escape}");
    await user.selectOptions(screen.getByRole("combobox", { name: "按实例兼容性筛选" }), ID);
    expect(screen.queryByRole("textbox", { name: "Minecraft 版本（选填）" })).toBeNull();
    expect(screen.queryByRole("combobox", { name: "加载器" })).toBeNull();
    await user.click(search);
    expect(api.searchMarketplace).toHaveBeenLastCalledWith({ kind: "modpack", q: "", instanceId: ID }, expect.any(AbortSignal));
  });

  it("shows server compatibility blockers and clears results when the target changes", async () => {
    const user = userEvent.setup();
    const api = setup();
    api.searchMarketplace.mockResolvedValueOnce({
      kind: "mod", source: "modrinth", target, canInstall: false, incompatibility: "此核心不支持模组",
      results: [], offset: 0, limit: 20, totalHits: 0,
    } satisfies MarketplaceSearchResponse);
    await user.selectOptions(screen.getByLabelText("资源类型"), "mod");
    await user.selectOptions(screen.getByLabelText("安装目标实例"), ID);
    await user.click(screen.getByRole("button", { name: "搜索 Modrinth" }));
    expect(await screen.findByText("此核心不支持模组")).toBeVisible();
    expect(screen.queryByRole("button", { name: /查看安装计划/ })).toBeNull();
    await user.selectOptions(screen.getByLabelText("资源类型"), "plugin");
    expect(screen.queryByText("此核心不支持模组")).toBeNull();
  });

  it("keeps the page, selected target and completed plan through a route visit", async () => {
    const user = userEvent.setup();
    const api = setup();
    api.searchMarketplace.mockImplementation(async ({ kind, offset = 0 }) => ({
      kind, source: "modrinth", target, canInstall: true, incompatibility: null,
      results: [item], offset, limit: 20, totalHits: 24,
    }));
    await user.selectOptions(screen.getByLabelText("资源类型"), "plugin");
    await user.selectOptions(screen.getByLabelText("安装目标实例"), ID);
    await user.type(screen.getByLabelText("搜索名称"), "persistent query");
    await user.click(screen.getByRole("button", { name: "搜索 Modrinth" }));
    await user.click(await screen.findByRole("button", { name: "下一页" }));
    await screen.findByText(/显示第 21–21 项/);
    const plan = await screen.findByRole("button", { name: /查看安装计划 Demo Resource/ });
    plan.focus();
    await user.keyboard("{Enter}");
    await screen.findByText(sha512);
    await user.click(screen.getByRole("checkbox", { name: /安装到所选实例/ }));
    await user.click(screen.getByRole("button", { name: "确认下载并安装组件" }));
    await user.click(await screen.findByRole("button", { name: "查看已安装组件" }));
    api.showMarket(false);
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(screen.queryByRole("heading", { name: "资源市场" })).toBeNull();

    api.showMarket(true);
    expect(await screen.findByRole("dialog", { name: item.title })).toBeVisible();
    expect(screen.getByText("组件已安装。")).toBeVisible();
    expect(screen.getByLabelText("资源类型")).toHaveValue("plugin");
    expect(screen.getByLabelText("安装目标实例")).toHaveValue(ID);
    expect(screen.getByLabelText("搜索名称")).toHaveValue("persistent query");
    expect(screen.getByText(/显示第 21–21 项/)).toBeVisible();
    expect(api.searchMarketplace).toHaveBeenCalledTimes(2);
    expect(api.planComponent).toHaveBeenCalledTimes(1);
    expect(api.installComponent).toHaveBeenCalledTimes(1);
    await user.keyboard("{Escape}");
    expect(screen.queryByRole("dialog")).toBeNull();
    await waitFor(() => expect(plan).toHaveFocus());
  });
});

it("uses verified server offsets on empty and incomplete pages and remembers the actual previous offset", async () => {
  const user = userEvent.setup();
  const { searchMarketplace } = setup();
  searchMarketplace.mockImplementation(async ({ kind, offset = 0 }) => ({
    kind, source: "modrinth", target, canInstall: true, incompatibility: null,
    results: offset === 37 ? [item] : [], offset, limit: 20, totalHits: 500,
    nextOffset: offset === 0 ? 37 : null, incomplete: offset === 0,
  }));
  await user.selectOptions(screen.getByLabelText("资源类型"), "plugin");
  await user.selectOptions(screen.getByLabelText("安装目标实例"), ID);
  await user.click(screen.getByLabelText("核对兼容发行文件"));
  expect(searchMarketplace).not.toHaveBeenCalled();
  await user.click(screen.getByRole("button", { name: "搜索 Modrinth" }));
  expect(await screen.findByText("本页尚未确认匹配项")).toBeVisible();
  expect(screen.queryByText("本页没有符合条件的资源")).toBeNull();
  expect(screen.getByRole("button", { name: "重试本页" })).toBeVisible();
  await user.click(screen.getByRole("button", { name: "下一页" }));
  await screen.findByText(item.title);
  expect(searchMarketplace).toHaveBeenLastCalledWith(expect.objectContaining({ offset: 37, verifyRelease: true }), expect.any(AbortSignal));
  expect(screen.getByRole("button", { name: "下一页" })).toBeDisabled();
  await user.click(screen.getByRole("button", { name: "上一页" }));
  expect(await screen.findByText("本页尚未确认匹配项")).toBeVisible();
  expect(screen.queryByText("本页没有符合条件的资源")).toBeNull();
  expect(searchMarketplace).toHaveBeenLastCalledWith(expect.objectContaining({ offset: 0 }), expect.any(AbortSignal));
  await user.selectOptions(screen.getByLabelText("资源类型"), "mod");
  expect(screen.queryByRole("button", { name: "下一页" })).toBeNull();
  expect(searchMarketplace).toHaveBeenCalledTimes(3);
});

it("applies a quick target and resets stale results without an implicit search", async () => {
  const user = userEvent.setup();
  const api = setup();
  await user.click(screen.getByRole("button", { name: /按实例筛选 Synthetic Paper/ }));
  const field = screen.getByLabelText("搜索名称");
  expect(field).toHaveFocus();
  await user.keyboard("test");
  expect(api.searchMarketplace).not.toHaveBeenCalled();
  await user.click(screen.getByRole("button", { name: "搜索 Modrinth" }));
  await screen.findByRole("button", { name: /查看安装计划/ });
  expect(api.searchMarketplace).toHaveBeenCalledWith(expect.objectContaining({ instanceId: ID, q: "test" }), expect.any(AbortSignal));
  await user.click(screen.getByRole("button", { name: "清空搜索和筛选" }));
  expect(screen.queryByRole("button", { name: /查看安装计划/ })).toBeNull();
  expect(field).toHaveFocus();
  expect(field).toHaveValue("");
  expect(screen.getByLabelText("按实例兼容性筛选")).toHaveValue("");
  expect(api.searchMarketplace).toHaveBeenCalledTimes(1);
});

it("commits the visible marketplace page and its history only after the requested cursor succeeds", async () => {
  const user = userEvent.setup();
  const api = setup();
  const first: MarketplaceSearchResponse = { kind: "modpack", source: "modrinth", target: null, canInstall: true,
    incompatibility: null, results: [item], offset: 0, limit: 20, nextOffset: 37, totalHits: 60 };
  const second = { ...first, offset: 37, nextOffset: null, results: [{ ...item, title: "Second resource" }] };
  let reject!: (error: Error) => void;
  api.searchMarketplace.mockResolvedValueOnce(first)
    .mockImplementationOnce(() => new Promise((_, fail) => { reject = fail; }))
    .mockResolvedValueOnce(second)
    .mockRejectedValueOnce(new ApiError({ status: 503, code: "HTTP_ERROR", message: "private" }))
    .mockResolvedValueOnce(first);
  await user.click(screen.getByRole("button", { name: "搜索 Modrinth" }));
  await user.click(await screen.findByRole("button", { name: "下一页" }));
  expect(screen.getByText("第 1 页")).toBeVisible();
  expect(screen.getByText(item.title)).toBeVisible();
  expect(screen.getByRole("button", { name: /查看安装计划/ })).toBeDisabled();
  await act(async () => reject(new NetworkError("private")));
  expect(screen.getByText(item.title)).toBeVisible();
  expect(screen.getByText("第 1 页")).toBeVisible();
  expect(screen.queryByText(/private/)).toBeNull();
  await user.click(screen.getByRole("button", { name: "重试下一页" }));
  expect(await screen.findByText("第 2 页")).toBeVisible();
  await user.click(screen.getByRole("button", { name: "上一页" }));
  expect(await screen.findByText(/暂时无法获取/)).toBeVisible();
  expect(screen.getByText("第 2 页")).toBeVisible();
  expect(screen.getByText("Second resource")).toBeVisible();
  await user.click(screen.getByRole("button", { name: "重试上一页" }));
  expect(await screen.findByText("第 1 页")).toBeVisible();
  expect(screen.getByRole("button", { name: "上一页" })).toBeDisabled();
  expect(api.searchMarketplace.mock.calls.map(([input]) => input.offset ?? 0)).toEqual([0, 37, 37, 0, 0]);
  expect(api.planMarketplacePack).not.toHaveBeenCalled();
});

it("requires a checked release and a new review after a partial result changes, and drops a denied plan", async () => {
  const user = userEvent.setup();
  const api = setup();
  const partial: MarketplaceSearchResponse = { kind: "plugin", source: "modrinth", target, canInstall: true,
    incompatibility: null, results: [item], offset: 0, limit: 20, incomplete: true, totalHits: 5 };
  const checked = { ...item, compatibleVersionId: VERSION };
  api.searchMarketplace.mockResolvedValueOnce(partial).mockResolvedValueOnce({ ...partial, incomplete: false, results: [checked, checked] });
  api.planComponent.mockRejectedValueOnce(new ApiError({ status: 403, code: "FORBIDDEN", message: "denied" }));
  await user.selectOptions(screen.getByLabelText("资源类型"), "plugin");
  await user.selectOptions(screen.getByLabelText("安装目标实例"), ID);
  await user.click(screen.getByLabelText("核对兼容发行文件"));
  await user.click(screen.getByRole("button", { name: "搜索 Modrinth" }));
  expect(await screen.findByRole("button", { name: /查看安装计划/ })).toBeDisabled();
  await user.click(screen.getByRole("button", { name: "重试本页" }));
  expect(api.searchMarketplace.mock.calls[0]?.[0]).toEqual(api.searchMarketplace.mock.calls[1]?.[0]);
  expect(api.searchMarketplace.mock.calls[0]?.[1]).toBeInstanceOf(AbortSignal);
  expect(api.searchMarketplace.mock.calls[1]?.[1]).not.toBe(api.searchMarketplace.mock.calls[0]?.[1]);
  await user.click(screen.getByRole("button", { name: /查看安装计划/ }));
  expect(api.planComponent).toHaveBeenCalledWith(ID, { source: "modrinth", kind: "plugin", projectIdOrSlug: PROJECT, versionId: VERSION });
  expect(await screen.findByText(/当前会话无权访问/)).toBeVisible();
  expect(screen.queryByText(item.title)).toBeNull();
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(api.installComponent).not.toHaveBeenCalled();
});

it("does not restore a pending result across a source switch or repeat a search when returning", async () => {
  const user = userEvent.setup();
  const api = setup();
  let finish!: (response: MarketplaceSearchResponse) => void;
  api.searchMarketplace.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
  await user.click(screen.getByRole("button", { name: "搜索 Modrinth" }));
  await user.click(screen.getByRole("button", { name: "自定义来源" }));
  await user.click(screen.getByRole("button", { name: "Modrinth" }));
  await act(async () => finish({ kind: "modpack", source: "modrinth", target: null, canInstall: true,
    incompatibility: null, results: [item], offset: 0, limit: 20, totalHits: 1 }));
  expect(screen.queryByText(item.title)).toBeNull();
  expect(api.searchMarketplace).toHaveBeenCalledTimes(1);
  expect(api.planMarketplacePack).not.toHaveBeenCalled();
});

it("does not turn a read-only pack search into permission to import from a later plan", async () => {
  const user = userEvent.setup();
  const api = setup();
  api.searchMarketplace.mockResolvedValueOnce({ kind: "modpack", source: "modrinth", target: null, canInstall: false,
    incompatibility: null, results: [item], offset: 0, limit: 20, totalHits: 1 });
  await user.click(screen.getByRole("button", { name: "搜索 Modrinth" }));
  await user.click(await screen.findByRole("button", { name: /查看安装计划/ }));
  expect(await screen.findByText("创建新实例需要管理员权限。")).toBeVisible();
  await user.click(screen.getByRole("checkbox", { name: /导入为上述新实例/ }));
  expect(screen.getByRole("button", { name: "确认下载并创建实例" })).toBeDisabled();
  expect(api.importMarketplacePack).not.toHaveBeenCalled();
});

it("keeps the marketplace review open and never reruns a throttled read on expiry", async () => {
  const user = userEvent.setup(), api = setup("market-catalog-delay");
  api.searchMarketplace.mockResolvedValueOnce({ kind: "plugin", source: "modrinth", target, canInstall: true,
    incompatibility: null, results: [{ ...item, compatibleVersionId: VERSION }], offset: 0, limit: 20, totalHits: 1 });
  api.planComponent.mockRejectedValueOnce(new ApiError({ status: 502, code: "NETWORK_ERROR", message: "private",
    details: { source: "modrinth", step: "versions", reason: "http", upstreamStatus: 429, retryAfterMs: 3000 } }));
  await user.selectOptions(screen.getByLabelText("资源类型"), "plugin");
  await user.selectOptions(screen.getByLabelText("安装目标实例"), ID);
  await user.click(screen.getByRole("button", { name: "搜索 Modrinth" }));
  const inspect = await screen.findByRole("button", { name: /查看安装计划/ });
  vi.useFakeTimers();
  try {
    await act(async () => { fireEvent.click(inspect); });
    const retry = screen.getByRole("button", { name: "重新核对安装计划" });
    expect(screen.getByRole("region", { name: "Modrinth 来源提示" })).toHaveTextContent("上游返回 HTTP 429");
    expect(retry).toBeDisabled();
    act(() => { vi.advanceTimersByTime(3000); });
    expect(retry).toBeEnabled();
    expect(api.planComponent).toHaveBeenCalledTimes(1);
    await act(async () => { fireEvent.click(retry); });
    expect(api.planComponent).toHaveBeenCalledTimes(2);
    expect(api.planComponent.mock.calls[1]).toEqual(api.planComponent.mock.calls[0]);
    expect(screen.queryByRole("region", { name: "Modrinth 来源提示" })).toBeNull();
    expect(api.installComponent).not.toHaveBeenCalled();
  } finally { vi.useRealTimers(); }
});
