import { describe, expect, it, vi } from "vitest";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { InstanceActions } from "./InstanceActions";
import type { ApiClient } from "../../api/client";
import type { InstanceDetail, Meta, StartupEligibility, MaintenanceCountdown, MaintenanceRequest, MaintenanceSnapshot } from "../../api/types";

const instance = { id: "inst-1", name: "本地测试", state: "stopped", javaBinding: null, mcVersion: "1.21.4" } as unknown as InstanceDetail;
const baseMeta = { capabilities: { actions: { start: true, stop: true }, startupEligibility: true } } as unknown as Meta;

function eligibility(receiptId = "receipt-1", fingerprint = "sha256:f1", extraChecks: StartupEligibility["checks"] = []): StartupEligibility {
  return {
    schemaVersion: 1, instanceId: "inst-1", checkedAtMs: 1, eligibility: "ready", notGuarantee: true,
    checks: [
      { code: "INSTANCE_STOPPED", ok: true, reasonCode: null },
      { code: "JAVA_BINDING_READY", ok: true, reasonCode: null },
      { code: "EULA_CONSENT_PRESENT", ok: true, reasonCode: null },
      { code: "CORE_RECEIPT_PRESENT", ok: true, reasonCode: null },
      { code: "MIGRATION_NOT_ACTIVE", ok: true, reasonCode: null },
      { code: "PORT_CONFIGURED", ok: true, reasonCode: null },
      ...extraChecks,
    ],
    receipt: { id: receiptId, provider: "paper", gameVersion: "1.21.4", artifactSha256: "a".repeat(64), artifactSize: 10, fingerprint },
    artifactBytesVerified: false, limits: { bytesChecked: 0, fullReverify: "start-or-explicit-preflight-only" },
  };
}

function makeApi(getEligibility: () => Promise<StartupEligibility>) {
  return {
    getStartupEligibility: vi.fn(getEligibility),
    performAction: vi.fn(async () => ({ accepted: true })),
  } as unknown as ApiClient & { getStartupEligibility: ReturnType<typeof vi.fn>; performAction: ReturnType<typeof vi.fn> };
}

function renderActions(api: ApiClient, meta: Meta = baseMeta) {
  return render(<InstanceActions api={api} instance={instance} meta={meta} onChanged={() => {}} onNotify={() => {}} onOpenBinding={() => {}} />);
}

describe("task43 本地启动面板（mock，非真实后端）", () => {
  it("无 startupEligibility 时 fail-closed，不出现 legacy EULA 布尔", async () => {
    const api = makeApi(async () => eligibility());
    renderActions(api, { capabilities: { actions: { start: true, stop: true } } } as unknown as Meta);
    expect(screen.getByRole("button", { name: /^启动$/ })).toBeDisabled();
    expect(screen.getByText(/当前版本无法检查启动条件/)).toBeInTheDocument();
    expect(screen.queryByText(/Minecraft EULA/)).not.toBeInTheDocument();
    expect(api.getStartupEligibility).not.toHaveBeenCalled();
  });

  it("ready + 显式 receipt 同意后重新校验并只发 coreReceiptId/trustJar", async () => {
    const user = userEvent.setup();
    const api = makeApi(async () => eligibility());
    renderActions(api);
    await user.click(screen.getByRole("button", { name: /^启动$/ }));
    expect((await screen.findAllByText(/不保证启动成功/)).length).toBeGreaterThan(0);
    expect(screen.getAllByText(/字节未验证/).length).toBeGreaterThan(0);
    const confirm = screen.getByRole("button", { name: "确认启动" });
    expect(confirm).toBeDisabled();
    await user.click(screen.getByRole("checkbox"));
    expect(confirm).toBeEnabled();
    await user.click(confirm);
    await waitFor(() => expect(api.performAction).toHaveBeenCalledTimes(1));
    expect(api.performAction.mock.calls[0]?.[1]).toEqual({ action: "start", trustJar: true, coreReceiptId: "receipt-1" });
    expect(api.performAction.mock.calls[0]?.[1]).not.toHaveProperty("eulaAccepted");
  });

  it("refreshes the current instance after desktop EULA confirmation and still requires review before starting", async () => {
    let accepted = false;
    const api = makeApi(async () => {
      const next = eligibility();
      if (!accepted) {
        next.eligibility = "blocked";
        const eula = next.checks.find((check) => check.code === "EULA_CONSENT_PRESENT");
        if (eula) Object.assign(eula, { ok: false, reasonCode: "EULA_REQUIRED" });
      }
      return next;
    });
    const postMessage = vi.fn(async () => { accepted = true; return { state: "accepted" }; });
    vi.stubGlobal("webkit", { messageHandlers: { confirmInstanceEula: { postMessage } } });
    try {
      const user = userEvent.setup();
      renderActions(api);
      await user.click(screen.getByRole("button", { name: /^启动$/ }));
      await user.click(await screen.findByRole("button", { name: "确认 Minecraft EULA" }));
      await screen.findByText(/启动检查已通过/);
      expect(postMessage).toHaveBeenCalledExactlyOnceWith("inst-1");
      expect(screen.getByRole("button", { name: "确认启动" })).toBeDisabled();
      expect(api.performAction).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("阻止启动时解释原因和下一步，并提供诊断码", async () => {
    const api = makeApi(async () => eligibility("receipt-1", "sha256:f1", [
      { code: "GENERATION_NOT_PENDING", ok: false, reasonCode: "PENDING_NO_DB_MIGRATION" },
    ]));
    renderActions(api);
    const startButton = await screen.findByRole("button", { name: /^启动$/ });
    expect(startButton).toBeDisabled();
    expect(screen.getByText("暂时无法启动。")).toBeVisible();
    expect(screen.getByText(/找不到对应的任务记录/)).toBeVisible();
    expect(screen.getByText(/请保留迁移记录和备份/)).toBeVisible();
    await userEvent.click(screen.getByText("诊断信息"));
    expect(screen.getByText("PENDING_NO_DB_MIGRATION")).toBeVisible();
    expect(screen.queryByText(/\/tmp\/|\/private\/|\/Users\//)).not.toBeInTheDocument();
  });

  it("生成事务解除后可在阻止提示里刷新，不会自动提交启动", async () => {
    const user = userEvent.setup();
    const api = makeApi(async () => eligibility());
    api.getStartupEligibility.mockResolvedValueOnce(eligibility('receipt-1','sha256:f1',[{code:'GENERATION_NOT_PENDING',ok:false,reasonCode:'FINALIZED_UNPROVEN'}]));
    renderActions(api);
    const refresh = await screen.findByRole('button',{name:'重新检查启动条件'});
    expect(screen.getByRole('button',{name:/^启动$/})).toBeDisabled();
    await user.click(refresh);
    await waitFor(()=>expect(screen.getByRole('button',{name:/^启动$/})).toBeEnabled());
    expect(api.performAction).not.toHaveBeenCalled();
  });

  it("迁移未完成时可停止实例，重启入口只允许查看原因", async () => {
    const user = userEvent.setup();
    const meta = { capabilities: { actions: { start: true, stop: true, restart: true }, startupEligibility: true } } as unknown as Meta;
    const running = { ...instance, state: "running" } as unknown as InstanceDetail;
    const api = makeApi(async () => eligibility("receipt-1", "sha256:f1", [
      { code: "GENERATION_NOT_PENDING", ok: false, reasonCode: "PENDING_GENERATION" },
    ]));
    render(<InstanceActions api={api} instance={running} meta={meta} onChanged={() => {}} onNotify={() => {}} onOpenBinding={() => {}} />);
    expect(await screen.findByText("暂时无法重启。")).toBeVisible();
    expect(screen.getByText(/迁移仍在进行或尚未完成。仍可正常停服/)).toBeVisible();
    expect(screen.getByRole("button", { name: "停止" })).toBeEnabled();
    await user.click(screen.getByRole("button", { name: "重启" }));
    expect(screen.getByRole("button", { name: "保存并重启" })).toBeDisabled();
    expect(api.performAction).not.toHaveBeenCalled();
  });

  it("legacy backend 缺少 GENERATION_NOT_PENDING 视为可选，不阻止 ready 启动", async () => {
    const user = userEvent.setup();
    const api = makeApi(async () => eligibility());
    renderActions(api);
    const start = screen.getByRole("button", { name: /^启动$/ });
    expect(start).toBeEnabled();
    await user.click(start);
    expect(await screen.findByRole("button", { name: "确认启动" })).toBeDisabled();
    expect(screen.queryByText(/生成事务/)).not.toBeInTheDocument();
  });

  it("提交前 receipt 变化则拒绝提交并清除确认", async () => {
    const user = userEvent.setup();
    let calls = 0;
    const api = makeApi(async () => {
      calls += 1;
      return calls >= 3 ? eligibility("receipt-2", "sha256:f2") : eligibility("receipt-1", "sha256:f1");
    });
    renderActions(api);
    await user.click(screen.getByRole("button", { name: /^启动$/ }));
    await user.click(await screen.findByRole("checkbox"));
    const confirm = screen.getByRole("button", { name: "确认启动" });
    await user.click(confirm);
    await screen.findByText(/核心凭证已变化/);
    expect(api.performAction).not.toHaveBeenCalled();
    expect(screen.getByRole("checkbox")).not.toBeChecked();
  });
});

it("同一个主按钮在运行时为停止，只在运行中提供重启，并确认当前核心", async () => {
  const user = userEvent.setup();
  const meta = { capabilities: { actions: { start: true, stop: true, restart: true }, startupEligibility: true } } as unknown as Meta;
  const api = makeApi(async () => {
    const current = eligibility();
    current.eligibility = "blocked";
    current.checks[0] = { code: "INSTANCE_STOPPED", ok: false, reasonCode: "INSTANCE_RUNNING" };
    return current;
  });
  const component = (state: InstanceDetail["state"]) => <InstanceActions api={api} instance={{ ...instance, state }} meta={meta}
    onChanged={() => {}} onNotify={() => {}} onOpenBinding={() => {}} onOpenDelete={() => {}} />;
  const { rerender } = render(component("stopped"));
  expect(screen.queryByRole("button", { name: "重启" })).toBeNull();
  expect(screen.getByRole("button", { name: "启动" })).toBeEnabled();
  rerender(component("running"));
  expect(screen.queryByRole("button", { name: "启动" })).toBeNull();
  expect(screen.getByRole("button", { name: "停止" })).toBeEnabled();
  expect(screen.getByRole("button", { name: "删除实例…" })).toBeDisabled();
  await user.click(screen.getByRole("button", { name: "重启" }));
  expect(await screen.findByRole("dialog", { name: "重启实例" })).toBeVisible();
  const restart = screen.getByRole("button", { name: "保存并重启" });
  expect(restart).toBeDisabled();
  await user.click(await screen.findByRole("checkbox"));
  await user.click(restart);
  await waitFor(() => expect(api.performAction).toHaveBeenCalledExactlyOnceWith("inst-1", { action: "restart", trustJar: true, coreReceiptId: "receipt-1" }));
});

describe("正常停服", () => {
  it.each([
    [{ state: "stopping", stopped: false }, "正在停服，等待进程退出。可在概览查看进度。"],
    [{ stopped: true, graceful: true, save: "confirmed" }, "实例已停止，世界保存已确认。"],
    [{ stopped: true, graceful: true, save: "unconfirmed" }, "实例已停止，未确认世界保存，请查看日志。"],
    [{ stopped: true, forced: true }, "实例已停止，未确认世界保存，请查看日志。"],
  ] as const)("按实际结果提示 %o", async (result, expected) => {
    const api = makeApi(async () => eligibility());
    api.performAction.mockResolvedValue({ result });
    const meta = { capabilities: { actions: { stop: true, stopTracking: true } } } as unknown as Meta;
    const notify = vi.fn(), changed = vi.fn();
    const user = userEvent.setup();
    render(<InstanceActions api={api} instance={{ ...instance, state: "running" }} meta={meta}
      onChanged={changed} onNotify={notify} onOpenBinding={() => {}} />);
    await user.click(screen.getByRole("button", { name: "停止" }));
    await user.click(screen.getByRole("button", { name: "停止实例" }));
    expect(api.performAction).toHaveBeenCalledExactlyOnceWith(instance.id, { action: "stop", timeoutMs: 3000 });
    expect(notify).toHaveBeenCalledExactlyOnceWith(expected);
    expect(changed).toHaveBeenCalledOnce();
  });

  it("旧后端不缩短等待时间，断线后刷新真实状态，不重发", async () => {
    const api = makeApi(async () => eligibility());
    api.performAction.mockRejectedValue(new TypeError("network unavailable"));
    const notify = vi.fn(), changed = vi.fn();
    const user = userEvent.setup();
    render(<InstanceActions api={api} instance={{ ...instance, state: "running" }} meta={baseMeta}
      onChanged={changed} onNotify={notify} onOpenBinding={() => {}} />);
    await user.click(screen.getByRole("button", { name: "停止" }));
    await user.click(screen.getByRole("button", { name: "停止实例" }));
    expect(api.performAction).toHaveBeenCalledExactlyOnceWith(instance.id, { action: "stop" });
    expect(notify).not.toHaveBeenCalled();
    expect(changed).toHaveBeenCalledOnce();
    expect(screen.getByText(/停服结果未确认/)).toBeInTheDocument();
  });
});

it("the overview shortcut rechecks before review, and a changed EULA blocks confirmation", async () => {
  const api = makeApi(async () => {
    const current = eligibility();
    current.eligibility = "blocked";
    current.checks.find(c => c.code === "EULA_CONSENT_PRESENT")!.ok = false;
    return current;
  });
  api.getStartupEligibility.mockResolvedValueOnce(eligibility());
  const reviewStart = { current: null as (() => void) | null };
  render(<>
    <InstanceActions api={api} instance={instance} meta={baseMeta} reviewStart={reviewStart}
      onChanged={vi.fn()} onNotify={vi.fn()} onOpenBinding={vi.fn()} />
    <button onClick={() => reviewStart.current?.()}>核对并启动…</button>
  </>);
  await waitFor(() => expect(api.getStartupEligibility).toHaveBeenCalledOnce());
  await userEvent.click(screen.getByRole("button", { name: "核对并启动…" }));
  expect(await screen.findByRole("link", { name: "Minecraft 官方协议" })).toBeVisible();
  expect(api.getStartupEligibility).toHaveBeenCalledTimes(2);
  expect(screen.getByText("确认启动")).toBeDisabled();
  expect(screen.queryByRole("checkbox")).toBeNull();
  expect(api.performAction).not.toHaveBeenCalled();
});

describe("维护倒计时", () => {
  const planned: MaintenanceCountdown = {
    id: "timer-one", state: "waiting", action: "stop", notice: "sent",
    scheduledAtMs: 500_000, dueAtMs: 800_000,
  };
  const setup = (initial: MaintenanceCountdown | null = null, operate = true) => {
    const api = makeApi(async () => eligibility());
    let current = initial;
    const read = async (): Promise<MaintenanceSnapshot> => ({ nowMs: 500_000, countdown: current });
    const get = vi.fn(read);
    const plan = vi.fn(async (_id: string, request: MaintenanceRequest) => {
      current = { ...planned, action: request.action, dueAtMs: planned.scheduledAtMs + request.delaySeconds * 1000 };
      return read();
    });
    const cancel = vi.fn(async () => {
      current = { ...planned, state: "cancelled" };
      return read();
    });
    Object.assign(api, { planMaintenance: plan, cancelMaintenance: cancel, getMaintenance: get });
    const changed = vi.fn();
    const build = (canOperateInstances: boolean, capability: boolean, startedAtMs: number | null = 125_000) => {
      const meta = { ...baseMeta, canOperateInstances,
        capabilities: { ...baseMeta.capabilities, actions: { start: true, stop: true, restart: true }, maintenanceCountdown: capability }
      } as unknown as Meta;
      return <InstanceActions api={api} instance={{ ...instance, state: "running",
        isolation: { rootDir: "", pid: 201, startedAtMs, trustBoundary: "same-user-process" } }} meta={meta}
        onChanged={changed} onNotify={() => {}} onOpenBinding={() => {}} />;
    };
    const ui = render(build(operate, true));
    return { get, plan, cancel, api, changed, user: userEvent.setup(),
      changeRun: (at: number | null) => ui.rerender(build(operate, true, at)),
      permission: (flag: boolean, capability = true) => ui.rerender(build(flag, capability)) };
  };

  const button = (name: string) => screen.getByRole("button", { name });
  const choose = () => screen.getByRole("combobox", { name: "执行时间" });

  it("uses server-relative time and only cancels the confirmed plan", async () => {
    const { user, plan, cancel, api, changed } = setup();
    await user.click(button("停止"));
    expect(choose()).toHaveValue("0");
    await user.selectOptions(choose(), "300");
    await user.click(button("安排 5 分钟后停服"));
    expect(await screen.findByText("停服倒计时")).toBeVisible();
    expect(screen.getByRole("timer")).toHaveTextContent(/^(5:00|4:59)$/);
    expect(plan).toHaveBeenCalledExactlyOnceWith("inst-1", { action: "stop", delaySeconds: 300, expectedStartedAtMs: 125_000, confirm: true });
    expect(api.performAction).not.toHaveBeenCalled();
    await user.click(button("取消倒计时"));
    await user.click(button("保留计划"));
    expect(cancel).not.toHaveBeenCalled();
    await user.click(button("取消倒计时"));
    await user.click(button("确认取消倒计时"));
    expect(await screen.findByText("停服倒计时已取消")).toBeVisible();
    expect(cancel).toHaveBeenCalledExactlyOnceWith("inst-1", "timer-one");
    expect(changed).toHaveBeenCalled();
    await user.click(button("收起结果"));
    expect(screen.queryByText("停服倒计时已取消")).toBeNull();
    await user.click(button("停止"));
    expect(choose()).toHaveValue("0");
  });

  it("checks trusted identity again when scheduling restart", async () => {
    const { user, plan, api } = setup();
    await user.click(button("重启"));
    await user.selectOptions(choose(), "600");
    expect(button("安排 10 分钟后重启")).toBeDisabled();
    await user.click(await screen.findByRole("checkbox"));
    await user.click(button("安排 10 分钟后重启"));
    expect(await screen.findByText("重启倒计时")).toBeVisible();
    expect(plan).toHaveBeenCalledExactlyOnceWith("inst-1", { action: "restart", delaySeconds: 600, expectedStartedAtMs: 125_000, confirm: true,
      coreReceiptId: "receipt-1", trustJar: true });
    expect(api.performAction).not.toHaveBeenCalled();
  });

  it.each(["停止", "重启"])("invalidates an open %s confirmation on process replacement even if the PID was reused", async action => {
    const { user, changeRun, plan, api } = setup();
    await user.click(button(action));
    await user.selectOptions(choose(), "60");
    if (action === "重启") await user.click(await screen.findByRole("checkbox"));
    const submit = button(action === "重启" ? "安排 1 分钟后重启" : "安排 1 分钟后停服");
    await waitFor(() => expect(submit).toBeEnabled());
    changeRun(125_900);
    expect(screen.getByText(/原进程已变化/)).toBeVisible();
    expect(submit).toBeDisabled();
    await user.click(submit);
    expect(plan).not.toHaveBeenCalled();
    expect(api.performAction).not.toHaveBeenCalled();
  });

  it("does not reuse trust after a file receipt changes", async () => {
    const { user, api, plan } = setup();
    await user.click(button("重启"));
    await user.selectOptions(choose(), "1800");
    await user.click(await screen.findByRole("checkbox"));
    api.getStartupEligibility.mockResolvedValueOnce(eligibility("receipt-1", "different"));
    await user.click(button("安排 30 分钟后重启"));
    await waitFor(() => expect(button("安排 30 分钟后重启")).toBeDisabled());
    expect(plan).not.toHaveBeenCalled();
    expect(api.performAction).not.toHaveBeenCalled();
  });

  it("does not downgrade a delayed stop to an immediate action when capabilities disappear", async () => {
    const { user, permission, plan, api } = setup();
    await user.click(button("停止"));
    await user.selectOptions(choose(), "60");
    permission(true, false);
    expect(button("安排 1 分钟后停服")).toBeDisabled();
    expect(screen.queryByRole("button", { name: "停止实例" })).toBeNull();
    expect(plan).not.toHaveBeenCalled();
    expect(api.performAction).not.toHaveBeenCalled();
  });

  it("renders an active plan in read-only mode and drops confirmations as soon as permission is revoked", async () => {
    const { user, permission, cancel } = setup({ ...planned, notice: "unavailable" }, false);
    expect(await screen.findByText(/未确认游戏内提醒/)).toBeVisible();
    expect(screen.queryByRole("button", { name: "取消倒计时" })).toBeNull();
    permission(true);
    await user.click(button("取消倒计时"));
    expect(button("确认取消倒计时")).toBeEnabled();
    permission(false);
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(cancel).not.toHaveBeenCalled();
  });

  it.each([["memory", /内存预算不足/], ["launch-changed", /请重新检查 Java/],
    ["unexpected_reason", /请核对实例状态/]] as const)("explains %s without exposing unrecognized reason text", async (reason, message) => {
    setup({ ...planned, state: "failed", reason });
    expect(await screen.findByText(message)).toBeVisible();
    expect(screen.queryByText("unexpected_reason")).toBeNull();
    expect(screen.queryByRole("button", { name: "取消倒计时" })).toBeNull();
  });

  it("prevents a second schedule and will not offer to cancel an executing operation", async () => {
    const { user } = setup({ ...planned, state: "executing" });
    expect(await screen.findByText("正在按计划停服")).toBeVisible();
    expect(screen.queryByRole("button", { name: "取消倒计时" })).toBeNull();
    await user.click(button("停止"));
    expect(screen.getByRole("option", { name: "5 分钟后" })).toBeDisabled();
  });
});
