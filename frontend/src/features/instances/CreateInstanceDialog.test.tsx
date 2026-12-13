import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { expect, it, vi } from "vitest";
import type { ApiClient } from "../../api/client";
import { CreateInstanceDialog } from "./CreateInstanceDialog";

function setup() {
  const user = userEvent.setup();
  const createInstance = vi.fn(async () => ({ instance: { id: "new", name: "Test server" } }));
  const onCreated = vi.fn();
  render(<CreateInstanceDialog open api={{ createInstance } as unknown as ApiClient} onClose={vi.fn()} onCreated={onCreated} />);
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
