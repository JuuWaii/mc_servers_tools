import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import type { ApiClient } from "../../api/client";
import type { RuntimeRecord } from "../../api/types";
import { LibraryPage } from "./LibraryPage";

const runtime: RuntimeRecord = {
  id: "managed-fixture", vendor: "Fixture", version: "21.0.1+7", arch: "arm64",
  kind: "managed", state: "active", absPath: "/fixture/bin/java", verifiedAtMs: 1, activeRefCount: 0, refCount: 0,
};

describe("Java runtime library", () => {
  it("requires a successful preview before requesting GC and exposes restore after GC", async () => {
    let item = runtime;
    const api = {
      listRuntimes: vi.fn(async () => ({ items: [item], canManage: true })),
      previewRuntimeDelete: vi.fn(async () => ({ runtimeId: item.id, allowed: true })),
      deleteRuntime: vi.fn(async () => { item = { ...item, recoverable: true, quarantinedAtMs: 1, state: "missing" }; }),
      restoreRuntime: vi.fn(async () => { item = runtime; }),
    };
    const user = userEvent.setup();
    render(<LibraryPage section="runtimes" api={api as unknown as ApiClient} meta={null} onNotify={vi.fn()} />);
    await user.click(await screen.findByRole("button", { name: "回收预检" }));
    expect(api.previewRuntimeDelete).toHaveBeenCalledWith(runtime.id);
    expect(api.deleteRuntime).not.toHaveBeenCalled();
    await user.click(await screen.findByRole("button", { name: "确认回收" }));
    expect(api.deleteRuntime).toHaveBeenCalledWith(runtime.id);

    const restore = await screen.findByRole("button", { name: "恢复 Java" });
    expect(screen.getByText("已回收")).toBeVisible();
    await user.click(restore);
    expect(api.restoreRuntime).toHaveBeenCalledWith(runtime.id);
    expect(await screen.findByText("可用")).toBeVisible();
  });

  it("keeps read-only sessions and protected previews from offering write actions", async () => {
    const api = {
      listRuntimes: vi.fn(async () => ({ items: [runtime], canManage: false })),
      previewRuntimeDelete: vi.fn(async () => ({ runtimeId: runtime.id, allowed: false, reason: "historical_binding" })),
    };
    const { unmount } = render(<LibraryPage section="runtimes" api={api as unknown as ApiClient} meta={null} onNotify={vi.fn()} />);
    expect(await screen.findByText("Fixture 21.0.1+7")).toBeVisible();
    expect(screen.queryByRole("button", { name: "回收预检" })).toBeNull();
    expect(screen.queryByText("登记本机 Java")).toBeNull();
    unmount();

    api.listRuntimes.mockResolvedValue({ items: [runtime], canManage: true });
    const user = userEvent.setup();
    render(<LibraryPage section="runtimes" api={api as unknown as ApiClient} meta={null} onNotify={vi.fn()} />);
    await user.click(await screen.findByRole("button", { name: "回收预检" }));
    expect(await screen.findByText("实例的历史绑定仍引用该运行时")).toBeVisible();
    expect(screen.queryByRole("button", { name: "确认回收" })).toBeNull();
  });

  it("requires probe consent and exposes cancellation of a managed install", async () => {
    const pending = { id: "fixture-install", kind: "runtime.install", state: "running", cancellable: true };
    const api = {
      listRuntimes: vi.fn(async () => ({ items: [runtime], canManage: true })),
      importRuntime: vi.fn(async () => ({ runtime, existing: false })),
      installRuntime: vi.fn(async () => ({ operation: pending })),
      getOperation: vi.fn(async () => ({ operation: pending })),
      cancelRuntimeInstall: vi.fn(async () => ({ operation: { ...pending, state: "cancelled" } })),
    };
    const user = userEvent.setup();
    render(<LibraryPage section="runtimes" api={api as unknown as ApiClient} meta={null} onNotify={vi.fn()} />);
    await user.click(await screen.findByText("登记本机 Java"));
    await user.type(screen.getByLabelText("Java 可执行文件的绝对路径"), "/usr/bin/java");
    expect(screen.getByRole("button", { name: "登记 Java" })).toBeDisabled();
    await user.click(screen.getByLabelText("允许执行一次 Java 版本和架构探测"));
    await user.click(screen.getByRole("button", { name: "登记 Java" }));
    expect(api.importRuntime).toHaveBeenCalledWith("/usr/bin/java");
    await screen.findByText("登记成功 · Fixture 21.0.1+7");

    await user.click(screen.getByText("从本地归档安装托管 Java"));
    await user.type(screen.getByLabelText("受控下载目录内的 .tar.gz 或 .tgz 绝对路径"), "/fixture/jdk.tgz");
    await user.type(screen.getByLabelText("发布者提供的 SHA-256"), "a".repeat(64));
    await user.click(screen.getByRole("button", { name: "安装 Java" }));
    await user.click(await screen.findByRole("button", { name: "取消安装" }));
    expect(api.cancelRuntimeInstall).toHaveBeenCalledWith(pending.id);
    expect(await screen.findByText("已取消安装")).toBeVisible();
  });
});

it("shows the manager's rebind reason and does not assume a system dispatcher on older managers", async () => {
  const items = [
    { ...runtime, needsRebind: true, rebindReason: "Intel 专用，请改用 arm64 Java。" },
    { ...runtime, id: "old", needsRebind: true },
  ];
  const api = { listRuntimes: vi.fn(async () => ({ items, canManage: false })) };
  render(<LibraryPage section="runtimes" api={api as unknown as ApiClient} meta={null} onNotify={vi.fn()} />);
  expect(await screen.findByText("Intel 专用，请改用 arm64 Java。")).toBeVisible();
  expect(screen.getByText(/该 Java 不再适合启动实例/)).toBeVisible();
  expect(screen.queryByRole("button", { name: "选择官方 Java" })).toBeNull();
});
