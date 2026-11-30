import { describe, expect, it, vi } from "vitest";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { ComponentsPanel } from "./ComponentsPanel";
import type { ApiClient } from "../../api/client";
import type { ComponentRecord, InstanceDetail, Meta } from "../../api/types";

// Stub values from real archived Round30 official LuckPerms rollback evidence:
// tests/sources/e2e/evidence/round30-official-luckperms-rollback-2026-11-20T02-28-06-458Z-7316b3.json
// v1 artifact (5.5.53) is rolled back into the still-deployed V2 filename (5.5.71).
const V2: ComponentRecord = {
  id: "modrinth:Vebnzrzj", version: "v5.5.71-bukkit",
  file: "LuckPerms-Bukkit-5.5.71.jar", fileName: "LuckPerms-Bukkit-5.5.71.jar", path: "plugins/LuckPerms-Bukkit-5.5.71.jar",
  sha256: "49cecb66fa1fd22a133039a490e9c1e5095a238e7cd66eb9d2a16fe6c897550d",
  enabled: true, type: "plugin",
};
const V1_ROLLED_BACK: ComponentRecord = {
  ...V2,
  version: "v5.5.53-bukkit", sha256: "fc8d4eccbf11c1e844af4527f018bbfde90c1866a9aba1bf880173a8e644cd59",
  // Backend deliberately keeps deployment filename/path unchanged after rollback.
  file: "LuckPerms-Bukkit-5.5.71.jar", fileName: "LuckPerms-Bukkit-5.5.71.jar", path: "plugins/LuckPerms-Bukkit-5.5.71.jar",
};
const meta = { capabilities: { components: { list: true, install: true, lifecycle: true, upgrade: true } } } as unknown as Meta;
const instance = { id: "inst-1", state: "stopped", core: { type: "paper", loader: null } } as unknown as InstanceDetail;

function makeApi() {
  let call = 0;
  const api = {
    listComponents: vi.fn(async () => ({ components: [call++ === 0 ? V2 : V1_ROLLED_BACK], restartRequired: false })),
    componentAction: vi.fn(async () => ({ component: V1_ROLLED_BACK, restartRequired: false })),
  } as unknown as ApiClient & { listComponents: ReturnType<typeof vi.fn>; componentAction: ReturnType<typeof vi.fn> };
  return api;
}

describe("ComponentsPanel rollback artifact/deployed identity", () => {
  it("explicitly distinguishes rolled-back V1 artifact from intentionally retained V2 deployed filename", async () => {
    const user = userEvent.setup();
    const api = makeApi();
    render(<ComponentsPanel api={api} meta={meta} instance={instance} onNotify={() => {}} />);
    expect(await screen.findByText(/部署文件 · artifact v5\.5\.71-bukkit/)).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "回滚" }));
    await waitFor(() => expect(api.componentAction).toHaveBeenCalledWith("inst-1", V2.id, "rollback"));
    const banner = await screen.findByText(/已回滚：artifact 版本/);
    expect(banner.parentElement).toHaveTextContent("artifact 版本 v5.5.53-bukkit");
    expect(banner.parentElement).toHaveTextContent("部署文件名保持 LuckPerms-Bukkit-5.5.71.jar");
    expect(banner.parentElement).toHaveTextContent("文件名本身不代表 artifact 版本");
    await waitFor(() => expect(screen.getByText(/部署文件 · artifact v5\.5\.53-bukkit/)).toBeInTheDocument());
    expect(screen.getAllByText("v5.5.53-bukkit").length).toBeGreaterThan(0);
    expect(screen.getAllByText("LuckPerms-Bukkit-5.5.71.jar").length).toBeGreaterThan(0);
  });

  it("drops a late rollback response after instance switch", async () => {
    const user = userEvent.setup();
    const instanceB = { id: "inst-2", state: "stopped", core: { type: "paper", loader: null } } as unknown as InstanceDetail;
    let resolveAction: (value: { component: ComponentRecord; restartRequired: boolean }) => void = () => {};
    const pending = new Promise<{ component: ComponentRecord; restartRequired: boolean }>((resolve) => { resolveAction = resolve; });
    const api = {
      listComponents: vi.fn(async () => ({ components: [V2], restartRequired: false })),
    getImportedComponentInventory: vi.fn(async () => ({ imported: { status: "absent", readOnly: true, managed: false, archiveSha256: null, entries: [] } })),
      componentAction: vi.fn(() => pending),
    } as unknown as ApiClient & { componentAction: ReturnType<typeof vi.fn> };
    const { rerender } = render(<ComponentsPanel api={api} meta={meta} instance={instance} onNotify={() => {}} />);
    await user.click(await screen.findByRole("button", { name: "回滚" }));
    rerender(<ComponentsPanel api={api} meta={meta} instance={instanceB} onNotify={() => {}} />);
    resolveAction({ component: V1_ROLLED_BACK, restartRequired: false });
    await waitFor(() => expect(screen.queryByText(/已回滚：artifact 版本/)).not.toBeInTheDocument());
    expect(screen.queryByText(/artifact 版本 v5\.5\.53-bukkit/)).not.toBeInTheDocument();
  });

  it("does not infer artifact version from deployed filename when version is unknown", async () => {
    const user = userEvent.setup();
    const unknown: ComponentRecord = { ...V2, version: undefined, artifactVersion: undefined, fileName: "Mystery-2.jar", file: "Mystery-2.jar" };
    const api = {
      listComponents: vi.fn(async () => ({ components: [unknown], restartRequired: false })),
      componentAction: vi.fn(async () => ({ component: unknown, restartRequired: false })),
    } as unknown as ApiClient;
    render(<ComponentsPanel api={api} meta={meta} instance={instance} onNotify={() => {}} />);
    await user.click(await screen.findByRole("button", { name: "回滚" }));
    const banner = await screen.findByText(/已回滚：artifact 版本/);
    expect(banner.parentElement).toHaveTextContent("未知（不从文件名推断）");
    expect(banner.parentElement).toHaveTextContent("部署文件名保持 Mystery-2.jar");
    expect(banner.parentElement).not.toHaveTextContent("artifact 版本 2.jar");
  });

  it("accepts an explicit artifactVersion/deployedFileName DTO without inferring from filename", async () => {
    const explicit = { ...V1_ROLLED_BACK, artifactVersion: "v5.5.53-bukkit", deployedFileName: "LuckPerms-Bukkit-5.5.71.jar" };
    const api = {
      listComponents: vi.fn(async () => ({ components: [explicit], restartRequired: false })),
    getImportedComponentInventory: vi.fn(async () => ({ imported: { status: "absent", readOnly: true, managed: false, archiveSha256: null, entries: [] } })),
      componentAction: vi.fn(async () => ({ component: explicit, restartRequired: false })),
    } as unknown as ApiClient;
    render(<ComponentsPanel api={api} meta={meta} instance={instance} onNotify={() => {}} />);
    expect(await screen.findByText(/部署文件 · artifact v5\.5\.53-bukkit/)).toBeInTheDocument();
    expect(screen.getAllByText("LuckPerms-Bukkit-5.5.71.jar").length).toBeGreaterThan(0);
  });
});
