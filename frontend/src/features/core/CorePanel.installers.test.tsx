import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import type { ApiClient } from "../../api/client";
import { ApiError } from "../../api/errors";
import type { CorePlan, InstanceDetail, Meta, OperationRecord } from "../../api/types";
import { CorePanel } from "./CorePanel";

const sha1 = "ab".repeat(20);
const installKind = "core.installer.install";
const meta = { capabilities: { core: { plan: true, install: true } } } as Meta;
const builds = { forge: "66.1.8", neoforge: "26.3.0.109" };
type InstallerSource = keyof typeof builds;

function executablePlan(source: InstallerSource): CorePlan {
  return {
    source, gameVersion: "26.3", executable: true, requiresInstallerTrust: true,
    requiresConfirmation: true, javaMajor: 25, java: { requiredMajor: 25, compatible: true },
    artifact: {
      fileName: `${source}-installer.jar`, hashes: { sha1 },
      upstream: { [source]: builds[source] },
    },
    warnings: [],
  };
}

function setup(plan: CorePlan, initialState: InstanceDetail["state"] = "stopped", mcVersion = "26.3") {
  const instance = { id: "fixture-a", name: "Fixture A", state: initialState, mcVersion, core: { type: plan.source } } as InstanceDetail;
  const operation: OperationRecord = { id: "op-1", kind: installKind, instanceId: instance.id, state: "queued" };
  const planCore = vi.fn<ApiClient["planCore"]>(async () => ({ plan }));
  const getInstanceCore = vi.fn<ApiClient["getInstanceCore"]>(async () => ({ core: null }));
  const installCore = vi.fn<ApiClient["installCore"]>(async () => ({ operation }));
  const getOperation = vi.fn<ApiClient["getOperation"]>(async () => ({ operation: { ...operation, state: "succeeded" } }));
  const api = { planCore, getInstanceCore, installCore, getOperation } as unknown as ApiClient;
  const onNotify = vi.fn();
  const panel = (active: InstanceDetail) => <CorePanel api={api} meta={meta} instance={active} onNotify={onNotify} />;
  const view = render(panel(instance));
  return { instance, changeInstance: (active: InstanceDetail) => view.rerender(panel(active)),
    planCore, installCore, getInstanceCore, getOperation, onNotify };
}

const planButton = () => screen.getByRole("button", { name: /生成安装计划/ });
const runButton = () => screen.findByRole("button", { name: "执行官方安装器并准备核心" });
const trust = () => screen.getByRole("checkbox", { name: /授权执行/ });

describe("official Forge-family installer preparation", () => {
  it.each([
    ["forge", "1.20.1", "47.4.28", 17],
    ["neoforge", "1.21.1", "21.1.268", 21],
  ] as const)("uses the reviewed %s ModLauncher version and keeps execution opt-in", async (source, gameVersion, build, javaMajor) => {
    const user = userEvent.setup();
    const plan = executablePlan(source);
    const { planCore, installCore } = setup({
      ...plan, gameVersion, javaMajor, java: { requiredMajor: javaMajor, compatible: true },
      artifact: { ...plan.artifact, upstream: { [source]: build } },
    }, "stopped", gameVersion);
    await user.click(planButton());
    const execute = await runButton();
    expect(planCore).toHaveBeenCalledWith("fixture-a", { source, gameVersion });
    expect(screen.getByText(/安装器还会联网获取版本映射/)).toBeVisible();
    expect(screen.getByText(build)).toBeVisible();
    expect(trust()).not.toBeChecked();
    expect(execute).toBeDisabled();
    expect(installCore).not.toHaveBeenCalled();
    await user.click(trust());
    await user.click(execute);
    expect(installCore).toHaveBeenCalledWith("fixture-a", {
      source, gameVersion, build, expectedSha1: sha1, installerTrusted: true, confirm: true, downloadOnly: false,
    });
  });

  it.each(["forge", "neoforge"] as const)("reviews and executes the exact %s build through a successful Operation", async (source) => {
    const user = userEvent.setup();
    const { planCore, installCore, getOperation, getInstanceCore, onNotify } = setup(executablePlan(source));
    await user.click(planButton());
    expect(planCore).toHaveBeenCalledWith("fixture-a", { source, gameVersion: "26.3" });
    const submit = await runButton();
    expect(screen.getByText(builds[source])).toBeVisible();
    expect(screen.getByText(sha1)).toBeVisible();
    expect(submit).toBeDisabled();
    await user.click(trust());
    expect(submit).toBeEnabled();
    await user.click(submit);

    expect(installCore).toHaveBeenCalledTimes(1);
    expect(installCore).toHaveBeenCalledWith("fixture-a", {
      source, gameVersion: "26.3", build: builds[source],
      installerTrusted: true, confirm: true, downloadOnly: false, expectedSha1: sha1,
    });
    expect(screen.getByText(/等待准备核心/)).toBeVisible();
    expect(onNotify).not.toHaveBeenCalled();
    expect(planButton()).toBeDisabled();
    expect(await screen.findByText("核心已准备，可以进行启动检查。")).toBeVisible();
    expect(getOperation).toHaveBeenCalledWith("op-1");
    expect(onNotify).toHaveBeenCalledWith("官方安装器已完成核心准备，可进行启动检查");
    await waitFor(() => expect(getInstanceCore).toHaveBeenCalledTimes(2));
    expect(await runButton()).toBeDisabled();
  });

  it.each([
    { label: "missing Java binding", override: { java: { compatible: null } }, state: "stopped", hint: /请为实例绑定 Java 25/ },
    { label: "wrong Java binding", override: { java: { compatible: false } }, state: "stopped", hint: /请为实例绑定 Java 25/ },
    { label: "missing trust declaration", override: { requiresInstallerTrust: false }, state: "stopped", hint: /计划缺少经过校验/ },
    { label: "missing exact proof", override: { artifact: { upstream: { forge: "latest" }, hashes: { sha1: "bad" } } }, state: "stopped", hint: /计划缺少经过校验/ },
    { label: "different instance release", override: { gameVersion: "26.2" }, state: "stopped", hint: /请在 forge 26.2 实例/ },
    { label: "running instance", override: {}, state: "running", hint: /请先停服/ },
  ] as const)("keeps execution disabled with $label", async ({ override, state, hint }) => {
    const user = userEvent.setup();
    const { installCore } = setup({ ...executablePlan("forge"), ...override }, state);
    await user.click(planButton());
    const submit = await runButton();
    expect(screen.getByText(hint)).toBeVisible();
    expect(trust()).toBeDisabled();
    expect(submit).toBeDisabled();
    await user.click(submit);
    expect(installCore).not.toHaveBeenCalled();
    expect(screen.queryByRole("button", { name: /仅下载并校验/ })).toBeNull();
  });

  it("discards consent on replanning an exact build and when switching instances", async () => {
    const user = userEvent.setup();
    const { instance, changeInstance, planCore, installCore } = setup(executablePlan("neoforge"));
    await user.click(planButton());
    expect(await runButton()).toBeDisabled();
    await user.click(trust());
    expect(await runButton()).toBeEnabled();
    await user.type(screen.getByRole("textbox", { name: "构建版本（选填）" }), builds.neoforge);
    expect(screen.queryByRole("checkbox", { name: /授权执行/ })).toBeNull();
    await user.click(planButton());
    expect(planCore).toHaveBeenLastCalledWith(instance.id, { source: "neoforge", gameVersion: "26.3", build: builds.neoforge });
    expect(await runButton()).toBeDisabled();
    await user.click(trust());
    changeInstance({ ...instance, id: "fixture-b", name: "Fixture B" });
    expect(screen.queryByRole("checkbox", { name: /授权执行/ })).toBeNull();
    await user.click(planButton());
    expect(planCore).toHaveBeenLastCalledWith("fixture-b", { source: "neoforge", gameVersion: "26.3" });
    expect(await runButton()).toBeDisabled();
    expect(installCore).not.toHaveBeenCalled();
  });

  it("requires fresh review after the backend rejects a stale installer checksum", async () => {
    const user = userEvent.setup();
    const { installCore, onNotify } = setup(executablePlan("forge"));
    installCore.mockRejectedValueOnce(new ApiError({ code: "INSTALLER_PLAN_STALE", status: 409, message: "官方校验值已变化" }));
    await user.click(planButton());
    await runButton();
    await user.click(trust());
    await user.click(await runButton());
    expect(await screen.findByText(/重新生成计划并确认新的构建和官方 SHA-1/)).toBeVisible();
    expect(await runButton()).toBeDisabled();
    expect(installCore).toHaveBeenCalledTimes(1);
    expect(onNotify).not.toHaveBeenCalled();

    await user.click(planButton());
    expect(await runButton()).toBeDisabled();
    expect(trust()).not.toBeChecked();
  });

  it("does not report preparation from an unrelated succeeded Operation", async () => {
    const user = userEvent.setup();
    const { getOperation, onNotify } = setup(executablePlan("neoforge"));
    getOperation.mockResolvedValueOnce({ operation: { id: "unrelated", kind: installKind, state: "succeeded" } });
    await user.click(planButton());
    await runButton();
    await user.click(trust());
    await user.click(await runButton());
    await screen.findByText(/响应与当前实例的安装操作不一致/);
    const refresh = screen.getByRole("button", { name: /查询操作状态/ });
    expect(refresh).toBeEnabled();
    expect(onNotify).not.toHaveBeenCalled();
    expect(planButton()).toBeDisabled();
    await user.click(refresh);
    expect(await screen.findByText("核心已准备，可以进行启动检查。")).toBeVisible();
    expect(getOperation.mock.calls).toEqual([["op-1"], ["op-1"]]);
  });
});

it("separates installer bytes and dependency work, requires fresh trust after failure without replaying the request", async () => {
  const user = userEvent.setup();
  const { installCore, getOperation, onNotify } = setup(executablePlan("neoforge"));
  const running = { id: "first", instanceId: "fixture-a", kind: installKind, state: "running" };
  const counts = { done: 1048576, bytes: 1048576, total: 1048576 };
  installCore.mockResolvedValueOnce({ operation: { ...running, progress: { ...counts, phase: "download" } } });
  getOperation.mockResolvedValueOnce({ operation: { ...running, progress: {
    ...counts, phase: "downloading", total: 2097152,
  } } }).mockResolvedValueOnce({ operation: { ...running, progress: { ...counts, phase: "installing" } } })
    .mockResolvedValueOnce({ operation: { ...running, state: "failed", error: {
      code: "INSTALLER_DEPENDENCY_DOWNLOAD_FAILED", message: "private https://example.invalid/?key=secret",
    } } });
  await user.click(planButton());
  const run = await runButton();
  await user.click(trust());
  await user.click(run);
  expect(screen.getByText(/正在下载官方安装器/)).toHaveTextContent("100%");
  const server = await screen.findByText(/正在下载 Mojang 原版服务端/, {}, { timeout: 2000 });
  expect(server).toHaveTextContent("50% · 1.0 MiB / 2.0 MiB");
  const phase = await screen.findByText(/正在运行官方安装器并准备依赖/, {}, { timeout: 2000 });
  expect(phase).not.toHaveTextContent(/%|1048576|MiB/);
  expect(run).toBeDisabled();
  expect(await screen.findByText(/安装器未能下载依赖/, {}, { timeout: 2000 })).toHaveTextContent("稍后再确认安装");
  expect(screen.queryByText(/private|secret|example.invalid/)).toBeNull();
  expect(trust()).not.toBeChecked();
  expect(run).toBeDisabled();
  expect(installCore).toHaveBeenCalledTimes(1);
  expect(getOperation).toHaveBeenCalledTimes(3);
  expect(onNotify).not.toHaveBeenCalled();
  await user.click(trust());
  expect(run).toBeEnabled();
  expect(installCore).toHaveBeenCalledTimes(1);
  await user.click(run);
  expect(installCore).toHaveBeenCalledTimes(2);
});

it("does not guess that an unexplained installer exit was caused by the network", async () => {
  const user = userEvent.setup();
  const { installCore } = setup(executablePlan("forge"));
  installCore.mockResolvedValueOnce({ operation: { id: "exit", kind: installKind, state: "failed",
    error: { code: "INSTALLER_EXECUTION_FAILED", message: "官方安装器退出码 1" } } });
  await user.click(planButton());
  const run = await runButton();
  await user.click(trust());
  await user.click(run);
  const reason = await screen.findByText(/原因未确定/);
  expect(reason).toHaveTextContent("Java");
  expect(reason).not.toHaveTextContent(/网络|退出码/);
  expect(run).toBeDisabled();
});

it.each(["forge", "neoforge"] as const)("shows the current %s library separately from aggregate bytes and drops counts on verification", async source => {
  const user = userEvent.setup();
  const { installCore, getOperation } = setup(executablePlan(source));
  const running = { id: "job", instanceId: "fixture-a", kind: installKind, state: "running" };
  const counts = { done: 1048576, bytes: 1048576, total: 4194304, attempt: 2, libraryIndex: 7, libraryCount: 12 };
  installCore.mockResolvedValueOnce({ operation: { ...running, progress: { phase: "downloading", ...counts } } });
  getOperation.mockResolvedValueOnce({ operation: { ...running, progress: { phase: "checking-libraries", ...counts } } });
  await user.click(planButton());
  const run = await runButton();
  await user.click(trust());
  await user.click(run);
  const bar = screen.getByRole("progressbar", { name: "启动依赖已处理字节" });
  expect(bar).toHaveAttribute("max", "4194304");
  expect(bar).toHaveAttribute("value", "1048576");
  const status = screen.getByText(/正在准备启动依赖/);
  expect(status).toHaveTextContent("第 7 / 12 项");
  expect(status).toHaveTextContent("第 2 次尝试");
  expect(status).toHaveTextContent("25% · 1.0 MiB / 4.0 MiB");
  expect(status).not.toHaveTextContent("Mojang");
  expect(screen.getByText(/可在本地复用/)).toBeVisible();
  const checked = await screen.findByText(/正在校验依赖和启动文件/, {}, { timeout: 2000 });
  expect(checked).not.toHaveTextContent(/%|MiB|次尝试|第 7/);
  expect(screen.queryByRole("progressbar")).toBeNull();
  expect(installCore).toHaveBeenCalledOnce();
  expect(run).toBeDisabled();
});
