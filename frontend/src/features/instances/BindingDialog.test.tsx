import userEvent from "@testing-library/user-event";
import { expect, it, vi } from "vitest";
import { render, screen } from "@testing-library/react";
import type { ApiClient } from "../../api/client";
import { BindingDialog } from "./BindingDialog";

it("explains a blocked Java binding and never offers an incompatible runtime for selection", async () => {
  const getJavaBinding = vi.fn(async () => ({
    instanceId: "one",
    javaBinding: { runtimeId: "old", needsRebind: true, rebindReason: "请为此服务器重新下载 arm64 Java。" },
    compatibleRuntimes: [{ id: "old", needsRebind: true }],
  }));
  render(<BindingDialog open instanceId="one" api={{ getJavaBinding } as unknown as ApiClient}
    onClose={vi.fn()} onSaved={vi.fn()} />);
  expect(await screen.findByText("请为此服务器重新下载 arm64 Java。")).toBeVisible();
  expect(screen.queryByRole("radio")).toBeNull();
  expect(screen.getByRole("button", { name: "保存绑定" })).toBeDisabled();
  expect(screen.getByRole("link", { name: "Java 运行时" })).toHaveAttribute("href", "#/library/runtimes");
});

it("offers Done after the official Java task finishes, without a second binding request", async () => {
  const api = {
    getJavaBinding: vi.fn(async () => ({ instanceId: "one", compatibleRuntimes: [] })),
    getJavaProvisionPlan: vi.fn(async () => ({ instanceId: "one", activeOperationId: "job" })),
    getOperation: vi.fn(async () => ({ operation: { id: "job", instanceId: "one", kind: "runtime.provision", state: "succeeded" } })),
    putJavaBinding: vi.fn(),
  };
  const onClose = vi.fn(), onSaved = vi.fn();
  render(<BindingDialog open instanceId="one" api={api as unknown as ApiClient} onClose={onClose} onSaved={onSaved} />);
  await userEvent.click(await screen.findByRole("button", { name: "查找适用的官方 Java" }));
  expect(onSaved).toHaveBeenCalledOnce();
  await userEvent.click(await screen.findByRole("button", { name: "完成" }));
  expect(onClose).toHaveBeenCalledOnce();
  expect(api.putJavaBinding).not.toHaveBeenCalled();
});
