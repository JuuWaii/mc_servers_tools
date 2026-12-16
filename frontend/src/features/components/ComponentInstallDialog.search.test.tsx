import { act, fireEvent, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { expect, it, vi } from "vitest";
import type { ApiClient } from "../../api/client";
import { ApiError, NetworkError } from "../../api/errors";
import type { ComponentPlan, InstanceDetail, Meta } from "../../api/types";
import type { MarketplaceSearchResponse } from "../marketplace/types";
import { ComponentInstallDialog } from "./ComponentInstallDialog";

const instance = { id: "paper-fixture", state: "stopped", mcVersion: "1.21.4", core: { type: "paper", loader: null } } as unknown as InstanceDetail;
const meta = { capabilities: { components: { install: true } } } as Meta;

function searchResponse(title?: string): MarketplaceSearchResponse {
  return {
    source: "modrinth", kind: "plugin", incompatibility: null, canInstall: true,
    target: { id: instance.id, name: "Paper fixture", state: "stopped", gameVersion: "1.21.4", core: "paper", loader: "paper" },
    limit: 20, offset: 0, totalHits: title ? 1 : 0,
    results: title ? [{ id: title, title, slug: title.toLowerCase(), license: null, downloads: 5 }] : [],
  };
}

function setup(target = instance) {
  const searchMarketplace = vi.fn<ApiClient["searchMarketplace"]>();
  const searchSources = vi.fn(async () => ({ results: [], totalHits: 0, limit: 20, offset: 0 }));
  const planComponent = vi.fn<ApiClient["planComponent"]>();
  const installComponent = vi.fn<ApiClient["installComponent"]>();
  const api = { searchSources, searchMarketplace, planComponent, installComponent } as unknown as ApiClient;
  const view = (detail = target, open = true, permissions = meta) =>
    <ComponentInstallDialog open={open} api={api} meta={permissions} instance={detail} onClose={() => {}} onInstalled={() => {}} />;
  const { rerender } = render(view());
  return { searchSources, searchMarketplace, planComponent, installComponent, user: userEvent.setup(),
    show: (...args: Parameters<typeof view>) => rerender(view(...args)) };
}

const hit = (id: string, compatibleVersionId = "Version1") => ({ id, title: id, slug: id.toLowerCase(), compatibleVersionId });
const page = (...results: MarketplaceSearchResponse["results"]): MarketplaceSearchResponse =>
  ({ ...searchResponse(), totalHits: 45, results });
const button = (name: string) => screen.getByRole("button", { name });
const request = async () => {
  const input = screen.getByLabelText("搜索项目");
  fireEvent.change(input, { target: { value: "LuckPerms" } });
  await act(async () => { fireEvent.keyDown(input, { key: "Enter" }); });
};
const preview = (title: string) => within(screen.getByText(title).closest('[role="listitem"]') as HTMLElement)
  .getByRole("button", { name: "生成安装计划" });
const plan: ComponentPlan = { project: { id: "Project1" }, version: { id: "Version1" },
  file: { sha512: "a".repeat(128) }, source: "modrinth", kind: "plugin", installable: true, blockers: [], warnings: [] };

it("automatically searches Paper plugins with the selected instance instead of defaulting to a mod query", async () => {
  const { user, searchSources, searchMarketplace } = setup();
  searchMarketplace.mockResolvedValueOnce(searchResponse("ViaVersion"));
  const input = screen.getByRole("textbox", { name: "搜索项目" });
  await user.type(input, "ViaVersion");
  expect(input).toHaveFocus();
  expect(input).toHaveValue("ViaVersion");
  await user.click(screen.getByRole("button", { name: "搜索" }));
  expect(searchMarketplace).toHaveBeenCalledWith(expect.objectContaining({ kind: "plugin", instanceId: instance.id, q: "ViaVersion" }), expect.any(AbortSignal));
  expect(searchSources).not.toHaveBeenCalled();
  expect(await screen.findByText("ViaVersion")).toBeVisible();
});

it("discards an older result after another query and displays a verified empty response", async () => {
  const { user, searchMarketplace } = setup();
  let finish!: (value: MarketplaceSearchResponse) => void;
  searchMarketplace.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
  searchMarketplace.mockResolvedValueOnce(searchResponse());
  const input = screen.getByRole("textbox", { name: "搜索项目" });
  await user.type(input, "old");
  expect(screen.queryByText(/没有匹配的/)).toBeNull();
  await user.keyboard("{Enter}");
  await user.clear(input);
  await user.type(input, "new{Enter}");
  expect(searchMarketplace).toHaveBeenCalledTimes(2);
  expect(await screen.findByText(/没有匹配的/)).toBeVisible();
  await act(async () => finish(searchResponse("Old")));
  expect(screen.queryByText("Old")).toBeNull();
});

it("does not request mods or plugins for a Vanilla instance", async () => {
  const { searchMarketplace, searchSources } = setup({ ...instance, core: { ...instance.core, type: "vanilla" } });
  expect(screen.getByText(/原版实例不支持模组或插件/)).toBeVisible();
  expect(screen.queryByRole("textbox", { name: "搜索项目" })).toBeNull();
  expect(searchMarketplace).not.toHaveBeenCalled();
  expect(searchSources).not.toHaveBeenCalled();
});

it("keeps earlier pages through a failed next read, then retries the same cursor once and replaces moved releases", async () => {
  const { user, searchMarketplace, planComponent, installComponent } = setup();
  let reject!: (reason: unknown) => void;
  searchMarketplace.mockResolvedValueOnce({ ...page(hit("Project1"), hit("Project2")), nextOffset: 37 })
    .mockImplementationOnce(() => new Promise((_, fail) => { reject = fail; }))
    .mockResolvedValueOnce({ ...page(hit("Project2", "Version2"), hit("Project3")), offset: 37 });
  await request();
  await user.click(button("查看更多搜索结果"));
  expect(preview("Project1")).toBeDisabled();
  expect(button("查看更多搜索结果")).toBeDisabled();
  await act(async () => reject(new ApiError({ status: 502, code: "TIMEOUT", message: "private_url" })));
  expect(screen.getByRole("alert")).toHaveTextContent("超时");
  expect(screen.queryByText(/private_url/)).toBeNull();
  expect(preview("Project1")).toBeEnabled();
  expect(searchMarketplace).toHaveBeenCalledTimes(2);
  await user.click(button("重试下一页"));
  expect(searchMarketplace.mock.calls.map(([input]) => input.offset)).toEqual([0, 37, 37]);
  expect(searchMarketplace.mock.calls[1]?.[0]).toEqual(searchMarketplace.mock.calls[2]?.[0]);
  expect(searchMarketplace.mock.calls[1]?.[1]).toBeInstanceOf(AbortSignal);
  expect(searchMarketplace.mock.calls[2]?.[1]).not.toBe(searchMarketplace.mock.calls[1]?.[1]);
  expect(screen.getAllByRole("listitem")).toHaveLength(3);
  expect(screen.queryByRole("button", { name: "查看更多搜索结果" })).toBeNull();
  planComponent.mockRejectedValueOnce(new ApiError({ status: 403, code: "FORBIDDEN", message: "无权访问" }));
  await user.click(preview("Project2"));
  expect(planComponent).toHaveBeenCalledWith(instance.id, {
    kind: "plugin", projectIdOrSlug: "Project2", versionId: "Version2", source: "modrinth",
  });
  expect(screen.queryByRole("listitem")).toBeNull();
  expect(screen.getByRole("alert")).toHaveTextContent("当前会话无权访问");
  expect(button("确认安装")).toBeDisabled();
  expect(installComponent).not.toHaveBeenCalled();
});

it("rechecks an incomplete earlier page in place and never reuses the old version or a removed project", async () => {
  const { user, searchMarketplace, planComponent } = setup();
  searchMarketplace.mockResolvedValueOnce({ ...page(hit("Project1"), hit("Project2")), incomplete: true, nextOffset: 20 })
    .mockResolvedValueOnce({ ...page(hit("Project3")), offset: 20 })
    .mockRejectedValueOnce(new NetworkError("private_query"))
    .mockResolvedValueOnce({ ...page(hit("Project1", "Version3"), hit("Project4"), hit("Project4")), nextOffset: 20 });
  await request();
  expect(screen.getByText(/部分项目的发行文件/)).toBeVisible();
  await user.click(button("查看更多搜索结果"));
  await user.click(button("重试本页"));
  expect(screen.getByRole("alert")).toHaveTextContent("无法连接管理器");
  expect(screen.queryByText(/private_query/)).toBeNull();
  expect(preview("Project1")).toBeDisabled();
  await user.click(button("重试本页"));
  expect(searchMarketplace.mock.calls.map(([input]) => input.offset)).toEqual([0, 20, 0, 0]);
  expect(screen.queryByText("Project2")).toBeNull();
  expect(screen.queryByRole("button", { name: "重试本页" })).toBeNull();
  const projects = screen.getAllByRole("listitem");
  expect(projects).toHaveLength(3);
  ["Project1", "Project4", "Project3"].forEach((title, index) => expect(projects[index]).toHaveTextContent(title));
  planComponent.mockRejectedValueOnce(new Error("请重试"));
  await user.click(preview("Project1"));
  expect(planComponent).toHaveBeenCalledWith(instance.id, expect.objectContaining({ versionId: "Version3" }));
  await user.click(button("返回搜索结果"));
  expect(preview("Project3")).toBeEnabled();
  expect(searchMarketplace).toHaveBeenCalledTimes(4);
});

it("distinguishes an unverified empty page, invalid hints, read-only responses and lost access from no results", async () => {
  const { user, searchMarketplace, planComponent } = setup();
  searchMarketplace.mockResolvedValueOnce({ ...page(), incomplete: true })
    .mockResolvedValueOnce({ ...page(hit("Project1", ""), { ...hit("Project2"), compatibleVersions: [] }), nextOffset: 20 })
    .mockResolvedValueOnce({ ...page(hit("Project1")), nextOffset: 20 })
    .mockResolvedValueOnce({ ...page(hit("Project3")), offset: 20, canInstall: false, nextOffset: 40 })
    .mockRejectedValueOnce(new ApiError({ status: 403, code: "INSTANCE_FORBIDDEN", message: "private" }));
  await request();
  expect(screen.queryByText(/没有匹配的/)).toBeNull();
  await user.click(button("重试本页"));
  expect(preview("Project1")).toBeDisabled();
  expect(preview("Project2")).toBeDisabled();
  await user.click(button("重试本页"));
  expect(preview("Project1")).toBeEnabled();
  await user.click(button("查看更多搜索结果"));
  expect(preview("Project1")).toBeDisabled();
  expect(preview("Project3")).toBeDisabled();
  await user.click(button("查看更多搜索结果"));
  expect(screen.getByRole("alert")).toHaveTextContent("无权");
  expect(screen.queryByRole("listitem")).toBeNull();
  expect(screen.queryByRole("button", { name: /重试/ })).toBeNull();
  expect(planComponent).not.toHaveBeenCalled();
});

it("retries the initial release check only on request and rejects a response for another instance", async () => {
  const { user, searchMarketplace } = setup();
  const other = page(hit("Project1"));
  searchMarketplace.mockRejectedValueOnce(new ApiError({ status: 502, code: "MARKETPLACE_RELEASES_UNAVAILABLE",
    message: "暂时无法核对发行文件，请重试搜索" }))
    .mockResolvedValueOnce({ ...other, target: { ...other.target!, id: "other" } });
  await request();
  expect(screen.getByRole("alert")).toHaveTextContent("暂时无法核对兼容发行文件");
  expect(searchMarketplace).toHaveBeenCalledTimes(1);
  await user.click(button("重试"));
  expect(searchMarketplace.mock.calls[0]?.[0]).toEqual(searchMarketplace.mock.calls[1]?.[0]);
  expect(searchMarketplace.mock.calls[0]?.[1]).toBeInstanceOf(AbortSignal);
  expect(searchMarketplace.mock.calls[1]?.[1]).not.toBe(searchMarketplace.mock.calls[0]?.[1]);
  expect(screen.getByRole("alert")).toHaveTextContent("目标实例有变更");
  expect(screen.queryByRole("listitem")).toBeNull();
  expect(screen.queryByText(/没有匹配的/)).toBeNull();
});

it("does not resend searches during Retry-After or when the timer expires, including reopen, Enter and edits", async () => {
  vi.useFakeTimers();
  try {
    const { searchMarketplace, show } = setup();
    searchMarketplace.mockRejectedValueOnce(new ApiError({ status: 429, code: "RATE_LIMIT", message: "x", retryAfterMs: 2000 }))
      .mockResolvedValueOnce(page(hit("Project1")));
    await request();
    expect(screen.getByRole("alert")).toHaveTextContent("过于频繁");
    expect(button("重试")).toBeDisabled();
    show(instance, false);
    show();
    const input = screen.getByLabelText("搜索项目");
    fireEvent.change(input, { target: { value: "new" } });
    act(() => { vi.advanceTimersByTime(1999); });
    fireEvent.keyDown(input, { key: "Enter" });
    expect(button("搜索")).toBeDisabled();
    act(() => { vi.advanceTimersByTime(1); });
    expect(searchMarketplace).toHaveBeenCalledTimes(1);
    await act(async () => { fireEvent.click(button("搜索")); });
    expect(searchMarketplace).toHaveBeenCalledTimes(2);
    expect(preview("Project1")).toBeEnabled();
  } finally { vi.useRealTimers(); }
});

it.each(["local", "close", "instance", "permission"] as const)("rejects late reads across %s transitions even on return", async change => {
  const { show, user, searchMarketplace } = setup();
  let resolve!: (response: MarketplaceSearchResponse) => void;
  searchMarketplace.mockImplementationOnce(() => new Promise(done => { resolve = done; }));
  await request();
  if (change === "local") {
    await user.click(screen.getByRole("tab", { name: "本地 JAR" }));
    await user.click(screen.getByRole("checkbox"));
    await user.click(screen.getByRole("tab", { name: "来源搜索" }));
  } else {
    if (change === "close") show(instance, false);
    if (change === "instance") show({ ...instance, id: "other" });
    if (change === "permission") show(instance, true, { ...meta, canOperateInstances: false });
    show();
  }
  expect(searchMarketplace.mock.calls[0]?.[1]?.aborted).toBe(true);
  await act(async () => resolve(page(hit("Project1"))));
  expect(searchMarketplace).toHaveBeenCalledTimes(1);
  expect(screen.queryByRole("listitem")).toBeNull();
  expect(button("确认安装")).toBeDisabled();
  if (change === "local") {
    await user.click(screen.getByRole("tab", { name: "本地 JAR" }));
    expect(screen.getByRole("checkbox")).not.toBeChecked();
  }
});

it("does not reactivate a prior plan when operation permission is restored", async () => {
  const { show, user, searchMarketplace, planComponent, installComponent } = setup();
  searchMarketplace.mockResolvedValueOnce(page(hit("Project1")));
  planComponent.mockResolvedValueOnce({ plan });
  await request();
  await user.click(preview("Project1"));
  expect(button("确认安装")).toBeEnabled();
  show(instance, true, { ...meta, canOperateInstances: false });
  expect(button("确认安装")).toBeDisabled();
  show(instance, true, { ...meta, canOperateInstances: true });
  expect(button("确认安装")).toBeDisabled();
  expect(screen.queryByRole("listitem")).toBeNull();
  expect(searchMarketplace).toHaveBeenCalledTimes(1);
  expect(planComponent).toHaveBeenCalledTimes(1);
  expect(installComponent).not.toHaveBeenCalled();
});

it("ignores a delayed preview after switching to a local file, and requires a fresh search", async () => {
  const { user, searchMarketplace, planComponent, installComponent } = setup();
  let resolve!: (result: Awaited<ReturnType<ApiClient["planComponent"]>>) => void;
  planComponent.mockImplementationOnce(() => new Promise(done => { resolve = done; }));
  searchMarketplace.mockResolvedValueOnce(page(hit("Project1")));
  await request();
  await user.click(preview("Project1"));
  await user.click(screen.getByRole("tab", { name: "本地 JAR" }));
  await act(async () => resolve({ plan }));
  expect(button("确认安装")).toBeDisabled();
  await user.click(screen.getByRole("tab", { name: "来源搜索" }));
  expect(screen.queryByRole("listitem")).toBeNull();
  expect(button("确认安装")).toBeDisabled();
  expect(searchMarketplace).toHaveBeenCalledTimes(1);
  expect(installComponent).not.toHaveBeenCalled();
});

it("shows the catalog stage on a provider 404 without treating it as a missing instance", async () => {
  const { searchMarketplace } = setup();
  searchMarketplace.mockRejectedValueOnce(new ApiError({ status: 404, code: "HTTP_ERROR", message: "secret",
    details: { source: "modrinth", step: "search", reason: "http", upstreamStatus: 404 } }));
  await request();
  expect(screen.getByRole("alert")).toHaveTextContent(/搜索结果.*上游返回 HTTP 404/);
  expect(screen.getByRole("alert")).not.toHaveTextContent(/secret|找不到目标实例/);
  expect(button("重试")).toBeEnabled();
});

it("keeps a provider cooldown across closing a plan and editing a search", async () => {
  vi.useFakeTimers();
  try {
    const { searchMarketplace, planComponent, show } = setup();
    searchMarketplace.mockResolvedValue(page(hit("Project1")));
    planComponent.mockRejectedValueOnce(new ApiError({ status: 502, code: "NETWORK_ERROR", message: "secret",
      details: { source: "modrinth", step: "versions", reason: "http", upstreamStatus: 429 } }));
    await request();
    await act(async () => { fireEvent.click(preview("Project1")); });
    expect(button("重新核对安装计划")).toBeDisabled();
    show(instance, false);
    show();
    await request();
    act(() => { vi.advanceTimersByTime(59_999); });
    expect(button("搜索")).toBeDisabled();
    act(() => { vi.advanceTimersByTime(1); });
    expect(button("搜索")).toBeEnabled();
    expect(searchMarketplace).toHaveBeenCalledTimes(1);
    expect(planComponent).toHaveBeenCalledTimes(1);
  } finally { vi.useRealTimers(); }
});

it("keeps verified partial hits visible and requires a manual check after a provider wait", async () => {
  vi.useFakeTimers();
  try {
    const { searchMarketplace, planComponent } = setup();
    searchMarketplace.mockResolvedValueOnce({ ...page(hit("Project1")), incomplete: true, nextOffset: 20,
      verificationIssue: { source: "modrinth", step: "versions", reason: "http", upstreamStatus: 429,
        retryAfterMs: 3_000, message: "private response" } }).mockResolvedValueOnce(page(hit("Project1"), hit("Project2")));
    await request();
    expect(screen.getByText(/未能读取部分项目/)).toHaveTextContent(/版本清单.*HTTP 429/);
    expect(screen.queryByText(/private response/)).toBeNull();
    expect(preview("Project1")).toBeDisabled();
    const check = button("重试本页");
    expect(check).toBeDisabled();
    act(() => { vi.advanceTimersByTime(3_000); });
    expect(searchMarketplace).toHaveBeenCalledTimes(1);
    expect(preview("Project1")).toBeEnabled();
    await act(async () => { fireEvent.click(check); });
    expect(searchMarketplace).toHaveBeenCalledTimes(2);
    expect(searchMarketplace.mock.calls[0]?.[0]).toEqual(searchMarketplace.mock.calls[1]?.[0]);
    expect(preview("Project2")).toBeEnabled();
    expect(screen.queryByText(/未能读取部分项目/)).toBeNull();
    expect(planComponent).not.toHaveBeenCalled();
  } finally { vi.useRealTimers(); }
});
