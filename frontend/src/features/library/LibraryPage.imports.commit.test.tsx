import { afterEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { InstallSession } from "../useInstallTask";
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
  await screen.findByText(/已完成预检/);
}

describe("LibraryPage import commit (exact contract gate)", () => {
  afterEach(() => vi.useRealTimers());

  it("shows new-instance commit only with exact capability, and success only at terminal sanitized result", async () => {
    const user = userEvent.setup();
    const api = makeApi(inspected(capability));
    await ready(user, api);
    expect(screen.getByText(/^确认导入$/)).toBeInTheDocument();
    const button = screen.getByRole("button", { name: "确认创建新实例" });
    expect(button).toBeDisabled();
    await user.click(screen.getByRole("checkbox", { name: /我确认用该预检计划/ }));
    // Drive the real poller without spending the test timeout on three
    // wall-clock waits on a slow runner. Check each intermediate state.
    vi.useFakeTimers();
    await act(async () => { fireEvent.click(button); });
    expect(api.commitImport).toHaveBeenCalledTimes(1);
    const body = api.commitImport.mock.calls[0]![0];
    expect(body).toMatchObject({ planId: "plan-123", confirm: true });
    expect(body).not.toHaveProperty("instanceId");
    expect(typeof body.name).toBe("string");
    expect(Number.isInteger(body.port)).toBe(true);
    for (const count of [1, 2, 3]) {
      await act(() => vi.advanceTimersByTimeAsync(750));
      expect(api.getOperation).toHaveBeenCalledTimes(count);
      if (count < 3) {
        expect(screen.queryByText(/已创建新实例。/)).toBeNull();
        expect(screen.queryByRole("link", { name: "打开实例" })).toBeNull();
      }
    }
    expect(api.commitImport).toHaveBeenCalledTimes(1);
    expect(screen.getByRole("link", { name: "打开实例" })).toHaveAttribute("href", `#/instance/${successId}/overview`);
    expect(screen.getByText(/已创建新实例。/)).toBeInTheDocument();
    expect(screen.getByText(/仍需安装核心、绑定 Java/)).toBeInTheDocument();
    expect(screen.queryByText(/已安装 core|EULA 已安装|已启动/)).not.toBeInTheDocument();
  });

  it.each([["", null, true], ["25565", 25565, false]] as const)("reserves a local port for a new pack only when blank (%s)", async (entry, port, reserve) => {
    const user = userEvent.setup();
    const response = inspected(capability);
    response.meta = { ...response.meta, autoPort: true };
    const api = makeApi(response);
    await ready(user, api);
    const field = screen.getByPlaceholderText("自动分配");
    expect(field).toHaveValue("");
    if (entry) await user.type(field, entry);
    expect(Boolean(screen.queryByText(/会检查空闲端口/))).toBe(reserve);
    await user.click(screen.getByRole("checkbox", { name: /我确认用该预检计划/ }));
    await user.click(screen.getByRole("button", { name: "确认创建新实例" }));
    await waitFor(() => expect(api.commitImport).toHaveBeenCalledTimes(1));
    const payload = api.commitImport.mock.calls[0]![0];
    expect(payload.port).toBe(port);
    if (reserve) expect(payload.autoPort).toBe(true);
    else expect(payload).not.toHaveProperty("autoPort");
  });

  it("old inspect without commitNewInstance shows no commit action even with ready plan", async () => {
    const user = userEvent.setup();
    const api = makeApi(inspected(undefined));
    await ready(user, api);
    expect(screen.queryByRole("button", { name: "确认创建新实例" })).not.toBeInTheDocument();
    expect(screen.getByText(/当前会话仅可预检/)).toBeInTheDocument();
    expect(api.commitImport).not.toHaveBeenCalled();
  });

  it("blocked plan with capability still shows no commit action", async () => {
    const user = userEvent.setup();
    const blocked = inspected(capability);
    blocked.plan = { format: "modrinth-mrpack", status: "blocked", blockers: [{ code: "X", message: "blocked" }], warnings: [], files: [] };
    const api = makeApi(blocked);
    await ready(user, api);
    expect(screen.queryByRole("button", { name: "确认创建新实例" })).not.toBeInTheDocument();
    expect(screen.getByText(/当前计划无法提交/)).toBeInTheDocument();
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
    expect(screen.getByText(/未能识别游戏版本/)).toBeInTheDocument();
    expect(screen.getByText(/所选核心用于实例登记/)).toBeInTheDocument();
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
    const resume = await screen.findByRole("button", { name: /继续查询导入任务/ }, { timeout: 4000 });
    expect(api.commitImport).toHaveBeenCalledTimes(1);
    await user.click(resume);
    expect(await screen.findByRole("link", { name: "打开实例" })).toBeInTheDocument();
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
    expect(await screen.findByText(/任务完成，暂时无法确认新实例/)).toBeInTheDocument();
    expect(document.body.textContent).not.toMatch(/Operation|sanitized|instanceId|selection|manifest|succeeded/);
    expect(screen.queryByRole("button", { name: "确认创建新实例" })).toBeNull();
    expect(screen.queryByText(/已创建新实例/)).not.toBeInTheDocument();
  });
});

describe("original import receipt", () => {
  afterEach(() => vi.useRealTimers());
  const queued = { id: "op-import", kind: "import.commit", state: "queued", instanceId: null };
  const success = { ...queued, state: "succeeded", result: { instanceId: successId } };
  async function prepare() {
    const user = userEvent.setup();
    const api = makeApi(inspected(capability), ["succeeded"]);
    const onNotify = vi.fn();
    const reloadInstances = vi.fn();
    const session: InstallSession = new Map();
    const view = (open: boolean) => <InstallSession.Provider value={session}>
      {open && <LibraryPage section="imports" api={api} meta={meta} onNotify={onNotify} reloadInstances={reloadInstances} />}
    </InstallSession.Provider>;
    const { rerender } = render(view(true));
    await user.type(screen.getByPlaceholderText("pack.mrpack"), "fixture.mrpack");
    await user.click(screen.getByRole("button", { name: "仅预检（不安装）" }));
    await user.click(await screen.findByRole("checkbox", { name: /我确认用该预检计划/ }));
    onNotify.mockClear();
    vi.useFakeTimers();
    async function submit() {
      await act(async () => { fireEvent.click(screen.getByRole("button", { name: "确认创建新实例" })); });
    }
    return { api, onNotify, reloadInstances, submit, toggle: (open: boolean) => rerender(view(open)) };
  }

  it("keeps the original request beyond two minutes and reports counts, bytes, phases and a stopped result", async () => {
    const { api, submit, reloadInstances, onNotify } = await prepare();
    api.getOperation.mockResolvedValue({ operation: { ...queued, state: "running",
      progress: { phase: "download", done: 5, total: 11, bytes: 4096, fileTotalBytes: 8192, attempt: 2 } } });
    await submit();
    expect(screen.getByText(/正在排队/)).toBeVisible();
    await act(() => vi.advanceTimersByTimeAsync(125_000));
    expect(api.getOperation.mock.calls.length).toBeGreaterThan(160);
    expect(screen.getByText(/正在创建.*5 \/ 11 个文件.*4.0 KiB \/ 8.0 KiB.*第 2 次连接/)).toBeVisible();
    expect(screen.queryByPlaceholderText("pack.mrpack")).toBeNull();
    expect(screen.queryByText("清除结果")).toBeNull();
    api.getOperation.mockResolvedValueOnce({ operation: { ...queued, state: "running", progress: { phase: "overrides" } } })
      .mockResolvedValueOnce({ operation: success });
    await act(() => vi.advanceTimersByTimeAsync(750));
    expect(screen.getByText(/应用整合包配置/)).toBeVisible();
    await act(() => vi.advanceTimersByTimeAsync(2000));
    expect(screen.getByText(/已创建新实例。尚未启动/)).toBeVisible();
    expect(onNotify).toHaveBeenCalledExactlyOnceWith("新实例已创建，尚未启动。请在实例概览完成开服准备。");
    expect(reloadInstances).toHaveBeenCalledOnce();
    expect(api.commitImport).toHaveBeenCalledOnce();
  });

  it.each([{ id: "other" }, { kind: "components.install" }, { instanceId: successId }, { instanceId: undefined }])(
    "rejects mismatched GET %j before displaying anything, then recovers by original ID", async mismatch => {
      const { api, submit, onNotify } = await prepare();
      api.getOperation.mockResolvedValueOnce({ operation: { ...success, ...mismatch } });
      await submit();
      await act(() => vi.advanceTimersByTimeAsync(750));
      expect(onNotify).not.toHaveBeenCalled();
      expect(screen.queryByText("打开实例")).toBeNull();
      expect(screen.getByText(/暂时查不到原任务/)).toBeVisible();
      await act(async () => { fireEvent.click(screen.getByRole("button", { name: /继续查询导入任务/ })); });
      expect(screen.getByRole("link", { name: "打开实例" })).toHaveAttribute("href", "#/instance/" + successId + "/overview");
      expect(api.getOperation.mock.calls).toEqual([["op-import"], ["op-import"]]);
      expect(api.commitImport).toHaveBeenCalledOnce();
    },
  );

  it("keeps an invalid initial receipt out of polling and never retries the consumed plan", async () => {
    const { api, submit, onNotify } = await prepare();
    api.commitImport.mockResolvedValueOnce({ ok: true, meta: true, planId: "other", operation: success });
    await submit();
    await act(() => vi.advanceTimersByTimeAsync(5000));
    expect(screen.getByText(/无法确认提交结果/)).toBeVisible();
    expect(api.getOperation).not.toHaveBeenCalled();
    expect(api.commitImport).toHaveBeenCalledOnce();
    expect(onNotify).not.toHaveBeenCalled();
    expect(screen.queryByText("确认创建新实例")).toBeNull();
  });

  it("ignores a late result after leaving, then resumes with GET and never submits again", async () => {
    const { api, submit, toggle, onNotify, reloadInstances } = await prepare();
    let resolve!: (value: unknown) => void;
    api.getOperation.mockReturnValueOnce(new Promise(r => { resolve = r; }));
    await submit();
    await act(() => vi.advanceTimersByTimeAsync(750));
    toggle(false);
    await act(async () => resolve({ operation: success }));
    expect(onNotify).not.toHaveBeenCalled();
    expect(reloadInstances).not.toHaveBeenCalled();
    toggle(true);
    await act(() => vi.advanceTimersByTimeAsync(1000));
    expect(screen.getByText("打开实例")).toBeVisible();
    expect(api.getOperation).toHaveBeenCalledTimes(2);
    expect(api.commitImport).toHaveBeenCalledOnce();
  });

  it("reports terminal failures without exposing transport text or polling further", async () => {
    const { api, submit } = await prepare();
    api.getOperation.mockResolvedValueOnce({ operation: { ...queued, state: "failed",
      error: { code: "ECONNRESET", message: "Operation selection/manifest /private/file" } } });
    await submit();
    await act(() => vi.advanceTimersByTimeAsync(5000));
    expect(screen.getByText(/创建失败.*下载连接中断/)).toBeVisible();
    expect(document.body.textContent).not.toMatch(/Operation|selection|private/);
    expect(api.getOperation).toHaveBeenCalledOnce();
    expect(api.commitImport).toHaveBeenCalledOnce();
  });
});
