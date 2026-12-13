import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { expect, it, vi } from "vitest";
import type { InstanceSummary, Meta } from "../../api/types";
import { CommandPalette } from "./CommandPalette";

const instance = { id: "one", name: "松林", core: "fabric", mcVersion: "1.21.4", port: 25565 } as InstanceSummary;
const meta = { canOperateInstances: true, capabilities: { logs: true, instanceTasks: true, config: true, files: false } } as Meta;

it("filters by core and port, wraps selection and opens downloads from the keyboard", async () => {
  const user = userEvent.setup();
  const onNavigate = vi.fn();
  render(<CommandPalette open meta={meta} instances={[instance]} onNavigate={onNavigate} onClose={vi.fn()} />);
  const search = screen.getByRole("combobox");
  expect(search).toHaveFocus();
  await user.keyboard("Fabric 25565");
  expect(screen.getByRole("option", { selected: true })).toHaveTextContent("松林");
  await user.clear(search);
  await user.keyboard("下载{ArrowUp}");
  expect(screen.getByRole("option", { selected: true })).toHaveTextContent("下载来源与文件");
  await user.keyboard("{Tab}{Enter}");
  expect(onNavigate).toHaveBeenCalledWith({ kind: "transfers" });
});

it("offers only authorized tabs for a current instance in the active list", async () => {
  const user = userEvent.setup();
  const props = { open: true, meta, currentId: "one", onNavigate: vi.fn(), onClose: vi.fn() };
  const view = render(<CommandPalette {...props} instances={[instance]} />);
  expect(screen.queryByText("配置")).toBeNull();
  expect(screen.queryByText("资源市场")).toBeNull();
  await user.keyboard("松林 任务{Enter}");
  expect(props.onNavigate).toHaveBeenCalledWith({ kind: "instance", id: "one", tab: "tasks" });
  view.rerender(<CommandPalette {...props} instances={[]} />);
  expect(screen.queryByRole("option")).toBeNull();
  await user.keyboard("{Enter}{Escape}");
  expect(props.onNavigate).toHaveBeenCalledTimes(1);
  expect(props.onClose).toHaveBeenCalledTimes(2);
});

it("deep-links to the current instance client only when that instance is accessible", async () => {
  const user = userEvent.setup();
  const props = { open: true, meta, currentId: "one", onNavigate: vi.fn(), onClose: vi.fn() };
  const view = render(<CommandPalette {...props} instances={[instance]} />);
  await user.keyboard("客户端{Enter}");
  expect(props.onNavigate).toHaveBeenCalledWith({ kind: "instance", id: "one", tab: "overview", focus: { kind: "client" } });
  view.rerender(<CommandPalette {...props} instances={[instance]} meta={{ ...meta, canOperateInstances: false }} />);
  expect(screen.queryByRole("option")).toBeNull();
  view.rerender(<CommandPalette {...props} instances={[]} />);
  expect(screen.queryByRole("option")).toBeNull();
});

it("offers preparation on the current stopped instance and removes it while running", async () => {
  const user = userEvent.setup();
  const props = { open: true, currentId: "one", onNavigate: vi.fn(), onClose: vi.fn(),
    meta: { ...meta, capabilities: { ...meta.capabilities, startupEligibility: true } } };
  const view = render(<CommandPalette {...props} instances={[{ ...instance, state: "stopped" }]} />);
  await user.keyboard("EULA{Enter}");
  expect(props.onNavigate).toHaveBeenCalledExactlyOnceWith({
    kind: "instance", id: "one", tab: "overview", focus: { kind: "prepare" },
  });
  view.rerender(<CommandPalette {...props} instances={[{ ...instance, state: "running" }]} />);
  expect(screen.queryByRole("option")).toBeNull();
});
