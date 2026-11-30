import { act, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { expect, it, vi } from "vitest";
import type { ApiClient } from "../../api/client";
import type { InstanceDetail, Meta } from "../../api/types";
import type { MarketplaceSearchResponse } from "../marketplace/types";
import { ComponentInstallDialog } from "./ComponentInstallDialog";

const instance = { id: "paper-fixture", state: "stopped", mcVersion: "1.21.4", core: { type: "paper", loader: null } } as unknown as InstanceDetail;
const meta = { capabilities: { components: { install: true } } } as Meta;

function searchResponse(title?: string): MarketplaceSearchResponse {
  return {
    source: "modrinth", kind: "plugin", incompatibility: null, canInstall: true,
    target: { id: instance.id, name: "Paper fixture", state: "stopped", gameVersion: "1.21.4", core: "paper", loader: "paper" },
    limit: 20, offset: 0, totalHits: title ? 1 : 0,
    results: title ? [{ id: title, title, slug: title.toLowerCase(), license: null, downloads: 5 }] : [],
  };
}

function setup(target = instance) {
  const searchMarketplace = vi.fn<ApiClient["searchMarketplace"]>();
  const searchSources = vi.fn(async () => ({ results: [], totalHits: 0, limit: 20, offset: 0 }));
  const api = { searchSources, searchMarketplace } as unknown as ApiClient;
  render(<ComponentInstallDialog open api={api} meta={meta} instance={target} onClose={() => {}} onInstalled={() => {}} />);
  return { searchSources, searchMarketplace, user: userEvent.setup() };
}

it("automatically searches Paper plugins with the selected instance instead of defaulting to a mod query", async () => {
  const { user, searchSources, searchMarketplace } = setup();
  searchMarketplace.mockResolvedValueOnce(searchResponse("ViaVersion"));
  const input = screen.getByRole("textbox", { name: "搜索项目" });
  await user.type(input, "ViaVersion");
  expect(input).toHaveFocus();
  expect(input).toHaveValue("ViaVersion");
  await user.click(screen.getByRole("button", { name: "搜索" }));
  expect(searchMarketplace).toHaveBeenCalledWith(expect.objectContaining({ kind: "plugin", instanceId: instance.id, q: "ViaVersion" }));
  expect(searchSources).not.toHaveBeenCalled();
  expect(await screen.findByText("ViaVersion")).toBeVisible();
});

it("discards an older result after another query and displays a verified empty response", async () => {
  const { user, searchMarketplace } = setup();
  let finish!: (value: MarketplaceSearchResponse) => void;
  searchMarketplace.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
  searchMarketplace.mockResolvedValueOnce(searchResponse());
  const input = screen.getByRole("textbox", { name: "搜索项目" });
  await user.type(input, "old");
  expect(screen.queryByText(/没有匹配的/)).toBeNull();
  await user.keyboard("{Enter}");
  await user.clear(input);
  await user.type(input, "new{Enter}");
  expect(searchMarketplace).toHaveBeenCalledTimes(2);
  expect(await screen.findByText(/没有匹配的/)).toBeVisible();
  await act(async () => finish(searchResponse("Old")));
  expect(screen.queryByText("Old")).toBeNull();
});

it("does not request mods or plugins for a Vanilla instance", async () => {
  const { searchMarketplace, searchSources } = setup({ ...instance, core: { ...instance.core, type: "vanilla" } });
  expect(screen.getByText(/原版实例不支持模组或插件/)).toBeVisible();
  expect(screen.queryByRole("textbox", { name: "搜索项目" })).toBeNull();
  expect(searchMarketplace).not.toHaveBeenCalled();
  expect(searchSources).not.toHaveBeenCalled();
});
