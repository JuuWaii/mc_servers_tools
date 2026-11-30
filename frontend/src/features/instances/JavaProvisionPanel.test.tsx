import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import type { ApiClient } from "../../api/client";
import type { JavaProvisionPlan } from "../../api/java-provision";
import { JavaProvisionPanel } from "./JavaProvisionPanel";

const instanceId = "fixture-instance";
const plan: JavaProvisionPlan = {
  instanceId, gameVersion: "26.3", core: "forge", loader: "forge", loaderVersion: "66.1.8",
  requiredMajor: 25, architecture: "arm64", revision: "a".repeat(64), canProvision: true,
  available: true, reason: null, activeOperationId: null,
};
const running = {
  id: "fixture-operation", kind: "runtime.provision", instanceId,
  state: "running", cancellable: true, progress: { phase: "download", bytes: 2, total: 4 },
};

function mockApi(overrides: Record<string, unknown> = {}) {
  return {
    getJavaProvisionPlan: vi.fn(async () => plan),
    provisionJava: vi.fn(async () => ({ operation: running })),
    getOperation: vi.fn(async () => ({ operation: { ...running, state: "succeeded" } })),
    cancelRuntimeInstall: vi.fn(async () => ({ operation: { ...running, state: "cancelled" } })),
    ...overrides,
  };
}

describe("official Java provisioning", () => {
  it("requests only requirements until explicit confirmation, then reports the same operation's result", async () => {
    const api = mockApi();
    const user = userEvent.setup();
    const onApplied = vi.fn();
    render(<JavaProvisionPanel api={api as unknown as ApiClient} instanceId={instanceId} onApplied={onApplied} disabled={false} />);
    await user.click(screen.getByRole("button", { name: "查找适用的官方 Java" }));
    expect(await screen.findByText(/Temurin Java 25 · arm64 · Minecraft 26.3 · forge 66.1.8/)).toBeVisible();
    expect(api.provisionJava).not.toHaveBeenCalled();
    await user.click(screen.getByRole("button", { name: "下载并绑定 Java" }));
    expect(api.provisionJava).toHaveBeenCalledWith(instanceId, plan.revision);
    expect(await screen.findByText(/正在下载并校验发行包 50%/)).toBeVisible();
    expect(await screen.findByText("Java 已绑定，将在下次启动时生效。", {}, { timeout: 2500 })).toBeVisible();
    expect(api.getOperation).toHaveBeenCalledWith(running.id);
    expect(onApplied).toHaveBeenCalledOnce();
  });

  it("lets a returning administrator cancel the current task without creating another", async () => {
    const getJavaProvisionPlan = vi.fn(async () => ({ ...plan, activeOperationId: running.id }));
    const api = mockApi({ getJavaProvisionPlan, getOperation: vi.fn(async () => ({ operation: running })) });
    const onApplied = vi.fn();
    const user = userEvent.setup();
    render(<JavaProvisionPanel api={api as unknown as ApiClient} instanceId={instanceId} onApplied={onApplied} disabled={false} />);
    await user.click(screen.getByRole("button", { name: "查找适用的官方 Java" }));
    await user.click(await screen.findByRole("button", { name: "取消 Java 配置" }));
    expect(api.cancelRuntimeInstall).toHaveBeenCalledWith(running.id);
    expect(await screen.findByText("已取消 Java 配置。")).toBeVisible();
    expect(api.provisionJava).not.toHaveBeenCalled();
    expect(onApplied).not.toHaveBeenCalled();
  });

  it("displays requirements to a reader without offering a download", async () => {
    const api = mockApi({ getJavaProvisionPlan: vi.fn(async () => ({ ...plan, canProvision: false })) });
    const user = userEvent.setup();
    render(<JavaProvisionPanel api={api as unknown as ApiClient} instanceId={instanceId} onApplied={vi.fn()} disabled={false} />);
    await user.click(screen.getByRole("button", { name: "查找适用的官方 Java" }));
    await waitFor(() => expect(screen.getByText("下载和绑定需要管理员权限。")).toBeVisible());
    expect(screen.queryByRole("button", { name: "下载并绑定 Java" })).toBeNull();
  });
});
