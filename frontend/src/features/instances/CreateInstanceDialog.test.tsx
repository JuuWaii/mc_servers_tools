import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { expect, it, vi } from "vitest";
import type { ManagedLoaderChoice } from "../../api/types";
import type { ApiClient } from "../../api/client";
import { CreateInstanceDialog } from "./CreateInstanceDialog";

function setup(managedLoaders?: ManagedLoaderChoice[]) {
  const user = userEvent.setup();
  const createInstance = vi.fn(async () => ({ instance: { id: "new", name: "Test server" } }));
  const onCreated = vi.fn();
  render(<CreateInstanceDialog open managedLoaders={managedLoaders} api={{ createInstance } as unknown as ApiClient} onClose={vi.fn()} onCreated={onCreated} />);
  return { user, createInstance, onCreated };
}

it("offers all seven backend core types, with Paper and Minecraft 1.21.4 as defaults", async () => {
  const { user } = setup();
  const core = screen.getByRole("combobox");
  expect(core).toHaveValue("paper");
  expect(screen.getByLabelText("Minecraft 版本")).toHaveValue("1.21.4");
  expect(screen.getAllByRole("option").map(option => (option as HTMLOptionElement).value).sort())
    .toEqual(["fabric", "folia", "forge", "neoforge", "paper", "purpur", "vanilla"]);
  await user.selectOptions(core, "folia");
  expect(core).toHaveAccessibleDescription(/区域线程.*Folia.*插件/);
  await user.selectOptions(core, "neoforge");
  expect(core).toHaveAccessibleDescription(/26\.3.*26\.3\.0\.109.*Java 25/);
});

it("submits a normalized create request for a Forge-family instance without installation fields", async () => {
  const { user, createInstance, onCreated } = setup();
  await user.type(screen.getByLabelText("实例名"), " Test server ");
  await user.selectOptions(screen.getByRole("combobox"), "forge");
  const version = screen.getByLabelText("Minecraft 版本");
  await user.clear(version);
  await user.type(version, " 26.3 ");
  await user.click(screen.getByRole("button", { name: "创建实例" }));
  expect(createInstance).toHaveBeenCalledExactlyOnceWith({ name: "Test server", mcVersion: "26.3", core: "forge", port: null });
  expect(onCreated).toHaveBeenCalledExactlyOnceWith({ id: "new", name: "Test server" });
});

it("blocks versions outside the backend creation syntax before issuing a request", async () => {
  const { user, createInstance } = setup();
  await user.type(screen.getByLabelText("实例名"), "Test server");
  const version = screen.getByLabelText("Minecraft 版本");
  await user.clear(version);
  await user.type(version, "1.21.4-pre1");
  await user.click(screen.getByRole("button", { name: "创建实例" }));
  expect(screen.getByRole("alert")).toHaveTextContent(/Minecraft 版本.*1\.21\.4.*26\.3/);
  expect(createInstance).not.toHaveBeenCalled();
});

it("offers the supported Forge game version without silently overwriting an entered version", async () => {
  const { user, createInstance } = setup();
  const version = screen.getByLabelText("Minecraft 版本");
  await user.selectOptions(screen.getByRole("combobox"), "forge");
  expect(version).toHaveValue("1.21.4");
  await user.click(screen.getByRole("button", { name: "改用 Minecraft 26.3" }));
  expect(version).toHaveValue("26.3");
  expect(createInstance).not.toHaveBeenCalled();
});

const options: ManagedLoaderChoice[] = [
  { source: "forge", gameVersion: "26.3", build: "66.1.8", javaMajor: 25 },
  { source: "forge", gameVersion: "1.20.1", build: "47.4.28", javaMajor: 17 },
  { source: "neoforge", gameVersion: "1.21.1", build: "21.1.268", javaMajor: 21 },
];
it.each([
  ["forge", "1.20.1", "Forge 47.4.28", 17],
  ["neoforge", "1.21.1", "NeoForge 21.1.268", 21],
] as const)("offers only server-advertised %s builds, changes only the game version and asks before creation", async (core, game, label, java) => {
  const { user, createInstance } = setup(options);
  await user.type(screen.getByLabelText("实例名"), "星光岛");
  await user.selectOptions(screen.getByRole("combobox"), core);
  const option = screen.getByRole("button", { name: "改用 Minecraft " + game });
  expect(option).toHaveAccessibleDescription(label + " · Java " + java);
  expect(option).toHaveAttribute("aria-pressed", "false");
  expect(screen.getByLabelText("Minecraft 版本")).toHaveValue("1.21.4");
  expect(screen.queryByRole("button", { name: core === "forge" ? "改用 Minecraft 1.21.1" : "改用 Minecraft 1.20.1" })).toBeNull();
  await user.tab();
  option.focus();
  await user.keyboard("{Enter}");
  expect(screen.getByLabelText("Minecraft 版本")).toHaveValue(game);
  expect(option).toHaveAttribute("aria-pressed", "true");
  expect(screen.getByRole("status")).toHaveTextContent("创建后先绑定 Java " + java);
  expect(createInstance).not.toHaveBeenCalled();
  await user.click(screen.getByRole("button", { name: "创建实例" }));
  expect(createInstance).toHaveBeenCalledExactlyOnceWith({ name: "星光岛", core, mcVersion: game, port: null });
});

it("never offers a local build hint when the target does not provide any, even for a valid game version", async () => {
  const { user } = setup([]);
  await user.selectOptions(screen.getByRole("combobox"), "neoforge");
  expect(screen.queryByRole("button", { name: /改用 Minecraft/ })).toBeNull();
  expect(screen.getByText(/当前管理器没有提供/)).toBeVisible();
});

it("filters unsafe or duplicated releases and preserves the manually entered version across core changes", async () => {
  const { user } = setup([...options, options[1]!, { ...options[0]!, build: "../unsafe" },
    { ...options[0]!, gameVersion: "1.21.1", javaMajor: NaN }]);
  const core = screen.getByRole("combobox");
  await user.selectOptions(core, "forge");
  const version = screen.getByLabelText("Minecraft 版本");
  await user.clear(version);
  await user.type(version, "1.20.1");
  expect(screen.getByRole("button", { name: "改用 Minecraft 1.20.1" })).toHaveAttribute("aria-pressed", "true");
  expect(screen.getAllByRole("button", { name: /改用 Minecraft/ })).toHaveLength(2);
  expect(screen.queryByText(/unsafe/)).toBeNull();
  await user.selectOptions(core, "neoforge");
  expect(version).toHaveValue("1.20.1");
  expect(screen.getByRole("button", { name: "改用 Minecraft 1.21.1" })).toHaveAttribute("aria-pressed", "false");
});
