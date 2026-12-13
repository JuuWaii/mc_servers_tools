import { describe, expect, it, vi } from "vitest";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ApiClient } from "../../api/client";
import type { InstanceDetail, Meta, StartupEligibility } from "../../api/types";
import { ConnectionLine, LaunchChecklist, RecentPreparation } from "./InstanceOverview";
import { repairFor, type StartupCheck } from "./useStartupCheck";

const instance = { id: "src", state: "stopped", port: 56789, isolation: { pid: 321 } } as InstanceDetail;
const meta = { canOperateInstances: true, localSession: true, capabilities: { startupEligibility: true, actions: { start: true }, portStatus: true } } as Meta;
const check: StartupCheck = {
  error: null, loading: false, refresh: vi.fn(),
  data: { instanceId: "src", eligibility: "blocked", checks: [
    { code: "JAVA_BINDING_READY", ok: false }, { code: "CORE_RECEIPT_PRESENT", ok: true },
    { code: "PORT_CONFIGURED", ok: false }, { code: "EULA_CONSENT_PRESENT", ok: false },
  ] } as StartupEligibility,
};

describe("instance overview", () => {
  it("shows only unresolved checks and routes keyboard activation to the current instance", async () => {
    const java = vi.fn();
    const properties = vi.fn();
    render(<LaunchChecklist instance={instance} meta={meta} check={check} repairs={{ java, core: vi.fn(), properties }} />);
    expect(screen.queryByText("准备核心")).toBeNull();
    expect(screen.getByText(/桌面应用确认/)).toBeVisible();
    screen.getByText("配置 Java").focus();
    await userEvent.keyboard("{Enter}");
    expect(java).toHaveBeenCalledOnce();
    await userEvent.click(screen.getByText("查看服务器属性"));
    expect(properties).toHaveBeenCalledOnce();
  });

  it("distinguishes architecture and system launcher issues without probing Java", () => {
    const view = (reasonCode: string) => <LaunchChecklist instance={instance} meta={meta} repairs={{ java: vi.fn() }}
      check={{ ...check, data: { ...check.data!, checks: [{ code: "JAVA_BINDING_READY", ok: false, reasonCode }] } }} />;
    const { rerender } = render(view("JAVA_NATIVE_ARCH_REQUIRED"));
    expect(screen.getByText(/架构不匹配/)).toBeVisible();
    expect(screen.queryByText(/系统 Java 入口/)).toBeNull();
    rerender(view("JAVA_SYSTEM_BINDING_REQUIRES_REBIND"));
    expect(screen.getByText(/系统 Java 入口/)).toBeVisible();
    expect(screen.getByRole("button", { name: "配置 Java" })).toBeEnabled();
  });

  it("prioritizes an uncertain world over first-launch guidance", async () => {
    const tasks = vi.fn();
    const blocked = { ...check, data: { ...check.data!, checks: [...check.data!.checks,
      { code: "STORAGE_RESTORE_CLEAR", ok: false, reasonCode: "STORAGE_RESTORE_RECOVERY_REQUIRED" }] } };
    render(<LaunchChecklist instance={instance} meta={meta} check={blocked} repairs={{ java: vi.fn(), tasks }} />);
    expect(screen.getByText(/保留原世界/)).toBeVisible();
    expect(screen.queryByText("配置 Java")).toBeNull();
    expect(screen.queryByText("开服准备")).toBeNull();
    await userEvent.click(screen.getByText("查看恢复任务"));
    expect(tasks).toHaveBeenCalledOnce();
  });

  it("no invented readiness, no action without rights or old backend support", () => {
    const view = render(<LaunchChecklist instance={instance} meta={{ ...meta, canOperateInstances: false }} check={check} repairs={{}} />);
    expect(screen.getByText(/只读/)).toBeVisible();
    expect(screen.queryByText("配置 Java")).toBeNull();
    view.rerender(<LaunchChecklist instance={instance} meta={meta} check={{ ...check, data: { ...check.data!, eligibility: "ready", checks: [], receipt: null } }} repairs={{}} />);
    expect(screen.queryByText("启动条件已核对")).toBeNull();
    view.rerender(<LaunchChecklist instance={instance} meta={{ ...meta, capabilities: { ...meta.capabilities, startupEligibility: false } }} check={check} repairs={{}} />);
    expect(screen.queryByText("开服准备")).toBeNull();
  });

  it("only publishes an address for an owned listener on the local session and matching game port", async () => {
    const getPortStatus = vi.fn().mockResolvedValueOnce({ listener: "owned", configuredPort: 56789, listenPort: 56780 })
      .mockResolvedValue({ listener: "owned", configuredPort: 56789, listenPort: 56789 });
    const api = { getPortStatus } as unknown as ApiClient;
    const running = { ...instance, state: "running" } as InstanceDetail;
    const copy = vi.fn();
    const line = (local: boolean) => <ConnectionLine api={api} instance={running} meta={{ ...meta, localSession: local }} copy={copy} />;
    const view = render(line(false));
    expect(getPortStatus).not.toHaveBeenCalled();
    expect(screen.queryByText("复制地址")).toBeNull();
    view.rerender(line(true));
    await screen.findByText(/暂未确认/);
    expect(screen.queryByText("复制地址")).toBeNull();
    await userEvent.click(screen.getByText("检查端口"));
    await userEvent.click(await screen.findByText("复制地址"));
    expect(copy).toHaveBeenCalledWith("127.0.0.1:56789");
    view.rerender(line(false));
    expect(screen.queryByText("复制地址")).toBeNull();
  });

  it("selects the current instance task and exposes the right direct repair", async () => {
    const open = vi.fn();
    const api = { listInstanceTasks: async () => ({ items: [
      { id: "bad", instanceId: "other", kind: "runtime.provision", state: "succeeded" },
      { id: "good", instanceId: "src", kind: "sources.core", state: "failed", updatedAtMs: Date.now() },
    ] }) } as unknown as ApiClient;
    render(<RecentPreparation api={api} id="src" revision="" open={open} settled={vi.fn()} />);
    await userEvent.click(await screen.findByText(/任务详情/));
    await waitFor(() => expect(open).toHaveBeenCalledWith("good"));
    expect(repairFor("INSTANCE_MEMORY_INSUFFICIENT")).toBe("memory");
    expect(repairFor("CORE_RECEIPT_PAIR_INCONSISTENT")).toBe("core");
    expect(repairFor("JAVA_SYSTEM_BINDING_REQUIRES_REBIND")).toBe("java");
    expect(repairFor("EFFECTIVE_SERVER_PORT")).toBe("properties");
  });
});

it("groups loader and Java failures and leads with the unsafe component state", () => {
  const data = { ...check.data!, checks: [
    { code: "EULA_CONSENT_PRESENT", ok: false }, { code: "JAVA_LOADER_COMPATIBLE", ok: false },
    { code: "JAVA_BINDING_READY", ok: false }, { code: "COMPONENT_JOURNAL_CLEAR", ok: false },
  ] };
  render(<LaunchChecklist instance={instance} meta={meta} repairs={{ java: vi.fn(), components: vi.fn() }}
    check={{ ...check, data }} />);
  expect(screen.getByText("3 项待处理")).toBeVisible();
  expect(screen.getAllByRole("button", { name: "配置 Java" })).toHaveLength(1);
  expect(screen.getByRole("listitem", { current: "step" })).toHaveTextContent("查看组件");
  expect(screen.queryByText(/Java 已绑定/)).toBeNull();
});

it("never exposes a desktop consent prompt on a remote or read-only session", () => {
  const postMessage = vi.fn();
  vi.stubGlobal("webkit", { messageHandlers: { confirmInstanceEula: { postMessage } } });
  try {
    const view = (rights: Partial<Meta>) => <LaunchChecklist instance={instance} meta={{ ...meta, ...rights }}
      repairs={{ java: vi.fn() }} check={check} />;
    const { rerender } = render(view({ localSession: false }));
    expect(screen.queryByText("确认 Minecraft EULA")).toBeNull();
    rerender(view({ canOperateInstances: false }));
    expect(screen.queryByText("确认 Minecraft EULA")).toBeNull();
    expect(screen.queryByText("配置 Java")).toBeNull();
    rerender(view({ localSession: true }));
    expect(screen.getByText("确认 Minecraft EULA")).toBeVisible();
    expect(postMessage).not.toHaveBeenCalled();
  } finally { vi.unstubAllGlobals(); }
});

it("only opens a review for the current ready receipt and never for a stale or blocked check", async () => {
  const review = vi.fn();
  const ready = { ...check.data!, eligibility: "ready" as const, checks: [],
    receipt: { id: "r", fingerprint: "f" } as NonNullable<StartupEligibility["receipt"]> };
  const view = (data: StartupEligibility, rights: Meta = meta) => <LaunchChecklist instance={instance} meta={rights}
    repairs={{}} check={{ ...check, data }} onReview={review} />;
  const { rerender } = render(view({ ...ready, instanceId: "other" }));
  expect(screen.queryByText("核对并启动…")).toBeNull();
  rerender(view({ ...ready, checks: [{ code: "EULA_CONSENT_PRESENT", ok: false }] }));
  expect(screen.queryByText("核对并启动…")).toBeNull();
  rerender(view(ready, { ...meta, canOperateInstances: false }));
  expect(screen.queryByText("核对并启动…")).toBeNull();
  rerender(view(ready));
  screen.getByRole("button", { name: "核对并启动…" }).focus();
  await userEvent.keyboard("{Enter}");
  expect(review).toHaveBeenCalledOnce();
});
