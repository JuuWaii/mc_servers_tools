import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { expect, it, vi } from "vitest";
import type { ApiClient } from "../../api/client";
import type { ComponentPlan, InstanceDetail, Meta } from "../../api/types";
import { InstallSession } from "../useInstallTask";
import { ComponentInstallDialog } from "./ComponentInstallDialog";
import { missingProjects, verifyPrerequisite } from "./prerequisites";

const instance = { id: "server", name: "岛", state: "stopped", mcVersion: "1.21.4", core: { type: "fabric" } } as InstanceDetail;
const meta = { canOperateInstances: true, capabilities: { components: { install: true } } } as Meta;
const first = "Project1", dep = "Library2", third = "Library3";
const sha = (key: string) => key.slice(-1).repeat(128);
const missing = (projectId: string, versionId?: string) => ({ projectId, versionId, type: "required", installed: false });
const fixture = (key: string, requirements: unknown[] = []): ComponentPlan => ({
  source: "modrinth", kind: "mod", project: { id: key, title: "Name " + key }, newProjectOnly: key !== first,
  version: { id: "Version" + key.slice(-1), versionNumber: "1.0" },
  file: { sha512: sha(key), fileName: key + ".jar", size: 6000 },
  blockers: requirements.map(() => ({ code: "DEPENDENCY_MISSING", message: "缺少前置。" })),
  dependencies: { missing: requirements }, installable: !requirements.length, warnings: [],
});
const planned = (key: string, versionId = "Version" + key.slice(-1)) => ({
  source: "modrinth", kind: "mod", versionId, projectIdOrSlug: key,
});
const click = async (name: string) => fireEvent.click(await screen.findByRole("button", { name }));
const confirm = "确认安装此前置";

async function begin(root: ComponentPlan = fixture(first, [missing(dep, "Version2")])) {
  const user = userEvent.setup();
  const planComponent = vi.fn().mockResolvedValueOnce({ plan: root });
  const installComponent = vi.fn(async () => ({ operation: {
    id: "op1", instanceId: instance.id, kind: "components.install", state: "succeeded",
  } }));
  const api = { planComponent, installComponent, searchMarketplace: vi.fn(async () => ({
    kind: "mod", target: { id: instance.id, core: "fabric", loader: "fabric", gameVersion: instance.mcVersion },
    canInstall: true, results: [{ id: first, title: "Parent", slug: "parent", compatibleVersionId: "Version1" }],
  })) } as unknown as ApiClient;
  const onInstalled = vi.fn(), close = vi.fn(), session: InstallSession = new Map();
  const view = (curr: InstanceDetail) => <InstallSession.Provider value={session}>
    <ComponentInstallDialog open instance={curr} api={api} meta={meta} onInstalled={onInstalled} onClose={close}/>
  </InstallSession.Provider>;
  const { rerender } = render(view(instance));
  await user.type(screen.getByRole("textbox", { name: "搜索项目" }), "parent{Enter}");
  await click("生成安装计划");
  return { planComponent, installComponent, onInstalled, close, rerender: (next: InstanceDetail) => rerender(view(next)) };
}

it("pins both files, returns to the first blocked plan and never auto-submits it", async () => {
  const a = await begin();
  expect(screen.getByRole("button", { name: "确认安装" })).toBeDisabled();
  a.planComponent.mockResolvedValueOnce({ plan: fixture(dep) }).mockResolvedValueOnce({ plan: fixture(first) });
  await click("查看前置 Library2 Version2");
  expect(await screen.findByText("Name Library2")).toBeVisible();
  expect(a.planComponent).toHaveBeenNthCalledWith(2, "server", { ...planned(dep), newProjectOnly: true }, expect.any(AbortSignal));
  expect(a.installComponent).not.toHaveBeenCalled();
  const button = screen.getByRole("button", { name: confirm });
  fireEvent.click(button); fireEvent.click(button);
  await waitFor(() => expect(screen.getByRole("button", { name: "确认安装" })).toBeEnabled());
  expect(a.installComponent).toHaveBeenCalledExactlyOnceWith("server", {
    ...planned(dep), confirm: true, expectedSha512: sha(dep), newProjectOnly: true,
  }, expect.stringMatching(/^[a-f0-9-]{36}$/));
  expect(a.planComponent).toHaveBeenLastCalledWith("server", planned(first));
  expect(a.close).not.toHaveBeenCalled();
  await click("确认安装");
  await waitFor(() => expect(a.onInstalled).toHaveBeenCalledTimes(1));
  expect(a.installComponent).toHaveBeenLastCalledWith("server", { ...planned(first), confirm: true, expectedSha512: sha(first) });
});

it("returns one level at a time, including unpinned and nested requirements, with a separate click per write", async () => {
  const a = await begin(fixture(first, [missing(dep)]));
  a.planComponent.mockResolvedValueOnce({ plan: fixture(dep, [missing(third)]) })
    .mockResolvedValueOnce({ plan: fixture(third) }).mockResolvedValueOnce({ plan: fixture(dep) })
    .mockResolvedValueOnce({ plan: fixture(first) });
  await click("查看前置 Library2");
  await click("查看前置 Library3");
  await screen.findByText("Name Library3");
  await click(confirm);
  await screen.findByText("Name Library2");
  expect(a.installComponent).toHaveBeenCalledTimes(1);
  expect(a.planComponent).toHaveBeenLastCalledWith("server", { ...planned(dep), newProjectOnly: true }, expect.any(AbortSignal));
  await click(confirm);
  await waitFor(() => expect(screen.getByRole("button", { name: "确认安装" })).toBeEnabled());
  expect(a.installComponent).toHaveBeenCalledTimes(2);
  await click("关闭");
  expect(a.onInstalled).toHaveBeenCalledExactlyOnceWith("已安装 2 项前置，下次开服时生效。");
});

it("disallows cycles and provides manual steps for missing or ambiguous identities", async () => {
  const a = await begin(fixture(first, [missing(first), missing("bad"), missing(dep, "not-an-id")]));
  expect(await screen.findByText(/前置关系循环/)).toBeVisible();
  expect(screen.queryByRole("button", { name: /查看前置/ })).toBeNull();
  expect(a.planComponent).toHaveBeenCalledTimes(1);
});

it("never trusts a changed original file after installing a prerequisite", async () => {
  const a = await begin();
  a.planComponent.mockResolvedValueOnce({ plan: fixture(dep) })
    .mockResolvedValueOnce({ plan: { ...fixture(first), file: { sha512: "f".repeat(128) } } });
  await click("查看前置 Library2 Version2");
  await screen.findByText("Name Library2");
  await click(confirm);
  await waitFor(() => expect(a.planComponent).toHaveBeenCalledTimes(3));
  expect(screen.getByRole("button", { name: "确认安装" })).toBeDisabled();
  expect(a.installComponent).toHaveBeenCalledTimes(1);
});

it("returns to the same search without installing or repeating a network query", async () => {
  const a = await begin();
  await click("返回搜索结果");
  expect(screen.getByRole("textbox", { name: "搜索项目" })).toHaveValue("parent");
  expect(screen.getByRole("button", { name: "生成安装计划" })).toBeEnabled();
  expect(screen.getByRole("button", { name: "确认安装" })).toBeDisabled();
  expect(a.planComponent).toHaveBeenCalledTimes(1);
  expect(a.installComponent).not.toHaveBeenCalled();
});

it("explains a disabled or previously registered project instead of offering to replace it", async () => {
  const a = await begin();
  a.planComponent.mockResolvedValueOnce({ plan: { source: "modrinth", installable: false, newProjectOnly: true,
    blockers: [{ code: "COMPONENT_PROJECT_EXISTS", message: "此项目已有安装记录。" }] } });
  await click("查看前置 Library2 Version2");
  expect(await screen.findByText(/此项目已有安装记录/)).toBeVisible();
  expect(screen.getByRole("button", { name: confirm })).toBeDisabled();
  await click("返回原计划");
  expect(screen.getByRole("button", { name: "确认安装" })).toBeDisabled();
  expect(a.installComponent).not.toHaveBeenCalled();
});

it("aborts stale previews on back and does not install when the instance starts", async () => {
  const a = await begin();
  let finish!: (result: {plan: ComponentPlan}) => void;
  a.planComponent.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }))
    .mockResolvedValueOnce({ plan: fixture(dep) });
  await click("查看前置 Library2 Version2");
  await click("返回原计划");
  expect(a.planComponent.mock.calls[1]?.[2]?.aborted).toBe(true);
  await act(async () => { finish({ plan: fixture(dep) }); });
  expect(screen.queryByText("Name Library2")).toBeNull();
  await click("查看前置 Library2 Version2");
  await screen.findByText("Name Library2");
  a.rerender({ ...instance, state: "running" });
  expect(screen.getByRole("button", { name: confirm })).toBeDisabled();
  expect(a.installComponent).not.toHaveBeenCalled();
});

it("does not offer imported filenames, optional entries, already-present or malformed references as downloads", () => {
  const good = missing(dep);
  expect(missingProjects(fixture(first, [null, {fileName:"x.jar"}, { ...good, type: "optional" },
    { ...good, installed: true }, { ...good, type: "incompatible" }, { ...good, versionId: false }, good, good])))
    .toEqual([{ projectId: dep, kind: "mod" }]);
});

it.each([{ newProjectOnly: undefined }, { newProjectOnly: false },
  { project: { id: first } }, { version: { id: "Version1" } }, { file: { sha512: "abc" } },
  { kind: "plugin" }, { blockers: [{}] }, { dependencies: { missing: [{}] } },
])("rejects an unsupported or inconsistent dependency response %#", patch => {
  const requested = { kind: "mod", projectId: dep, versionId: "Version2" } as const;
  expect(() => verifyPrerequisite({ ...fixture(dep), ...patch } as ComponentPlan, requested, null)).toThrow();
});

it("retries a failed prerequisite read with the original dependency and no install", async () => {
  const a = await begin();
  a.planComponent.mockResolvedValueOnce({ plan: {
    source: "modrinth", newProjectOnly: true, installable: false, warnings: [],
    blockers: [{ code: "NETWORK_ERROR", message: "private response", details: {
      source: "modrinth", step: "project", reason: "tls",
    } }],
  } }).mockResolvedValueOnce({ plan: fixture(dep) });
  await click("查看前置 Library2 Version2");
  expect(await screen.findByText(/未能读取项目资料/)).toBeVisible();
  expect(screen.getByText(/HTTPS 证书/)).toBeVisible();
  expect(screen.queryByText(/private response/)).toBeNull();
  expect(screen.getByRole("button", { name: confirm })).toBeDisabled();
  await click("重新核对前置");
  expect(await screen.findByText("Name Library2")).toBeVisible();
  expect(a.planComponent).toHaveBeenCalledTimes(3);
  expect(a.planComponent).toHaveBeenNthCalledWith(3, "server", { ...planned(dep), newProjectOnly: true }, expect.any(AbortSignal));
  expect(a.installComponent).not.toHaveBeenCalled();
});
