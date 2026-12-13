import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { expect, it, vi } from "vitest";
import type { InstanceSummary, Meta } from "../../api/types";
import { CommandPalette } from "./CommandPalette";

const instance = { id: "one", name: "松林", core: "fabric", mcVersion: "1.21.4", port: 25565 } as InstanceSummary;
const meta = { capabilities: { logs: true, instanceTasks: true, config: true, files: false } } as Meta;

it("filters by core and port, wraps selection and opens the instance list from the keyboard", async () => {
  const user = userEvent.setup();
  const onNavigate = vi.fn();
  render(<CommandPalette open meta={meta} instances={[instance]} onNavigate={onNavigate} onClose={vi.fn()} />);
  const search = screen.getByRole("combobox");
  expect(search).toHaveFocus();
  await user.keyboard("Fabric 25565");
  expect(screen.getByRole("option", { selected: true })).toHaveTextContent("松林");
  await user.clear(search);
  await user.keyboard("页面{ArrowUp}");
  expect(screen.getByRole("option", { selected: true })).toHaveTextContent("设置");
  await user.keyboard("{Tab}{Enter}");
  expect(onNavigate).toHaveBeenCalledWith({ kind: "instances" });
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
