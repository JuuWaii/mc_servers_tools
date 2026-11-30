import { describe, expect, it, vi } from "vitest";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { CorePanel } from "./CorePanel";
import type { ApiClient } from "../../api/client";
import type { InstanceDetail, Meta } from "../../api/types";

const instance = {
  id: "i1", name: "测试", state: "stopped", mcVersion: "1.21.4",
  core: { type: "paper", version: null, loader: null, loaderVersion: null },
  javaBinding: null, javaBindingRunning: null, metrics: { tps: null, mspt: null },
} as unknown as InstanceDetail;

const meta = { capabilities: { core: { plan: true, install: true, foliaInstall: true } } } as unknown as Meta;

function apiWithWarnings(): ApiClient {
  return {
    getInstanceCore: vi.fn(async () => ({ core: null })),
    planCore: vi.fn(async () => ({ plan: {
      source: "folia", gameVersion: "1.21.4", executable: true, requiresConfirmation: true,
      artifact: {
        fileName: "folia-1.21.4-6.jar", size: 51706061, sha256: "a".repeat(64),
        license: { spdx: "GPL-3.0-only", redistribution: "restricted" }, upstream: { build: 6 },
      },
      capabilities: { regionThreading: true, pluginCompatibility: "unverified", tpsMsptComparableToPaper: false },
      warnings: [
        { code: "EXPERIMENTAL_BUILD", message: "Paper build 6 channel=ALPHA; prefer STABLE in production" },
        { code: "FOLIA_REGION_THREADING", message: "Folia uses regionised threading; do not present Paper TPS/MSPT as comparable." },
      ],
    } })),
  } as unknown as ApiClient;
}

describe("CorePanel ALPHA/EXPERIMENTAL 警告", () => {
  it("按真实 warnings 结构显示 ALPHA 警告，不称为 stable", async () => {
    const user = userEvent.setup();
    render(<CorePanel api={apiWithWarnings()} meta={meta} instance={instance} onNotify={() => {}} />);
    await user.click(await screen.findByRole("button", { name: /生成安装计划/ }));
    const banner = await screen.findByText(/不称为 stable/);
    expect(banner).toBeInTheDocument();
    expect(screen.getByText(/ALPHA\/EXPERIMENTAL/)).toBeInTheDocument();
    expect(screen.getAllByText(/EXPERIMENTAL_BUILD/).length).toBeGreaterThan(0);
    expect(screen.getByText("GPL-3.0-only · restricted")).toBeInTheDocument();
  });
});

it("pins the reviewed Forge installer build and describes staging success", async () => {
  const user = userEvent.setup();
  const forge = { ...instance, core: { ...instance.core, type: "forge" as const } };
  const installCore = vi.fn(async () => ({ operation: { id: "op", state: "succeeded", kind: "core.installer.download" } }));
  const api = {
    getInstanceCore: vi.fn(async () => ({ core: null })), installCore,
    planCore: vi.fn(async () => ({ plan: {
      source: "forge", gameVersion: "1.21.4", executable: false, requiresConfirmation: true,
      artifact: { fileName: "forge-installer.jar", hashes: { sha1: "a".repeat(40) }, upstream: { forge: "54.1.0" } },
      warnings: [],
    } })),
  } as unknown as ApiClient;
  const notify = vi.fn();
  render(<CorePanel api={api} meta={meta} instance={forge} onNotify={notify} />);
  await user.click(screen.getByRole("button", { name: /生成安装计划/ }));
  expect(screen.getByText("sha1 aaaaaaaaaaaaaaaa…")).toBeInTheDocument();
  await user.click(screen.getByRole("checkbox"));
  await user.click(screen.getByRole("button", { name: /仅下载并校验/ }));
  expect(installCore).toHaveBeenCalledWith("i1", {
    source: "forge", gameVersion: "1.21.4", build: "54.1.0", confirm: true, installerTrusted: true, downloadOnly: true,
  });
  expect(notify).toHaveBeenCalledWith("安装器已下载并校验");
});

it("chooses the imported Fabric source and installs the loader and installer shown in the plan", async () => {
  const user = userEvent.setup();
  const fabric = {
    ...instance,
    core: { type: "fabric", version: null, loader: "fabric-loader", loaderVersion: "0.16.10" },
  } as InstanceDetail;
  const planCore = vi.fn(async () => ({ plan: {
    source: "fabric", gameVersion: "1.21.4", executable: true, requiresConfirmation: true,
    loader: { kind: "fabric-loader", version: "0.16.10" },
    artifact: { fileName: "fabric.jar", upstream: { installerVersion: "1.0.1" } },
    warnings: [],
  } }));
  const installCore = vi.fn(async () => ({ operation: { id: "op", state: "succeeded" } }));
  const api = { getInstanceCore: vi.fn(async () => ({ core: null })), planCore, installCore } as unknown as ApiClient;
  render(<CorePanel api={api} meta={meta} instance={fabric} onNotify={() => {}} />);
  await user.click(screen.getByRole("button", { name: /生成安装计划/ }));
  expect(planCore).toHaveBeenCalledWith("i1", { source: "fabric", gameVersion: "1.21.4" });
  expect(await screen.findByText("fabric-loader 0.16.10")).toBeInTheDocument();
  await user.click(screen.getByRole("button", { name: /下载并安装核心/ }));
  expect(installCore).toHaveBeenCalledWith("i1", {
    source: "fabric", gameVersion: "1.21.4", loaderVersion: "0.16.10", installerVersion: "1.0.1", confirm: true,
  });
});
