import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { ApiClient } from "../../api/client";
import type { InstanceDetail, Meta, StartupEligibility, StartupReceipt } from "../../api/types";
import { FabricServer, fabricReceipt, useFabricPreparation } from "./FabricServer";

const receipt: StartupReceipt = { id: "r1", gameVersion: "1.21.4", provider: "fabric",
  artifactSha256: "b".repeat(64), artifactSize: 50, fingerprint: "c".repeat(64) };
const plan = { gameVersion: receipt.gameVersion, receiptId: receipt.id, sha1: "1".repeat(40),
  fingerprint: "3".repeat(64), ready: false, size: 10485760 };
const op = { id: "op", kind: "core.fabric.prepare", instanceId: "abc", state: "running",
  progress: { phase: "download", bytes: 5 * 1048576, total: plan.size } };

function fixture(mocks: object = {}) {
  const api = {
    planFabricServer: vi.fn(async () => ({ plan })),
    prepareFabricServer: vi.fn(async () => ({ operation: op })),
    getOperation: vi.fn(async () => ({ operation: { ...op, state: "succeeded" } })),
    ...mocks,
  };
  const onTask = vi.fn();
  const user = userEvent.setup();
  function Overview() {
    const preparation = useFabricPreparation(api as unknown as ApiClient, "abc", receipt, onTask);
    return preparation && <FabricServer preparation={preparation} />;
  }
  const view = render(<Overview />);
  const click = (name: RegExp) => user.click(screen.getByRole("button", { name }));
  const open = () => user.click(screen.getByText(/加速 Fabric 首次启动/));
  return { api, onTask, view, open, click };
}

describe("Fabric 预下载", () => {
  it("只向可操作的停服 Fabric 实例显示，旧后台、过期凭据及只读会话隐藏", () => {
    const instance = { id: "abc", state: "stopped", core: { type: "fabric" }, mcVersion: "1.21.4" } as InstanceDetail;
    const meta = { capabilities: { fabricServerPrepare: true }, canPrepareCore: true } as Meta;
    const check = { instanceId: instance.id, receipt } as StartupEligibility;
    expect(fabricReceipt(instance, meta, check)).toEqual(receipt);
    for (const changed of [{ canPrepareCore: false }, { canOperateInstances: false }, { capabilities: {} }]) {
      expect(fabricReceipt(instance, { ...meta, ...changed } as Meta, check)).toBeNull();
    }
    expect(fabricReceipt({ ...instance, state: "running" }, meta, check)).toBeNull();
    expect(fabricReceipt({ ...instance, mcVersion: "1.21.6" }, meta, check)).toBeNull();
    expect(fabricReceipt(instance, meta, { ...check, instanceId: "b" })).toBeNull();
    expect(fabricReceipt(instance, meta, { ...check, receipt: { ...receipt, provider: "paper" } })).toBeNull();
    expect(fabricReceipt(instance, meta, null)).toBeNull();
  });

  it("只发送实例 ID 和核对后的指纹", async () => {
    const calls: [string, string | undefined, unknown][] = [];
    const api = new ApiClient({ fetchImpl: async (url, init) => {
      calls.push([String(url).split("/api/v1/")[1] ?? "", init?.method, JSON.parse(String(init?.body))]);
      return Response.json(calls.length === 1 ? { plan } : { operation: op });
    } });
    await api.planFabricServer("a/b");
    await api.prepareFabricServer("a/b", plan.fingerprint);
    expect(calls).toEqual([
      ["instances/a%2Fb/core/fabric-server/plan", "POST", {}],
      ["instances/a%2Fb/core/fabric-server/prepare", "POST", { confirm: true, fingerprint: plan.fingerprint }],
    ]);
  });

  it("用户先看来源和大小，再确认，轮询同一任务直至完成", async () => {
    const { api, open, click, onTask } = fixture();
    await open();
    expect(api.planFabricServer).not.toHaveBeenCalled();
    await click(/检查官方服务端/);
    expect(api.planFabricServer).toHaveBeenCalledWith("abc");
    expect(screen.getByText(/Mojang · 1.21.4 · 10.0 MiB/)).toBeInTheDocument();
    expect(screen.getByText(/SHA-1/)).toHaveTextContent(plan.sha1);
    expect(api.prepareFabricServer).not.toHaveBeenCalled();
    await click(/确认预下载/);
    expect(api.prepareFabricServer).toHaveBeenCalledWith("abc", plan.fingerprint);
    expect(screen.getByRole("status")).toHaveTextContent("50%");
    expect(screen.getByRole("link")).toHaveAttribute("href", "#/transfers");
    expect(await screen.findByText(/原版服务端已校验/, {}, { timeout: 3000 })).toBeInTheDocument();
    expect(api.getOperation).toHaveBeenCalledWith("op");
    expect(onTask).toHaveBeenLastCalledWith({ ...op, state: "succeeded" });
    expect(api.prepareFabricServer).toHaveBeenCalledTimes(1);
  });

  it.each([{ receiptId: "r2" }, { gameVersion: "1.21" }, { size: -1 }, { sha1: "wrong" },
    { fingerprint: null }, { ready: "false" }, { retainedTempBytes: plan.size + 1 }, { retainedTempBytes: -1 }, { retainedTempBytes: "1" }])("计划异常时不允许下载 %j", async mismatch => {
    const { open, click } = fixture({ planFabricServer: async () => ({ plan: { ...plan, ...mismatch } }) });
    await open();
    await click(/检查官方服务端/);
    expect(screen.getByText(/检查结果与当前核心或版本不符/)).toBeInTheDocument();
    expect(screen.queryByText(/确认预下载/)).toBeNull();
  });

  it("说明保留未完成的外部文件，确认时只提交绑定文件状态的指纹", async () => {
    const { api, open, click } = fixture({ planFabricServer: async () => ({ plan: { ...plan, retainedTempBytes: 1024 } }) });
    await open();
    await click(/检查官方服务端/);
    expect(screen.getByText(/1024 字节/)).toHaveTextContent("不从这个临时文件续传");
    expect(api.prepareFabricServer).not.toHaveBeenCalled();
    await click(/确认预下载/);
    expect(api.prepareFabricServer).toHaveBeenCalledExactlyOnceWith("abc", plan.fingerprint);
  });

  it("已核验过的包无需再下", async () => {
    const { open, click } = fixture({ planFabricServer: async () => ({ plan: { ...plan, ready: true } }) });
    await open();
    await click(/检查官方服务端/);
    expect(screen.getByText(/原版服务端已校验/)).toBeInTheDocument();
    expect(screen.queryByText(/确认预下载/)).toBeNull();
  });

  it("提交后断线需要先确认结果，不复用旧计划", async () => {
    const request = vi.fn(async () => { throw Object.assign(new Error(), { name: "TimeoutError" }); });
    const { open, click } = fixture({ prepareFabricServer: request });
    await open();
    await click(/检查官方服务端/);
    await click(/确认预下载/);
    expect(screen.getByText(/提交结果暂时未知/)).toBeInTheDocument();
    expect(screen.queryByText(/确认预下载/)).toBeNull();
    await click(/重新检查/);
    expect(request).toHaveBeenCalledTimes(1);
  });

  it("轮询返回另一个任务时不显示成功", async () => {
    const { open, click, onTask } = fixture({ getOperation: async () => ({ operation: { ...op, id: "wrong", state: "succeeded" } }) });
    await open();
    await click(/检查官方服务端/);
    await click(/确认预下载/);
    expect(await screen.findByText(/未能核对预下载任务/, {}, { timeout: 3000 })).toBeInTheDocument();
    expect(screen.queryByText(/原版服务端已校验/)).toBeNull();
    expect(onTask).toHaveBeenCalledTimes(1);
  });
});
