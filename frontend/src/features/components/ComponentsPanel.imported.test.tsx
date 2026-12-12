import { describe, expect, it, vi } from "vitest";
import { render, screen } from "@testing-library/react";
import { ComponentsPanel } from "./ComponentsPanel";
import { ApiError } from "../../api/errors";
import type { ApiClient } from "../../api/client";
import type { ComponentRecord, InstanceDetail, Meta } from "../../api/types";

const instance = { id: "inst-1", state: "stopped", core: { type: "fabric", loader: "fabric" } } as unknown as InstanceDetail;
const meta = { capabilities: { components: { list: true, install: true, lifecycle: true, upgrade: true } } } as unknown as Meta;
const managed: ComponentRecord = { id: "managed-1", name: "Managed", file: "managed.jar", version: "1", enabled: true, source: "modrinth", kind: "mod", project: { id: "p" } };
const entry = { path: "mods/lithium.jar", sha256: "a".repeat(64), size: 1024, kind: "mod", origin: "import-manifest", managed: false as const };

function makeApi(imported: unknown, components: ComponentRecord[] = []) {
  return {
    listComponents: vi.fn(async () => ({ components, restartRequired: false })),
    getImportedComponentInventory: vi.fn(async () => imported),
  } as unknown as ApiClient & { getImportedComponentInventory: ReturnType<typeof vi.fn> };
}

describe("ComponentsPanel imported mod read-only history", () => {
  it("shows manifest-only imported entries with no IDs or write actions", async () => {
    const api = makeApi({ imported: { status: "manifest-only", readOnly: true, managed: false, archiveSha256: "b".repeat(64), entries: [entry] } });
    render(<ComponentsPanel api={api} meta={meta} instance={instance} onNotify={() => {}} />);
    expect(await screen.findByText(/导入时的模组 · 1/)).toBeInTheDocument();
    expect(await screen.findByText("mods/lithium.jar")).toBeInTheDocument();
    expect(screen.getByText("只读")).toBeInTheDocument();
    expect(screen.getByText(/仅显示导入时的文件记录/)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /回滚|启用|禁用|升级/ })).not.toBeInTheDocument();
    expect(api.getImportedComponentInventory).toHaveBeenCalledWith("inst-1");
  });

  it("renders absence and unavailable states without files", async () => {
    const absent = makeApi({ imported: { status: "absent", readOnly: true, managed: false, archiveSha256: null, entries: [] } });
    const { unmount } = render(<ComponentsPanel api={absent} meta={meta} instance={instance} onNotify={() => {}} />);
    await screen.findByText("尚未安装组件");
    expect(screen.queryByText(/导入时的模组|没有导入清单/)).toBeNull();
    unmount();
    const unavailable = makeApi({ imported: { status: "unavailable", readOnly: true, managed: false, archiveSha256: null, entries: [] } });
    render(<ComponentsPanel api={unavailable} meta={meta} instance={instance} onNotify={() => {}} />);
    expect(await screen.findByText(/导入清单不可安全读取/)).toBeInTheDocument();
    expect(screen.queryByText(/mods\/.+\\.jar/)).not.toBeInTheDocument();
  });

  it("does not render the previous instance's history while switching", async () => {
    const api = makeApi({ imported: { status: "manifest-only", readOnly: true, managed: false, archiveSha256: null, entries: [entry] } });
    const { rerender } = render(<ComponentsPanel api={api} meta={meta} instance={instance} onNotify={() => {}} />);
    expect(await screen.findByText("mods/lithium.jar")).toBeInTheDocument();
    api.getImportedComponentInventory.mockImplementationOnce(() => new Promise(() => undefined));
    rerender(<ComponentsPanel api={api} meta={meta} instance={{...instance,id:"inst-2"}} onNotify={() => {}} />);
    expect(screen.queryByText("mods/lithium.jar")).not.toBeInTheDocument();
    expect(api.getImportedComponentInventory).toHaveBeenLastCalledWith("inst-2");
  });

  it("legacy 404 states not-provided and keeps managed components/actions", async () => {
    const api = makeApi(null, [managed]);
    api.getImportedComponentInventory.mockRejectedValueOnce(new ApiError({ code: "NOT_FOUND", message: "not implemented", status: 404 }));
    render(<ComponentsPanel api={api} meta={meta} instance={instance} onNotify={() => {}} />);
    await screen.findByText("managed.jar");
    expect(screen.queryByText(/导入时的模组|未提供导入清单/)).toBeNull();
    expect(screen.getByText("managed.jar")).toBeInTheDocument();
    // Existing managed actions remain present; imported items never add actions.
    expect(screen.getByRole("button", { name: "回滚" })).toBeInTheDocument();
  });
});
