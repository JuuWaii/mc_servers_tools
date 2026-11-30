import { describe, expect, it, vi } from "vitest";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { InstanceActions } from "./InstanceActions";
import { ApiError } from "../../api/errors";
import type { ApiClient } from "../../api/client";
import type { InstanceDetail, Meta, StartupEligibility } from "../../api/types";

const meta = { capabilities: { actions: { start: true, stop: true }, startupEligibility: true } } as unknown as Meta;

function baseInstance(overrides: Partial<InstanceDetail> = {}): InstanceDetail {
  return {
    id: "inst-1", name: "本地测试", state: "stopped", mcVersion: "1.21.4",
    javaBinding: null, javaBindingRunning: null, ...overrides,
  } as unknown as InstanceDetail;
}

function eligibility(checks: StartupEligibility["checks"]): StartupEligibility {
  return {
    schemaVersion: 1, instanceId: "inst-1", checkedAtMs: 1,
    eligibility: checks.every((c) => c.ok) ? "ready" : "blocked",
    notGuarantee: true,
    checks,
    receipt: checks.find((c) => c.code === "CORE_RECEIPT_PRESENT")?.ok
      ? { id: "receipt-1", provider: "paper", gameVersion: "1.21.4", artifactSha256: "a".repeat(64), artifactSize: 10, fingerprint: "sha256:f1" }
      : null,
    artifactBytesVerified: false,
    limits: { bytesChecked: 0, fullReverify: "start-or-explicit-preflight-only" },
  };
}
const allOk = (extra: StartupEligibility["checks"] = []): StartupEligibility["checks"] => [
  { code: "INSTANCE_STOPPED", ok: true, reasonCode: null },
  { code: "JAVA_BINDING_READY", ok: true, reasonCode: null },
  { code: "EULA_CONSENT_PRESENT", ok: true, reasonCode: null },
  { code: "COMPONENT_JOURNAL_CLEAR", ok: true, reasonCode: null },
  { code: "CORE_RECEIPT_PRESENT", ok: true, reasonCode: null },
  { code: "MIGRATION_NOT_ACTIVE", ok: true, reasonCode: null },
  { code: "PORT_CONFIGURED", ok: true, reasonCode: null },
  ...extra,
];
function apiFor(data: StartupEligibility): ApiClient {
  return { getStartupEligibility: vi.fn(async () => data), performAction: vi.fn(async () => ({ accepted: true })) } as unknown as ApiClient;
}

describe("Round19 local start UX 证据门禁", () => {
  it("已记录 EULA + stopped 的 ready 面板不显示缺失文件指引", async () => {
    const user = userEvent.setup();
    render(<InstanceActions api={apiFor(eligibility(allOk()))} instance={baseInstance()} meta={meta} onChanged={() => {}} onNotify={() => {}} onOpenBinding={() => {}} />);
    await user.click(screen.getByRole("button", { name: /启动（本机）/ }));
    expect((await screen.findAllByText(/本机 Minecraft EULA/)).length).toBeGreaterThan(0);
    expect(screen.queryByText(/查看本机确认命令/)).not.toBeInTheDocument();
    expect(screen.getAllByText(/后台会重新校验文件/).length).toBeGreaterThan(0);
  });

  it("组件日志未完成时说明原因并阻止提交，不显示内部编号", async () => {
    const user = userEvent.setup();
    const data = eligibility(allOk().map((c) => c.code === "COMPONENT_JOURNAL_CLEAR" ? { code: c.code, ok: false, reasonCode: "COMPONENT_JOURNAL_INCOMPLETE" } : c));
    render(<InstanceActions api={apiFor(data)} instance={baseInstance()} meta={meta} onChanged={() => {}} onNotify={() => {}} onOpenBinding={() => {}} />);
    await user.click(screen.getByRole("button", { name: /启动（本机）/ }));
    expect((await screen.findAllByText(/组件更新未完成/)).length).toBeGreaterThan(0);
    expect(screen.queryByText(/COMPONENT_JOURNAL_/)).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "按当前 receipt 启动" })).toBeDisabled();
  });

  it("启动门禁显示下次启动的 Java，不冒充正在运行的版本或显示路径", async () => {
    const user = userEvent.setup();
    const binding = { runtimeId: "r1", vendor: "Eclipse Adoptium", version: "21.0.1", absPath: "/tmp/java", arch: "arm64", major: 21 };
    render(<InstanceActions api={apiFor(eligibility(allOk()))} instance={baseInstance({ javaBinding: binding as never })} meta={meta} onChanged={() => {}} onNotify={() => {}} onOpenBinding={() => {}} />);
    await user.click(screen.getByRole("button", { name: /启动（本机）/ }));
    expect((await screen.findAllByText(/下次启动/)).length).toBeGreaterThan(0);
    expect(screen.getAllByText(/21\.0\.1/).length).toBeGreaterThan(0);
    expect(screen.getByText("实例未运行")).toBeInTheDocument();
    expect(screen.queryByText(/\/tmp\/java/)).not.toBeInTheDocument();
  });

  it.each(["COMPONENT_JOURNAL_UNAVAILABLE", "COMPONENT_JOURNAL_UNSAFE", "COMPONENT_JOURNAL_SOURCE_UNAVAILABLE", "COMPONENT_JOURNAL_FUTURE"])(
    "拒绝启动并以可读文字显示 %s", async (reasonCode) => {
      const user = userEvent.setup();
      const data = eligibility(allOk().map((c) => c.code === "COMPONENT_JOURNAL_CLEAR" ? { ...c, ok: false, reasonCode } : c));
      render(<InstanceActions api={apiFor(data)} instance={baseInstance()} meta={meta} onChanged={() => {}} onNotify={() => {}} onOpenBinding={() => {}} />);
      await user.click(screen.getByRole("button", { name: /启动（本机）/ }));
      expect(await screen.findByText(/已阻止启动/)).toBeInTheDocument();
      expect(screen.queryByText(/COMPONENT_JOURNAL_/)).not.toBeInTheDocument();
      expect(screen.getByRole("button", { name: "按当前 receipt 启动" })).toBeDisabled();
    },
  );

  it("后端在重校验后发现组件阻塞时，用户能刷新但不能沿用已勾选确认", async () => {
    const user = userEvent.setup();
    const api = apiFor(eligibility(allOk()));
    vi.mocked(api.performAction).mockRejectedValueOnce(new ApiError({
      status: 409, code: "CONFLICT", message: "technical diagnostic", details: { code: "COMPONENT_JOURNAL_INCOMPLETE" },
    }));
    render(<InstanceActions api={api} instance={baseInstance()} meta={meta} onChanged={() => {}} onNotify={() => {}} onOpenBinding={() => {}} />);
    await user.click(screen.getByRole("button", { name: /启动（本机）/ }));
    await user.click(await screen.findByRole("checkbox"));
    await user.click(screen.getByRole("button", { name: "按当前 receipt 启动" }));
    expect(await screen.findByText(/上次组件更新未完成/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "按当前 receipt 启动" })).toBeDisabled();
    expect(screen.queryByText(/technical diagnostic|COMPONENT_JOURNAL_/)).not.toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "刷新启动资格" }));
    expect(screen.getByRole("checkbox")).not.toBeChecked();
  });
});
