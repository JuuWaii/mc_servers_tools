import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { expect, it, vi } from "vitest";
import type { ApiClient } from "../../api/client";
import type { ComponentPlan, InstanceDetail, Meta } from "../../api/types";
import type { ComponentRelease } from "../marketplace/types";
import { ComponentInstallDialog } from "./ComponentInstallDialog";

const instance = { id: "cabin", state: "stopped", mcVersion: "1.21.4", core: { type: "paper" } } as InstanceDetail;
const meta = { canOperateInstances: true, capabilities: { components: { install: true } } } as Meta;
const stable: ComponentRelease = { id: "Stable01", version: "1.0.2", channel: "release", publishedAt: "2026-04-07T12:00:00Z",
  size: 7900, sha512: "1".repeat(128) };
const older: ComponentRelease = { ...stable, id: "Stable02", version: "1.0.1", sha512: "2".repeat(128) };
const beta: ComponentRelease = { ...stable, id: "Beta0003", channel: "beta", version: "1.1", sha512: "3".repeat(128) };
const versions = [stable,older,beta];
const item = { id: "Project1", title: "Example", compatibleVersionId: stable.id, compatibleVersions: versions, versionsTruncated: true };
const plan = (v: ComponentRelease) => ({ plan: {
  source: "modrinth", kind: "plugin", installable: true, project: { id: item.id, title: item.title },
  version: { id: v.id, versionNumber: v.version, channel: v.channel },
  file: { sha512: v.sha512, size: v.size, fileName: v.id + ".jar" }, blockers: [], warnings: [],
} });

async function open() {
  const user = userEvent.setup();
  const api = {
    searchMarketplace: vi.fn(async () => ({
      source: "modrinth", kind: "plugin", canInstall: true,
      target: { id: instance.id, gameVersion: instance.mcVersion, core: "paper", loader: "paper" },
      results: [item], totalHits: 1,
    })),
    planComponent: vi.fn<ApiClient["planComponent"]>(async (_, body) => plan(versions.find(v => v.id === body.versionId)!)),
    installComponent: vi.fn(async () => ({ operation: { id: "op1", instanceId: instance.id, kind: "components.install", state: "succeeded" } })),
  };
  render(<ComponentInstallDialog open api={api as unknown as ApiClient} instance={instance} meta={meta} onInstalled={() => {}} onClose={() => {}}/>);
  await user.type(screen.getByRole("textbox", {name: "搜索项目"}), "test{Enter}");
  await user.click(await screen.findByRole("button", { name: "生成安装计划" }));
  const select = await screen.findByLabelText("安装版本");
  return { user, api, select, install: screen.getByRole("button", { name: "确认安装" }) };
}

it("resets a displayed plan immediately, ignores a late response and installs the new choice once", async () => {
  const { user, api, select, install } = await open();
  expect(select).toHaveValue(stable.id);
  expect(screen.getByText(/仅列出部分版本/)).toBeVisible();
  expect(install).toBeEnabled();
  let resolve!: (p: {plan: ComponentPlan}) => void;
  api.planComponent.mockImplementationOnce(() => new Promise(done => { resolve = done; }));
  await user.selectOptions(select, beta.id);
  expect(install).toBeDisabled();
  expect(screen.getByText(/这是测试版本/)).toBeVisible();
  expect(screen.queryByText(stable.id + ".jar")).toBeNull();
  await user.selectOptions(select, older.id);
  await waitFor(() => expect(install).toBeEnabled());
  await act(async () => { resolve(plan(beta)); });
  expect(select).toHaveValue(older.id);
  expect(screen.getByText(older.id + ".jar")).toBeVisible();
  expect(screen.queryByText(/这是测试版本/)).toBeNull();
  expect(api.installComponent).not.toHaveBeenCalled();
  await user.click(install);
  expect(api.installComponent).toHaveBeenCalledExactlyOnceWith(instance.id, {
    source: "modrinth", kind: "plugin", projectIdOrSlug: item.id, versionId: older.id, expectedSha512: older.sha512, confirm: true,
  });
});

it("blocks stale checksums and reopens the same local results without another search", async () => {
  const { user, api, select, install } = await open();
  api.planComponent.mockResolvedValueOnce(plan({ ...older, sha512: stable.sha512 }));
  await user.selectOptions(select, older.id);
  expect(await screen.findByText(/与搜索结果不一致/)).toBeVisible();
  expect(install).toBeDisabled();
  await user.click(screen.getByRole("button", {name: "返回搜索结果"}));
  expect(screen.getByRole("textbox", {name: "搜索项目"})).toHaveValue("test");
  expect(api.searchMarketplace).toHaveBeenCalledTimes(1);
  expect(api.installComponent).not.toHaveBeenCalled();
});
