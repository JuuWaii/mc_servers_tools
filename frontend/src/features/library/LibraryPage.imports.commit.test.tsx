import { describe, expect, it, vi } from "vitest";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { LibraryPage } from "./LibraryPage";
import type { ApiClient } from "../../api/client";
import type { ImportCommitNewInstanceCapability, ImportInspectResponse, Meta, OperationRecord } from "../../api/types";

const meta = { capabilities: {} } as unknown as Meta;
const capability: ImportCommitNewInstanceCapability = {
  contract: "mc001.import-commit-new-instance/v1", version: 1, enabled: true,
  requiredScopes: ["admin", "operate"], target: "new-instance-only", instanceIdAccepted: false, scopedSessionAllowed: false, reason: null,
};
const setup = {
  schema: "mc001.import-setup-envelope/v1" as const, phase: "pre-commit" as const, readOnly: true as const,
  selection: { core: "fabric", mcVersion: "1.21.4", loader: "fabric-loader", loaderVersion: "0.16.10" },
  installation: { status: "receipt-state-unobserved", receiptPresent: null, receiptStateObserved: false as const, lastKnownReceiptPresent: null, noReceiptIssuedByImport: true, targetKind: "unknown-until-commit" as const, installedBytesVerified: false },
  inventory: { status: "plan-only" as const, persisted: false, readOnly: true, managedComponent: false },
  claims: { receiptInstalled: null, receiptStateObserved: false as const, ready: false as const, started: false as const },
};
const plan = { format: "modrinth-mrpack", status: "ready-for-confirmation", blockers: [], warnings: [], files: [], game: { minecraft: "1.21.4" } };
const successId = "01a2aaaa-bbbb-7ccc-8ddd-eeeeeeeeeeee";

function inspected(commitCapability: ImportCommitNewInstanceCapability | undefined): ImportInspectResponse {
  return { planId: "plan-123", expiresAt: "2026-11-24T02:00:00Z", plan, setup, meta: { readOnly: true, requiresConfirmation: true, ...(commitCapability ? { commitNewInstance: commitCapability } : {}) } };
}
function makeApi(inspect: ImportInspectResponse, opStates: string[] = ["queued", "running", "succeeded"], result: OperationRecord["result"] = { instanceId: successId }) {
  let call = 0;
  return {
    listRuntimes: vi.fn(async () => ({ items: [] })),
    listImportInbox: vi.fn(async () => ({ items: [], count: 0, truncated: false, skippedUnsafe: 0, readOnly: true as const, root: "imports" as const })),
    inspectImport: vi.fn(async () => inspect),
    commitImport: vi.fn(async () => ({ ok: true, meta: true, planId: "plan-123", operation: { id: "op-import", kind: "import.commit", instanceId: null, state: "queued", cancellable: true, progress: null, error: null } })),
    getOperation: vi.fn(async () => {
      const state = opStates[Math.min(call++, opStates.length - 1)]!;
      return { operation: { id: "op-import", kind: "import.commit", instanceId: null, state, cancellable: false, progress: null, error: null, ...(state === "succeeded" ? { result } : {}) } };
    }),
  } as unknown as ApiClient & { inspectImport: ReturnType<typeof vi.fn>; commitImport: ReturnType<typeof vi.fn>; getOperation: ReturnType<typeof vi.fn> };
}
async function ready(user: ReturnType<typeof userEvent.setup>, api: ReturnType<typeof makeApi>) {
  render(<LibraryPage section="imports" api={api} meta={meta} onNotify={() => {}} />);
  await user.type(screen.getByPlaceholderText("pack.mrpack"), "pack.mrpack");
  await user.click(screen.getByRole("button", { name: "仅预检（不安装）" }));
  await screen.findByText(/已预检 · 仅计划/);
}

describe("LibraryPage import commit (exact contract gate)", () => {
  it("shows new-instance commit only with exact capability, and success only at terminal sanitized result", async () => {
    const user = userEvent.setup();
    const api = makeApi(inspected(capability));
    await ready(user, api);
    expect(screen.getByText(/创建新实例（仅 selection\/manifest）/)).toBeInTheDocument();
    const button = screen.getByRole("button", { name: "确认创建新实例" });
    expect(button).toBeDisabled();
    await user.click(screen.getByRole("checkbox", { name: /我确认用该预检计划/ }));
    await user.click(button);
    await waitFor(() => expect(api.commitImport).toHaveBeenCalledTimes(1));
    const body = api.commitImport.mock.calls[0]![0];
    expect(body).toMatchObject({ planId: "plan-123", confirm: true });
    expect(body).not.toHaveProperty("instanceId");
    expect(typeof body.name).toBe("string");
    expect(Number.isInteger(body.port)).toBe(true);
    await waitFor(() => expect(api.getOperation).toHaveBeenCalledTimes(3), { timeout: 5000 });
    expect(await screen.findByText(successId)).toBeInTheDocument();
    expect(screen.getByText(/已创建新实例：/)).toBeInTheDocument();
    expect(screen.getByText(/未安装 core\/Java/)).toBeInTheDocument();
    expect(screen.queryByText(/已安装 core|EULA 已安装|已启动/)).not.toBeInTheDocument();
  });

  it("old inspect without commitNewInstance shows no commit action even with ready plan", async () => {
    const user = userEvent.setup();
    const api = makeApi(inspected(undefined));
    await ready(user, api);
    expect(screen.queryByRole("button", { name: "确认创建新实例" })).not.toBeInTheDocument();
    expect(screen.getByText(/后端未声明可提交的新实例契约/)).toBeInTheDocument();
    expect(api.commitImport).not.toHaveBeenCalled();
  });

  it("blocked plan with capability still shows no commit action", async () => {
    const user = userEvent.setup();
    const blocked = inspected(capability);
    blocked.plan = { format: "modrinth-mrpack", status: "blocked", blockers: [{ code: "X", message: "blocked" }], warnings: [], files: [] };
    const api = makeApi(blocked);
    await ready(user, api);
    expect(screen.queryByRole("button", { name: "确认创建新实例" })).not.toBeInTheDocument();
    expect(screen.getByText(/当前预检计划不可提交/)).toBeInTheDocument();
    expect(api.commitImport).not.toHaveBeenCalled();
  });

  it("disabled capability shows no commit action", async () => {
    const user = userEvent.setup();
    const api = makeApi(inspected({ ...capability, enabled: false, reason: "SCOPED_SESSION_NOT_ALLOWED" }));
    await ready(user, api);
    expect(screen.queryByRole("button", { name: "确认创建新实例" })).not.toBeInTheDocument();
    expect(api.commitImport).not.toHaveBeenCalled();
  });

  it("directory plan with unknown game requires explicit tested mcVersion and conservative core", async () => {
    const user = userEvent.setup();
    const directory = inspected(capability);
    directory.plan = { format: "server-directory", status: "ready-for-confirmation", blockers: [], warnings: [], files: [], game: {}, loader: {} };
    const api = makeApi(directory);
    await ready(user, api);
    const confirm = screen.getByRole("checkbox", { name: /我确认用该预检计划/ });
    await user.click(confirm);
    const button = screen.getByRole("button", { name: "确认创建新实例" });
    expect(button).toBeDisabled();
    expect(screen.getByText(/没有可识别的 game\.minecraft/)).toBeInTheDocument();
    expect(screen.getByText(/不声明可启动或 ready/)).toBeInTheDocument();
    const versionInput = screen.getByPlaceholderText("1.21.4");
    await user.type(versionInput, "1.21.4.1");
    expect(button).toBeDisabled();
    await user.clear(versionInput);
    await user.type(versionInput, "1.21.4");
    await waitFor(() => expect(button).toBeEnabled());
    await user.click(button);
    await waitFor(() => expect(api.commitImport).toHaveBeenCalledTimes(1));
    expect(api.commitImport.mock.calls[0]![0]).toMatchObject({ planId: "plan-123", confirm: true, mcVersion: "1.21.4", core: "vanilla" });
  });

  it("resumes existing uncertain operation via GET only, never resubmits commit", async () => {
    const user = userEvent.setup();
    const api = makeApi(inspected(capability), ["succeeded"]);
    api.getOperation.mockRejectedValueOnce(new Error("network down"));
    await ready(user, api);
    await user.click(screen.getByRole("checkbox", { name: /我确认用该预检计划/ }));
    await user.click(screen.getByRole("button", { name: "确认创建新实例" }));
    const resume = await screen.findByRole("button", { name: /继续查询现有 Operation/ }, { timeout: 4000 });
    expect(api.commitImport).toHaveBeenCalledTimes(1);
    await user.click(resume);
    expect(await screen.findByText(successId)).toBeInTheDocument();
    expect(api.commitImport).toHaveBeenCalledTimes(1);
    expect(api.getOperation.mock.calls.length).toBeGreaterThanOrEqual(2);
  });

  it("succeeded operation without sanitized result never claims a created instance", async () => {
    const user = userEvent.setup();
    const api = makeApi(inspected(capability), ["succeeded"], {} as OperationRecord["result"]);
    await ready(user, api);
    await user.click(screen.getByRole("checkbox", { name: /我确认用该预检计划/ }));
    await user.click(screen.getByRole("button", { name: "确认创建新实例" }));
    await waitFor(() => expect(api.getOperation).toHaveBeenCalledTimes(1));
    expect(await screen.findByText(/没有返回 sanitized instanceId/)).toBeInTheDocument();
    expect(screen.queryByText(/已创建新实例/)).not.toBeInTheDocument();
  });
});
