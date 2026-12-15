import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { ApiClient } from "../../api/client";
import { ApiError, NetworkError } from "../../api/errors";
import type { CoreLibraryEntry } from "../../api/types";
import { CoreLibraryDownload } from "./CoreLibraryDownload";
import { OfflineCoreDialog, offlineStatus } from "./OfflineCoreDialog";

const entry: CoreLibraryEntry = {
  key: "1".repeat(64), sha256: "2".repeat(64), source: "mojang", fileName: "server.jar",
  gameVersion: "1.21.4", size: 56_880_250, build: "1.21.4", available: true, offlineVerifiedAtMs: 1736000000000,
};
const unit = { name: "新服", id: "new", state: "stopped", core: "vanilla", port: 25566, mcVersion: entry.gameVersion };
const check = { receipt: null, instanceId: unit.id, checks: [
  { code: "INSTANCE_STOPPED", ok: true },
  { code: "CORE_RECEIPT_PRESENT", ok: false, reasonCode: "CORE_RECEIPT_REQUIRED" },
  { code: "JAVA_BINDING_READY", ok: false },
] };
const receipt = { provider: entry.source, gameVersion: entry.gameVersion, artifactSha256: entry.sha256, artifactSize: entry.size };
const registered = { ...check, receipt, checks: [{ code: "CORE_RECEIPT_PRESENT", ok: true }] };
const op = { id: "one", instanceId: unit.id, kind: "core.install", state: "succeeded" };

function apiFor() {
  return {
    listCoreLibrary: vi.fn().mockResolvedValue({ items: [entry], canInstallOffline: true }),
    listInstances: vi.fn().mockResolvedValue({ items: [unit], nextCursor: null }),
    getInstance: vi.fn().mockResolvedValue({ instance: { ...unit, core: { type: unit.core } } }),
    getStartupEligibility: vi.fn().mockResolvedValueOnce(check).mockResolvedValue(registered),
    installOfflineCore: vi.fn().mockResolvedValue({ operation: op }),
    getOperation: vi.fn().mockResolvedValue({ operation: op }),
    verifyCoreLibrary: vi.fn(), coreLibraryBuilds: vi.fn(), planCoreLibrary: vi.fn(), downloadCoreLibrary: vi.fn(),
  };
}
const renderDialog = (api: ReturnType<typeof apiFor>) =>
  render(<OfflineCoreDialog entry={entry} api={api as unknown as ApiClient} onClose={vi.fn()} />);
const confirm = () => screen.getByRole("button", { name: "确认安装" });
async function select(id = unit.id) {
  fireEvent.change(await screen.findByRole("combobox", { name: "目标实例" }), { target: { value: id } });
}
async function submit(api: ReturnType<typeof apiFor>) {
  renderDialog(api);
  await select();
  await waitFor(() => expect(confirm()).toBeEnabled());
  fireEvent.click(confirm());
}

it("sends exactly a bound file selection and instance ID, without retrying the install", async () => {
  const send = vi.fn(async () => { throw new Error("disconnected"); });
  const client = new ApiClient({ fetchImpl: send, retries: 3 });
  const body = { instanceId: unit.id, expectedSha256: entry.sha256, verifiedAtMs: entry.offlineVerifiedAtMs! };
  await expect(client.installOfflineCore(entry.key, { ...body, fileName: "extra" } as typeof body)).rejects.toThrow();
  expect(send).toHaveBeenCalledTimes(1);
  expect(send).toHaveBeenCalledWith(expect.stringContaining("/sources/core-library/" + entry.key + "/install-offline"),
    expect.objectContaining({ method: "POST", body: JSON.stringify(body) }));
});

it("distinguishes unconfirmed old files from supported, protected and unusable files", () => {
  expect(offlineStatus(entry)).toBe("ready");
  for (const offlineVerifiedAtMs of [0, 2.5, -2, Number.MAX_SAFE_INTEGER, NaN, undefined])
    expect(offlineStatus({ ...entry, offlineVerifiedAtMs })).toBe("unconfirmed");
  for (const patch of [{ build: "1.2" }, { gameVersion: "1.3/4" }, { source: "paper" as const, build: "01" }, { key: "../source" }, { size: 0 }, { sha256: "x" }, { available: false },
    { source: "forge" as const }, { source: "fabric" as const }, { source: "neoforge" as const }])
    expect(offlineStatus({ ...entry, ...patch })).toBe("unsupported");
});

it("keeps old or read-only libraries unchanged and never treats a local checksum as source proof", async () => {
  const api = apiFor();
  api.listCoreLibrary.mockResolvedValueOnce({ items: [entry] })
    .mockResolvedValueOnce({ items: [{ ...entry, offlineVerifiedAtMs: undefined }], canInstallOffline: true });
  api.verifyCoreLibrary.mockResolvedValue({ verified: true, sha256: entry.sha256 });
  function library() { return render(<CoreLibraryDownload api={api as unknown as ApiClient} source="mojang" version="" />); }
  const view = library();
  await screen.findByText(/server.jar/);
  expect(screen.queryByText("安装到实例")).toBeNull();
  expect(screen.queryByText(/请先联网/)).toBeNull();
  view.unmount();
  library();
  await screen.findByText(/请先联网/);
  fireEvent.click(screen.getByText("重新校验"));
  await screen.findByText("校验通过");
  expect(screen.queryByText("安装到实例")).toBeNull();
  expect(api.listInstances).not.toHaveBeenCalled();
});

const old = { ...entry, offlineVerifiedAtMs: undefined };
const selection = { source: entry.source, gameVersion: entry.gameVersion, build: entry.build };
const plan = { ...selection, key: entry.key,
  artifact: { fileName: entry.fileName, size: entry.size, hashes: { sha1: "a".repeat(40) } } };

async function openReview(api: ReturnType<typeof apiFor>, proposal = plan) {
  api.listCoreLibrary.mockResolvedValueOnce({ items: [old], canInstallOffline: true });
  api.planCoreLibrary.mockResolvedValue({ plan: proposal });
  render(<CoreLibraryDownload api={api as unknown as ApiClient} source="paper" version="" />);
  fireEvent.click(await screen.findByRole("button", { name: "联网核对来源" }));
}

it("renews an old entry only on confirmation, using the selected key and the three trusted fields", async () => {
  const api = apiFor();
  api.downloadCoreLibrary.mockResolvedValue({ operation: { ...op, instanceId: null, kind: "core.library.download" } });
  await openReview(api);
  await screen.findByText("确认核对");
  expect(api.planCoreLibrary).toHaveBeenCalledWith(selection, expect.any(AbortSignal));
  expect(api.downloadCoreLibrary).not.toHaveBeenCalled();
  fireEvent.click(screen.getByText("取消"));
  expect(api.downloadCoreLibrary).not.toHaveBeenCalled();
  fireEvent.click(screen.getByText("联网核对来源"));
  fireEvent.click(await screen.findByText("确认核对"));
  expect(api.downloadCoreLibrary).toHaveBeenCalledTimes(1);
  expect(api.downloadCoreLibrary).toHaveBeenCalledWith(selection, entry.key);
  await screen.findByText("安装到实例");
  expect(api.installOfflineCore).not.toHaveBeenCalled();
});

it.each([
  { ...plan, key: "9".repeat(64) }, { ...plan, source: "paper" as const },
  { ...plan, build: "1.20" }, { ...plan, gameVersion: "1.19" },
  { ...plan, artifact: { ...plan.artifact, fileName: "other.jar" } },
  { ...plan, artifact: { ...plan.artifact, size: entry.size + 1 } },
  { ...plan, artifact: { ...plan.artifact, hashes: { sha1: "invalid" } } },
])("keeps a changed upstream plan out of the offline workflow %#", async replacement => {
  const api = apiFor();
  await openReview(api, replacement);
  await screen.findByText(/官方构建与缓存记录不一致/);
  expect(screen.queryByText("确认核对")).toBeNull();
  expect(api.downloadCoreLibrary).not.toHaveBeenCalled();
});

it.each([{ version: "1.20.1" }, { loader: "forge" }, { loaderVersion: "42" }])(
  "rejects a target reconfigured after the list was read %#", async patch => {
    const api = apiFor();
    api.getInstance.mockResolvedValue({ instance: { ...unit, core: { type: unit.core, ...patch } } });
    renderDialog(api);
    await select();
    await screen.findByText(/实例状态或版本已变化/);
    expect(confirm()).toBeDisabled();
    expect(api.installOfflineCore).not.toHaveBeenCalled();
  });

it("shows only stopped instances matching both game and core, including later pages, without preselecting one", async () => {
  const api = apiFor();
  api.listInstances.mockResolvedValueOnce({ items: [
    { ...unit, coreVersion: "1.19.4" }, { ...unit, loader: "forge" }, { ...unit, loaderVersion: "1" },
    { ...unit, state: "running" }, { ...unit, mcVersion: "1.20.4" }, { ...unit, core: "paper" },
  ], nextCursor: "more" }).mockResolvedValueOnce({ items: [unit, { ...unit, core: { type: "vanilla" } }], nextCursor: null });
  render(<CoreLibraryDownload api={api as unknown as ApiClient} source="mojang" version="" />);
  fireEvent.click(await screen.findByText("安装到实例"));
  expect(confirm()).toBeDisabled();
  fireEvent.click(await screen.findByText("加载更多实例"));
  expect(await screen.findByRole("combobox", { name: "目标实例" })).toHaveValue("");
  expect(api.listInstances).toHaveBeenLastCalledWith({ state: "stopped", cursor: "more" });
  expect(screen.getAllByRole("option")).toHaveLength(2);
  expect(api.getInstance).not.toHaveBeenCalled();
  await select();
  await waitFor(() => expect(confirm()).toBeEnabled());
  const first = confirm();
  fireEvent.click(first);
  fireEvent.click(first);
  expect(await screen.findByText(/已登记所选核心/)).toBeVisible();
  expect(api.installOfflineCore).toHaveBeenCalledTimes(1);
  expect(api.installOfflineCore).toHaveBeenCalledWith(entry.key, {
    instanceId: unit.id, expectedSha256: entry.sha256, verifiedAtMs: entry.offlineVerifiedAtMs,
  });
  expect(api.getStartupEligibility).toHaveBeenCalledTimes(2);
  expect(api.coreLibraryBuilds).not.toHaveBeenCalled();
  expect(api.planCoreLibrary).not.toHaveBeenCalled();
  expect(api.downloadCoreLibrary).not.toHaveBeenCalled();
});

it.each([
  [registered, "实例已有核心"],
  [{ ...check, instanceId: "other" }, "实例状态或版本已变化"],
  [{ ...check, checks: [{ code: "CORE_RECEIPT_PRESENT", ok: false, reasonCode: "CORE_RECEIPT_PAIR_INCONSISTENT" }] },
    "无法确认实例是否已有核心"],
  [{ ...check, checks: [...check.checks, { code: "STORAGE_RESTORE_CLEAR", ok: false }] }, "未完成的变更"],
])("does not offer installation into a conflicting or unconfirmed target %#", async (data, text) => {
  const api = apiFor();
  api.getStartupEligibility.mockReset().mockResolvedValue(data);
  renderDialog(api);
  await select();
  expect(await screen.findByText(new RegExp(text))).toBeVisible();
  expect(confirm()).toBeDisabled();
  expect(api.installOfflineCore).not.toHaveBeenCalled();
});

it("discards a delayed readiness check after a selection change", async () => {
  const api = apiFor();
  const second = { ...unit, id: "other", name: "旧服" };
  api.listInstances.mockResolvedValue({ items: [unit, second], nextCursor: null });
  let resolve!: (data: unknown) => void;
  api.getStartupEligibility.mockReset().mockReturnValueOnce(new Promise(done => { resolve = done; }))
    .mockResolvedValue({ ...registered, instanceId: "other" });
  api.getInstance.mockResolvedValueOnce({ instance: unit }).mockResolvedValue({ instance: second });
  renderDialog(api);
  await select();
  await select("other");
  await screen.findByText(/实例已有核心/);
  await act(async () => resolve(check));
  expect(confirm()).toBeDisabled();
  expect(screen.getByText(/实例已有核心/)).toBeVisible();
});

it("follows only the accepted job and confirms the actual installed digest", async () => {
  const api = apiFor();
  api.installOfflineCore.mockResolvedValue({ operation: { ...op, state: "queued" } });
  await submit(api);
  await screen.findByText(/已登记所选核心/, {}, { timeout: 4500 });
  expect(api.getOperation).toHaveBeenCalledWith("one");
  expect(api.installOfflineCore).toHaveBeenCalledTimes(1);
});

it.each([
  { ...receipt, artifactSha256: "e".repeat(64) }, { ...receipt, provider: "paper" },
  { ...receipt, gameVersion: "1.21.3" }, { ...receipt, artifactSize: 10 }, null,
])("never reports installation when a successful job lacks a matching receipt %#", async replacement => {
  const api = apiFor();
  api.getStartupEligibility.mockResolvedValue({ ...registered, receipt: replacement });
  await submit(api);
  expect(await screen.findByText(/尚未查到/)).toBeVisible();
  expect(screen.queryByText("打开实例")).toBeNull();
  expect(screen.queryByText("确认安装")).toBeNull();
});

it.each([
  new NetworkError("connection lost"),
  new ApiError({ status: 503, code: "UNAVAILABLE", message: "不可用" }),
])("allows checking a lost response without issuing a second POST %#", async error => {
  const api = apiFor();
  api.installOfflineCore.mockRejectedValue(error);
  await submit(api);
  fireEvent.click(await screen.findByText("重新核对结果"));
  expect(await screen.findByText(/已登记所选核心/)).toBeVisible();
  expect(api.installOfflineCore).toHaveBeenCalledTimes(1);
});

it("does not treat a conflicting installed file as a valid registration", async () => {
  const api = apiFor();
  api.getStartupEligibility.mockReset().mockResolvedValueOnce(check).mockResolvedValue({ ...check, receipt });
  await submit(api);
  expect(await screen.findByText(/尚未查到/)).toBeVisible();
  expect(screen.queryByText("打开实例")).toBeNull();
});

it("does not follow a job for another instance", async () => {
  const api = apiFor();
  api.installOfflineCore.mockResolvedValue({ operation: { ...op, state: "running", instanceId: "other" } });
  await submit(api);
  await screen.findByText("重新核对结果");
  expect(api.getOperation).not.toHaveBeenCalled();
  expect(screen.queryByText("打开实例")).toBeNull();
});

const action = (name: string) => screen.getByRole("button", { name });
const matching = () => screen.findByRole("button", { name: "新建匹配实例" });
const submitTarget = () => action("创建并核对");
async function fillTarget(name: string, port = "") {
  fireEvent.click(await matching());
  expect(screen.queryByRole("combobox")).toBeNull();
  fireEvent.change(screen.getByRole("textbox", { name: "实例名" }), { target: { value: name } });
  fireEvent.change(screen.getByRole("textbox", { name: /^端口/ }), { target: { value: port } });
}

it.each([
  { source: "mojang", core: "vanilla", build: "1.21.4", port: "" },
  { source: "paper", core: "paper", build: "232", port: "25566" },
  { source: "folia", core: "folia", build: "6", port: "" },
] as const)("creates a stopped $core target but waits for a second confirmation to install", async spec => {
  const other = { ...unit, id: "same-label", core: spec.core, port: 25588 };
  const instance = { ...unit, core: { type: spec.core } };
  const api = { ...apiFor(), createInstance: vi.fn().mockResolvedValue({ instance }) };
  api.getInstance.mockResolvedValue({ instance });
  api.listInstances.mockResolvedValue({ items: [other], nextCursor: "another-page" });
  const reloadInstances = vi.fn();
  render(<OfflineCoreDialog api={api as unknown as ApiClient} entry={{ ...entry, source: spec.source, build: spec.build }}
    reloadInstances={reloadInstances} onClose={vi.fn()} />);
  await fillTarget("  " + unit.name + "  ", spec.port);
  expect(screen.getByText(/Minecraft 1.21.4/)).toBeVisible();
  expect(screen.getByText(new RegExp("构建 " + spec.build))).toBeVisible();
  fireEvent.click(submitTarget());
  await screen.findByText(/将安装到/);
  expect(api.createInstance).toHaveBeenCalledExactlyOnceWith({
    core: spec.core, mcVersion: entry.gameVersion, name: unit.name, port: spec.port ? 25566 : null,
  });
  expect(api.getInstance).toHaveBeenCalledExactlyOnceWith(unit.id);
  expect(api.getStartupEligibility).toHaveBeenCalledExactlyOnceWith(unit.id);
  expect(reloadInstances).toHaveBeenCalledOnce();
  expect(api.listInstances).toHaveBeenCalledTimes(2);
  expect(screen.getByRole("combobox", { name: "目标实例" })).toHaveValue(unit.id);
  expect(api.installOfflineCore).not.toHaveBeenCalled();
  expect(api.downloadCoreLibrary).not.toHaveBeenCalled();
  expect(confirm()).toBeEnabled();
  fireEvent.click(confirm());
  expect(api.installOfflineCore).toHaveBeenCalledExactlyOnceWith(entry.key, {
    instanceId: unit.id, expectedSha256: entry.sha256, verifiedAtMs: entry.offlineVerifiedAtMs,
  });
  await act(async () => {});
});

it("checks a port locally, retains input on conflict and prevents two outstanding creates", async () => {
  const api = { ...apiFor(), createInstance: vi.fn().mockRejectedValueOnce(
    new ApiError({ code: "INSTANCE_PORT_CONFLICT", status: 409, message: "internal" })) };
  api.listInstances.mockResolvedValue({ items: [] });
  renderDialog(api);
  await fillTarget(unit.name, "65536");
  fireEvent.click(submitTarget());
  expect(screen.getByRole("alert")).toHaveTextContent("1–65535");
  expect(api.createInstance).not.toHaveBeenCalled();
  const port = screen.getByRole("textbox", { name: /^端口/ });
  fireEvent.change(port, { target: { value: "25561" } });
  fireEvent.click(submitTarget());
  expect(await screen.findByRole("alert")).toHaveTextContent("已被其他实例占用");
  expect(port).toHaveValue("25561");
  expect(screen.getByLabelText("实例名")).toHaveValue(unit.name);
  api.createInstance.mockImplementation(() => new Promise(() => {}));
  fireEvent.change(port, { target: { value: "" } });
  const form = port.closest("form")!;
  act(() => { fireEvent.submit(form); fireEvent.submit(form); });
  expect(api.createInstance).toHaveBeenCalledTimes(2);
  expect(action("取消")).toBeDisabled();
  expect(api.installOfflineCore).not.toHaveBeenCalled();
});

it.each(["network", "timeout", "server", "invalid", "wrong-port", "different-version"])(
  "leaves an ambiguous create unselected with no second POST (%s)", async mode => {
    const api = { ...apiFor(), createInstance: vi.fn() };
    if (mode === "network") api.createInstance.mockRejectedValue(new NetworkError("confidential"));
    if (mode === "server" || mode === "timeout") api.createInstance.mockRejectedValue(new ApiError({
      code: "SERVER", status: mode === "timeout" ? 408 : 503, message: "confidential",
    }));
    if (mode === "invalid") api.createInstance.mockResolvedValue({ instance: {} });
    if (mode === "wrong-port" || mode === "different-version") api.createInstance.mockResolvedValue({
      instance: { ...unit, core: { type: "vanilla" }, ...(mode === "wrong-port" ? { port: 25599 } : { mcVersion: "26.1" }) },
    });
    renderDialog(api);
    await fillTarget(unit.name, "25566");
    fireEvent.click(submitTarget());
    expect(await screen.findByRole("alert")).toHaveTextContent("未能确认创建结果");
    expect(screen.queryByText(/confidential/)).toBeNull();
    await waitFor(() => expect(api.listInstances).toHaveBeenCalledTimes(2));
    expect(await screen.findByRole("combobox", { name: "目标实例" })).toHaveValue("");
    expect(api.createInstance).toHaveBeenCalledOnce();
    expect(screen.queryByText("新建匹配实例")).toBeNull();
    expect(api.installOfflineCore).not.toHaveBeenCalled();
    expect(confirm()).toBeDisabled();
  });

it("keeps the prior selection on cancel and blocks a target changed after creation", async () => {
  const api = { ...apiFor(), createInstance: vi.fn().mockResolvedValue({ instance: { ...unit, core: { type: unit.core } } }) };
  const previous = { ...unit, id: "old" };
  api.listInstances.mockResolvedValue({ items: [previous] });
  api.getInstance.mockResolvedValueOnce({ instance: previous });
  api.getStartupEligibility.mockReset().mockResolvedValueOnce({ ...check, instanceId: previous.id }).mockResolvedValue(registered);
  renderDialog(api);
  await select(previous.id);
  await screen.findByText(/将安装到/);
  await fillTarget("临时名字");
  fireEvent.click(action("取消"));
  expect(screen.getByRole("combobox", { name: "目标实例" })).toHaveValue(previous.id);
  expect(api.createInstance).not.toHaveBeenCalled();
  await fillTarget(unit.name);
  fireEvent.click(submitTarget());
  expect(await screen.findByText(/实例已有核心/)).toBeVisible();
  expect(confirm()).toBeDisabled();
  expect(api.installOfflineCore).not.toHaveBeenCalled();
});
