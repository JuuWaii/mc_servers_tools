import { fireEvent, render, screen } from "@testing-library/react";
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

const island = (n: number): InstanceSummary => ({ ...instance, id: "island-" + n, state: "stopped",
  name: "沉月岛 " + n, port: 20000 + n });
const full = { ...meta, capabilities: {
  ...meta.capabilities, instanceMemory: true, javaBinding: true, core: { plan: true }, serverProperties: true,
  components: { list: true }, startupEligibility: true, backups: true,
} } as Meta;
const options = () => screen.getAllByRole("option");
const chosen = () => screen.getByRole("option", { selected: true });
const search = () => screen.getByRole("combobox", { name: "搜索实例或页面" });

it.each([
  ["２００１８ 客户端", "overview", "client"],
  ["沉月岛 20018 日志", "console", "logs"],
  ["20018 备份", "archive", null],
  ["EULA 20018", "overview", "prepare"],
  ["20018 Java", "overview", "java"],
  ["内存 20018", "overview", "memory"],
  ["核心 20018", "overview", "core"],
  ["20018 任务", "tasks", null],
  ["20018 server.properties", "properties", null],
  ["20018 MOD", "components", null],
] as const)("navigates to a permitted section from any page using %s", async (query, tab, section) => {
  const user = userEvent.setup();
  const onNavigate = vi.fn();
  render(<CommandPalette open currentId="one" meta={full} instances={[instance, island(18)]}
    onClose={vi.fn()} onNavigate={onNavigate} />);
  await user.type(search(), query);
  expect(options()).toHaveLength(1);
  expect(chosen()).toHaveTextContent(/沉月岛 18.*20018/);
  expect(onNavigate).not.toHaveBeenCalled();
  await user.keyboard("{Enter}");
  expect(onNavigate).toHaveBeenCalledExactlyOnceWith({
    kind: "instance", id: "island-18", tab, ...(section && { focus: { kind: section } }),
  });
});

it("keeps the overview first for a unique server and hides unavailable actions", async () => {
  const user = userEvent.setup();
  const onNavigate = vi.fn();
  render(<CommandPalette open meta={{ ...meta, canOperateInstances: false }}
    instances={[{ ...island(27), rootDir: "/private/server", stateReason: "secret" }, island(28)]}
    onClose={vi.fn()} onNavigate={onNavigate} />);
  await user.type(search(), "FaBRIc 20027");
  expect(chosen()).toHaveTextContent(/沉月岛 27/);
  expect(screen.getByRole("listbox")).not.toHaveTextContent(/private|secret|配置|客户端|内存设置|核心安装|存档/);
  expect(screen.getByText("日志")).toBeVisible();
  await user.keyboard("{Enter}");
  expect(onNavigate).toHaveBeenCalledExactlyOnceWith({ kind: "instance", id: "island-27", tab: "overview" });
  await user.clear(search());
  await user.keyboard("private");
  expect(screen.queryByRole("option")).toBeNull();
});

it("keeps the chosen destination when the list reorders and requires reselection after removal", async () => {
  const user = userEvent.setup();
  const onNavigate = vi.fn();
  const view = (items: InstanceSummary[]) =>
    <CommandPalette open meta={full} instances={items} onClose={vi.fn()} onNavigate={onNavigate} />;
  const one = island(1), two = { ...island(2), name: one.name };
  const { rerender } = render(view([one, two]));
  await user.type(search(), "沉月岛 客户端{ArrowDown}");
  expect(chosen()).toHaveTextContent(/20002/);
  rerender(view([two, one]));
  expect(chosen()).toHaveTextContent(/20002/);
  rerender(view([one]));
  expect(search()).not.toHaveAttribute("aria-activedescendant");
  await user.keyboard("{Enter}");
  expect(onNavigate).not.toHaveBeenCalled();
  await user.keyboard("{ArrowUp}{Enter}");
  expect(onNavigate).toHaveBeenCalledExactlyOnceWith({ kind: "instance", id: one.id, tab: "overview", focus: { kind: "client" } });
});

it("keeps a bounded list with the correct active option and keyboard wrap", async () => {
  const user = userEvent.setup();
  const items = Array.from({ length: 1000 }, (_, i) => island(i));
  render(<CommandPalette open meta={full} instances={items} onClose={vi.fn()} onNavigate={vi.fn()} />);
  expect(options().length).toBeLessThan(24);
  await user.keyboard("客户端{ArrowUp}");
  expect(chosen()).toHaveTextContent(/沉月岛 999/);
  expect(chosen()).toHaveAttribute("aria-posinset", "1000");
  expect(chosen()).toHaveAttribute("aria-setsize", "1000");
  expect(search()).toHaveAttribute("aria-activedescendant", chosen().id);
  await user.keyboard("{Tab}{PageDown}");
  expect(chosen()).toHaveTextContent(/沉月岛 5/);
  await user.keyboard("{PageUp}");
  expect(chosen()).toHaveTextContent(/沉月岛 0/);
  expect(options().length).toBeLessThan(24);
});

it("ignores Enter from IME selection and key repeats", () => {
  const onNavigate = vi.fn(), onClose = vi.fn();
  render(<CommandPalette open meta={full} instances={[instance]} onClose={onClose} onNavigate={onNavigate} />);
  fireEvent.keyDown(search(), { key: "Enter", isComposing: true });
  fireEvent.keyDown(search(), { key: "Enter", keyCode: 229 });
  fireEvent.keyDown(search(), { key: "Enter", repeat: true });
  expect(onNavigate).not.toHaveBeenCalled();
  expect(onClose).not.toHaveBeenCalled();
});
