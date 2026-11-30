import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import type { ApiClient } from "../../api/client";
import type { ComponentRecord, InstanceDetail, Meta } from "../../api/types";
import { ComponentsPanel } from "./ComponentsPanel";

const stopped = { id: "a", name: "实例 A", state: "stopped", core: { type: "paper" } } as InstanceDetail;
const meta = { capabilities: { components: { list: true, install: true, lifecycle: true, upgrade: true, remove: true } } } as Meta;
const component: ComponentRecord = { id: "local:demo", file: "demo.jar", removalRevision: "a".repeat(64) };

function setup(initial = stopped) {
  const listComponents = vi.fn<ApiClient["listComponents"]>(async (id) => ({ components: id === "a" ? [component] : [], restartRequired: false }));
  const removeComponent = vi.fn<ApiClient["removeComponent"]>();
  const getImportedComponentInventory = vi.fn<ApiClient["getImportedComponentInventory"]>(async () => ({
    imported: { status: "absent", readOnly: true, managed: false, archiveSha256: null, entries: [] },
  }));
  const api = { listComponents, removeComponent, getImportedComponentInventory } as unknown as ApiClient;
  const onNotify = vi.fn();
  const panel = (instance: InstanceDetail) => <ComponentsPanel api={api} meta={meta} instance={instance} onNotify={onNotify} />;
  const view = render(panel(initial));
  return { changeInstance: (instance: InstanceDetail) => view.rerender(panel(instance)), listComponents, removeComponent, onNotify };
}

describe("managed component removal", () => {
  it("names the deployment and instance, waits for confirmation, then refreshes the list", async () => {
    const user = userEvent.setup();
    const { removeComponent, listComponents, onNotify } = setup();
    removeComponent.mockResolvedValue({ componentId: component.id, removedAt: "2026-01-01", backupPreserved: true, restartRequired: false });
    await user.click(await screen.findByRole("button", { name: "移除…" }));
    const dialog = screen.getByRole("dialog", { name: "移除组件" });
    expect(within(dialog).getByText("实例 A")).toBeVisible();
    expect(within(dialog).getByText("demo.jar")).toBeVisible();
    expect(removeComponent).not.toHaveBeenCalled();
    await user.click(within(dialog).getByRole("button", { name: "取消" }));
    expect(removeComponent).not.toHaveBeenCalled();
    listComponents.mockResolvedValueOnce({ components: [], restartRequired: false });
    await user.click(screen.getByRole("button", { name: "移除…" }));
    await user.click(screen.getByRole("button", { name: "确认移除" }));
    expect(removeComponent).toHaveBeenCalledWith("a", component.id, component.removalRevision);
    await screen.findByText("尚未安装组件");
    expect(onNotify).toHaveBeenCalledWith(expect.stringContaining("已保留备份和版本历史"));
  });

  it("disables removal while running and discards an open confirmation on instance change", async () => {
    const user = userEvent.setup();
    const { changeInstance, removeComponent } = setup({ ...stopped, state: "running" });
    expect(await screen.findByRole("button", { name: "移除…" })).toBeDisabled();
    changeInstance(stopped);
    await user.click(await screen.findByRole("button", { name: "移除…" }));
    expect(screen.getByRole("dialog", { name: "移除组件" })).toBeVisible();
    changeInstance({ ...stopped, id: "b", name: "实例 B" });
    expect(screen.queryByRole("dialog", { name: "移除组件" })).toBeNull();
    expect(screen.queryByRole("button", { name: "移除…" })).toBeNull();
    await screen.findByText("尚未安装组件");
    expect(removeComponent).not.toHaveBeenCalled();
  });

  it("lets the user retry the same confirmed revision after a failed write", async () => {
    const user = userEvent.setup();
    const { removeComponent, listComponents } = setup();
    removeComponent.mockRejectedValueOnce(new Error("test fixture write failed"));
    removeComponent.mockResolvedValueOnce({ componentId: component.id, removedAt: "2026-01-01", backupPreserved: true, restartRequired: false });
    await user.click(await screen.findByRole("button", { name: "移除…" }));
    listComponents.mockResolvedValueOnce({ components: [{ ...component, removalPending: true }], restartRequired: false });
    await user.click(screen.getByRole("button", { name: "确认移除" }));
    await screen.findByText("待完成移除");
    expect(screen.getByRole("dialog", { name: "移除组件" })).toBeVisible();
    listComponents.mockResolvedValueOnce({ components: [], restartRequired: false });
    await user.click(screen.getByRole("button", { name: "确认移除" }));
    await waitFor(() => expect(removeComponent.mock.calls).toEqual([
      ["a", component.id, component.removalRevision],
      ["a", component.id, component.removalRevision],
    ]));
    await screen.findByText("尚未安装组件");
  });
});
