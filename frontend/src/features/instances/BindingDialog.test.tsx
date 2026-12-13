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
