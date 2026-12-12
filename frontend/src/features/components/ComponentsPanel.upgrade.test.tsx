import { describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { ComponentsPanel } from "./ComponentsPanel";
import type { ApiClient } from "../../api/client";
import type { ComponentRecord, InstanceDetail, Meta } from "../../api/types";

const baseComponent: ComponentRecord = {
  id: "modrinth:Vebnzrzj", source: "modrinth", kind: "plugin", type: "plugin",
  project: { id: "Vebnzrzj", slug: "luckperms", title: "LuckPerms" },
  version: "v5.5.53-bukkit", file: "LuckPerms-Bukkit-5.5.53.jar", fileName: "LuckPerms-Bukkit-5.5.53.jar",
  sha256: "a".repeat(64), enabled: true,
};
const plan = {
  source: "modrinth", installable: true, kind: "plugin",
  project: { id: "Vebnzrzj", slug: "luckperms", title: "LuckPerms" },
  version: { id: "b0mk8uS6", versionNumber: "v5.5.71-bukkit" },
  file: { fileName: "LuckPerms-Bukkit-5.5.71.jar", size: 1501521, sha1: "f".repeat(40), sha512: "f".repeat(128), url: "https://cdn.example.invalid/x.jar" },
  blockers: [], warnings: [], dependencies: null, autoInstall: false,
} as const;
const instance = { id: "inst-1", state: "stopped", mcVersion: "1.21.4", core: { type: "paper", loader: null } } as unknown as InstanceDetail;
const meta = (upgrade = true) => ({ capabilities: { components: { list: true, install: true, lifecycle: true, upgrade } } }) as unknown as Meta;

function makeApi(component: ComponentRecord, opts: { operationStates?: string[]; getOperationImpl?: (...args: unknown[]) => Promise<unknown> } = {}) {
  const states = opts.operationStates ?? ["succeeded"];
  let call = 0;
  const api = {
    listComponents: vi.fn(async () => ({ components: [component], restartRequired: false })),
    getImportedComponentInventory: vi.fn(async () => ({ imported: { status: "absent", readOnly: true, managed: false, archiveSha256: null, entries: [] } })),
    planComponent: vi.fn(async () => ({ plan })),
    upgradeComponent: vi.fn(async () => ({ operation: { id: "op-upgrade", kind: "components.upgrade", instanceId: "inst-1", state: "queued" }, restartRequired: false })),
    installComponent: vi.fn(),
    getOperation: opts.getOperationImpl ?? vi.fn(async () => {
      const state = states[Math.min(call++, states.length - 1)];
      return { operation: { id: "op-upgrade", kind: "components.upgrade", instanceId: "inst-1", state, error: state === "failed" ? { message: "upgrade failed" } : null } };
    }),
  } as unknown as ApiClient & {
    listComponents: ReturnType<typeof vi.fn>; planComponent: ReturnType<typeof vi.fn>;
    upgradeComponent: ReturnType<typeof vi.fn>; getOperation: ReturnType<typeof vi.fn>;
  };
  return api;
}

async function openAndPlan(user: ReturnType<typeof userEvent.setup>, api: ReturnType<typeof makeApi>) {
  await user.click(await screen.findByRole("button", { name: "升级…" }));
  await user.click(await screen.findByRole("button", { name: "生成同项目升级计划" }));
  await waitFor(() => expect(api.planComponent).toHaveBeenCalledTimes(1));
  await screen.findByText(/升级计划：可升级/);
}

describe("ComponentsPanel upgrade readiness and terminal operation", () => {
  it("disables upgrade without stopped/capability/supported source and never calls plan/upgrade", async () => {
    const disabledApi = makeApi(baseComponent);
    const { rerender } = render(<ComponentsPanel api={disabledApi} meta={meta(false)} instance={instance} onNotify={() => {}} />);
    const button = await screen.findByRole("button", { name: "升级…" });
    expect(button).toBeDisabled();
    expect(disabledApi.planComponent).not.toHaveBeenCalled();
    expect(disabledApi.upgradeComponent).not.toHaveBeenCalled();

    rerender(<ComponentsPanel api={disabledApi} meta={meta(true)} instance={{ ...instance, state: "running" } as unknown as InstanceDetail} onNotify={() => {}} />);
    expect(await screen.findByRole("button", { name: "升级…" })).toBeDisabled();
    expect(disabledApi.planComponent).not.toHaveBeenCalled();

    const unsupported = { ...baseComponent, source: "unknown", project: null };
    const unsupportedApi = makeApi(unsupported);
    render(<ComponentsPanel api={unsupportedApi} meta={meta(true)} instance={instance} onNotify={() => {}} />);
    expect(await screen.findByRole("button", { name: "升级…" })).toBeDisabled();
    expect(unsupportedApi.planComponent).not.toHaveBeenCalled();
    expect(unsupportedApi.upgradeComponent).not.toHaveBeenCalled();
  });

  it("pins same project/kind and accepts upgrade only after terminal succeeded", async () => {
    const user = userEvent.setup();
    const api = makeApi(baseComponent, { operationStates: ["queued", "running", "succeeded"] });
    const onNotify = vi.fn();
    render(<ComponentsPanel api={api} meta={meta(true)} instance={instance} onNotify={onNotify} />);
    await openAndPlan(user, api);
    expect(api.planComponent).toHaveBeenCalledWith("inst-1", { source: "modrinth", projectIdOrSlug: "Vebnzrzj", kind: "plugin" });
    await user.click(screen.getByRole("button", { name: "确认升级" }));
    await waitFor(() => expect(api.upgradeComponent).toHaveBeenCalledWith("inst-1", baseComponent.id, { versionId: "b0mk8uS6" }));
    expect(onNotify).not.toHaveBeenCalledWith(expect.stringContaining("升级完成"));
    await waitFor(() => expect(onNotify).toHaveBeenCalledWith("组件升级完成，下次开服时生效。"), { timeout: 5000 });
    expect(api.getOperation).toHaveBeenCalledTimes(3);
  });

  it("local upgrade pins path/kind/trust through plan and upgrade body", async () => {
    const user = userEvent.setup();
    const local = { ...baseComponent, source: "local", project: null, kind: "plugin", file: "old.jar", fileName: "old.jar" };
    const api = makeApi(local);
    api.planComponent.mockResolvedValueOnce({ plan: { source: "local", installable: true, kind: "plugin", blockers: [], warnings: [], dependencies: null, file: { sha256: "a".repeat(64), size: 10 }, autoInstall: false } });
    api.getOperation.mockResolvedValueOnce({ operation: { id: "op-upgrade", kind: "components.upgrade", instanceId: "inst-1", state: "succeeded", error: null } });
    const onNotify = vi.fn();
    render(<ComponentsPanel api={api} meta={meta(true)} instance={instance} onNotify={onNotify} />);
    await user.click(await screen.findByRole("button", { name: "升级…" }));
    fireEvent.change(await screen.findByPlaceholderText("<data>/imports/foo-new.jar"), { target: { value: "data/imports/new.jar" } });
    await user.click(screen.getByRole("checkbox"));
    await user.click(screen.getByRole("button", { name: "生成升级计划" }));
    await waitFor(() => expect(api.planComponent).toHaveBeenCalledWith("inst-1", { source: "local", path: "data/imports/new.jar", kind: "plugin", trustConfirmed: true }));
    await user.click(screen.getByRole("button", { name: "确认升级" }));
    await waitFor(() => expect(api.upgradeComponent).toHaveBeenCalledWith("inst-1", local.id, { path: "data/imports/new.jar", kind: "plugin", trustConfirmed: true }));
    await waitFor(() => expect(onNotify).toHaveBeenCalledWith("组件升级完成，下次开服时生效。"));
  });

  it("invalidates a reviewed local plan immediately when path/trust changes; no upgrade", async () => {
    const user = userEvent.setup();
    const local = { ...baseComponent, source: "local", project: null, kind: "plugin", file: "old.jar", fileName: "old.jar" };
    const api = makeApi(local);
    api.planComponent.mockResolvedValueOnce({ plan: { source: "local", installable: true, kind: "plugin", blockers: [], warnings: [], dependencies: null, autoInstall: false } });
    render(<ComponentsPanel api={api} meta={meta(true)} instance={instance} onNotify={() => {}} />);
    await user.click(await screen.findByRole("button", { name: "升级…" }));
    const pathInput = await screen.findByPlaceholderText("<data>/imports/foo-new.jar");
    fireEvent.change(pathInput, { target: { value: "data/imports/old-reviewed.jar" } });
    await user.click(screen.getByRole("checkbox"));
    await user.click(screen.getByRole("button", { name: "生成升级计划" }));
    await screen.findByText(/升级计划：可升级/);
    fireEvent.change(pathInput, { target: { value: "data/imports/changed-after-plan.jar" } });
    expect(screen.getByRole("checkbox")).not.toBeChecked();
    expect(screen.getByRole("button", { name: "生成升级计划" })).toBeDisabled();
    expect(screen.queryByText(/升级计划：可升级/)).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "确认升级" })).toBeDisabled();
    expect(api.upgradeComponent).not.toHaveBeenCalled();
  });

  it("drops a late makePlan response after instance A→B switch", async () => {
    const user = userEvent.setup();
    const instanceB = { ...instance, id: "inst-2" } as unknown as InstanceDetail;
    let resolvePlan: (value: unknown) => void = () => {};
    const pendingPlan = new Promise((resolve) => { resolvePlan = resolve; });
    const api = makeApi(baseComponent);
    api.planComponent.mockReturnValueOnce(pendingPlan);
    const { rerender } = render(<ComponentsPanel api={api} meta={meta(true)} instance={instance} onNotify={() => {}} />);
    await user.click(await screen.findByRole("button", { name: "升级…" }));
    await user.click(await screen.findByRole("button", { name: "生成同项目升级计划" }));
    rerender(<ComponentsPanel api={api} meta={meta(true)} instance={instanceB} onNotify={() => {}} />);
    resolvePlan({ plan });
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(screen.queryByText(/升级计划：可升级/)).not.toBeInTheDocument();
    expect(api.upgradeComponent).not.toHaveBeenCalled();
  });

  it("drops a post-202 response after instance A→B switch before polling", async () => {
    const user = userEvent.setup();
    const instanceB = { ...instance, id: "inst-2" } as unknown as InstanceDetail;
    let resolve202: (value: unknown) => void = () => {};
    const pending202 = new Promise((resolve) => { resolve202 = resolve; });
    const api = makeApi(baseComponent);
    api.upgradeComponent.mockReturnValueOnce(pending202);
    const onNotify = vi.fn();
    const { rerender } = render(<ComponentsPanel api={api} meta={meta(true)} instance={instance} onNotify={onNotify} />);
    await openAndPlan(user, api);
    await user.click(screen.getByRole("button", { name: "确认升级" }));
    await waitFor(() => expect(api.upgradeComponent).toHaveBeenCalledTimes(1));
    rerender(<ComponentsPanel api={api} meta={meta(true)} instance={instanceB} onNotify={onNotify} />);
    resolve202({ operation: { id: "op-upgrade", kind: "components.upgrade", instanceId: "inst-1", state: "queued", error: null } });
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(api.getOperation).not.toHaveBeenCalled();
    expect(onNotify).not.toHaveBeenCalledWith(expect.stringContaining("升级完成"));
  });

  it("drops a late success after instance A→B switch", async () => {
    const user = userEvent.setup();
    let resolveOperation: (value: unknown) => void = () => {};
    const pending = new Promise((resolve) => { resolveOperation = resolve; });
    const api = makeApi(baseComponent, { getOperationImpl: vi.fn(() => pending) });
    const onNotify = vi.fn();
    const instanceB = { ...instance, id: "inst-2" } as unknown as InstanceDetail;
    const { rerender } = render(<ComponentsPanel api={api} meta={meta(true)} instance={instance} onNotify={onNotify} />);
    await openAndPlan(user, api);
    await user.click(screen.getByRole("button", { name: "确认升级" }));
    await waitFor(() => expect(api.upgradeComponent).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(api.getOperation).toHaveBeenCalledTimes(1), { timeout: 3000 });
    rerender(<ComponentsPanel api={api} meta={meta(true)} instance={instanceB} onNotify={onNotify} />);
    resolveOperation({ operation: { id: "op-upgrade", kind: "components.upgrade", instanceId: "inst-1", state: "succeeded", error: null } });
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(onNotify).not.toHaveBeenCalledWith(expect.stringContaining("升级完成"));
  });
});
