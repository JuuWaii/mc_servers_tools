import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import type { ApiClient } from "../../api/client";
import type { InstanceDetail, Meta } from "../../api/types";
import { InstancePage } from "./InstancePage";

const receipt = { id: "receipt", gameVersion: "1.21.4", provider: "fabric", artifactSha256: "a".repeat(64),
  artifactSize: 100, fingerprint: "b".repeat(64) };
const plan = { gameVersion: "1.21.4", receiptId: receipt.id, sha1: "c".repeat(40), fingerprint: "d".repeat(64),
  ready: false, size: 53477376 };
const task = { id: "task", kind: "core.fabric.prepare", instanceId: "one", state: "running",
  progress: { phase: "download", bytes: 1048576, total: plan.size } };
const base = { id: "one", name: "方屿测试", port: 25565, mcVersion: "1.21.4", state: "stopped",
  core: { type: "fabric" }, isolation: {}, metrics: {} } as InstanceDetail;
const meta = { canOperateInstances: true, canPrepareCore: true, capabilities: { startupEligibility: true,
  fabricServerPrepare: true, instances: { list: true, get: true }, events: {}, actions: { start: true } } } as Meta;

function fixture(options: { initial?: InstanceDetail; prepare?: () => Promise<unknown> } = {}) {
  const user = userEvent.setup();
  const api = {
    getStartupEligibility: vi.fn(async (instanceId: string) => ({ schemaVersion: 1, instanceId, checks: [],
      eligibility: "ready", receipt: { ...receipt } })),
    performAction: vi.fn(async () => ({ accepted: true })),
    planFabricServer: vi.fn(async () => ({ plan })),
    prepareFabricServer: vi.fn(options.prepare ?? (async () => ({ operation: task }))),
    getOperation: vi.fn(async () => ({ operation: { ...task, state: "succeeded" } })),
    prepareRepair: vi.fn(async () => ({ state: "stopped", save: "unconfirmed" })),
  };
  const reload = vi.fn();
  const page = (data: InstanceDetail, permissions = meta) => <InstancePage api={api as unknown as ApiClient}
    state={{ status: "success", data, error: null, loadedAtMs: 1765611123000 }}
    meta={permissions} tab="overview" onTabChange={vi.fn()} onNotify={vi.fn()} onBack={vi.fn()}
    onDeleted={vi.fn()} reload={reload} />;
  const view = render(page(options.initial ?? base));
  const launch = async () => {
    await user.click(await screen.findByRole("button", { name: "核对并启动…" }));
    return within(await screen.findByRole("dialog", { name: "启动实例" }));
  };
  return { user, api, reload, launch, page, ...view };
}

describe("Fabric in the launch review", () => {
  it("keeps direct launch optional and uses the current receipt without a metadata request", async () => {
    const { user, api, launch } = fixture();
    const modal = await launch();
    expect(modal.getByText(/直接启动/)).toBeVisible();
    await user.click(modal.getByRole("checkbox"));
    await user.click(modal.getByRole("button", { name: "确认启动" }));
    expect(api.planFabricServer).not.toHaveBeenCalled();
    expect(api.prepareFabricServer).not.toHaveBeenCalled();
    expect(api.performAction).toHaveBeenCalledExactlyOnceWith("one", { action: "start", trustJar: true, coreReceiptId: receipt.id });
  });

  it("shares the same plan and operation between the overview and launch review, without starting for the user", async () => {
    const { user, api, launch } = fixture();
    await user.click(await screen.findByText(/加速 Fabric 首次启动/));
    await user.click(screen.getByRole("button", { name: "检查官方服务端" }));
    const modal = await launch();
    expect(modal.getByText(/Mojang · 1.21.4 · 51.0 MiB/)).toBeVisible();
    expect(api.prepareFabricServer).not.toHaveBeenCalled();
    await user.click(modal.getByRole("checkbox"));
    await user.click(modal.getByRole("button", { name: /确认预下载/ }));
    expect(modal.getByRole("checkbox")).toBeDisabled();
    expect(modal.getByRole("button", { name: "确认启动" })).toBeDisabled();
    await user.keyboard("{Escape}");
    expect(screen.getByText(/正在下载 1%/)).toBeVisible();
    const next = await launch();
    expect(await next.findByText(/原版服务端已校验/, {}, { timeout: 3000 })).toBeVisible();
    expect(next.getByRole("button", { name: "确认启动" })).toBeDisabled();
    expect(api.planFabricServer).toHaveBeenCalledTimes(1);
    expect(api.prepareFabricServer).toHaveBeenCalledExactlyOnceWith(base.id, plan.fingerprint);
    expect(api.getOperation).toHaveBeenCalledExactlyOnceWith("task");
    expect(api.performAction).not.toHaveBeenCalled();
    await user.click(next.getByRole("checkbox"));
    await user.click(next.getByRole("button", { name: "确认启动" }));
    expect(api.performAction).toHaveBeenCalledTimes(1);
  });

  it.each([
    async () => { throw Object.assign(Error(), { name: "TimeoutError" }); },
    async () => ({ operation: { ...task, instanceId: "two", state: "succeeded" } }),
    async () => ({ operation: { ...task, state: "stale" } }),
  ])("blocks launch until an uncertain preparation has been checked again", async prepare => {
    const { user, api, launch } = fixture({ prepare });
    const modal = await launch();
    await user.click(modal.getByRole("button", { name: "检查官方服务端" }));
    await user.click(modal.getByRole("checkbox"));
    await user.click(modal.getByRole("button", { name: /确认预下载/ }));
    expect(modal.getByRole("button", { name: "确认启动" })).toBeDisabled();
    expect(modal.queryByText(/已校验/)).toBeNull();
    api.planFabricServer.mockResolvedValueOnce({ plan: { ...plan, ready: true } });
    await user.click(modal.getByRole("button", { name: "重新检查" }));
    expect(modal.getByRole("button", { name: "确认启动" })).toBeEnabled();
    expect(api.prepareFabricServer).toHaveBeenCalledTimes(1);
    expect(api.performAction).not.toHaveBeenCalled();
  });

  it("does not reuse a late reply on another instance with the same game version", async () => {
    let resolve!: (value: { plan: typeof plan }) => void;
    const { user, api, launch, page, rerender } = fixture();
    api.planFabricServer.mockImplementationOnce(() => new Promise(ok => { resolve = ok; }));
    const modal = await launch();
    await user.click(modal.getByRole("button", { name: "检查官方服务端" }));
    rerender(page({ ...base, id: "two" }));
    await act(async () => resolve({ plan: { ...plan, ready: true } }));
    expect((await launch()).queryByText(/已校验/)).toBeNull();
    expect(api.prepareFabricServer).not.toHaveBeenCalled();
  });

  it("opens the fold after a confirmed timeout repair without network or installation", async () => {
    const initial: InstanceDetail = { ...base, state: "crashed", repairRevision: "a".repeat(32),
      exitDiagnosis: { code: "fabric-download-timeout", seq: 3, scanned: 28, exitedAtMs: 1765611123000, partial: false } };
    const { user, api, reload, page, rerender } = fixture({ initial });
    expect(screen.getByText("Fabric 下载原版服务端时超时")).toBeVisible();
    expect(screen.queryByText(/加速 Fabric 首次启动/, { selector: "summary" })).toBeNull();
    await user.click(screen.getByRole("button", { name: "进入停服维护" }));
    expect(api.prepareRepair).not.toHaveBeenCalled();
    await user.click(screen.getByRole("button", { name: "确认进入维护" }));
    expect(reload).toHaveBeenCalledOnce();
    rerender(page({ ...base, stateReason: "repair-after-crash" }));
    const summary = await screen.findByText(/加速 Fabric 首次启动/, { selector: "summary" });
    await waitFor(() => expect(summary.closest("details")).toHaveAttribute("open"));
    expect(summary).toHaveFocus();
    expect(api.prepareFabricServer).not.toHaveBeenCalled();
    expect(api.planFabricServer).not.toHaveBeenCalled();
    expect(api.performAction).not.toHaveBeenCalled();
  });
});
