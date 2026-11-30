import { describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { LibraryPage } from "./LibraryPage";
import { ApiError } from "../../api/errors";
import type { ApiClient } from "../../api/client";
import type { ImportInspectResponse, Meta } from "../../api/types";

const meta = { capabilities: {} } as unknown as Meta;
const setup = {
  schema: "mc001.import-setup-envelope/v1" as const, phase: "pre-commit" as const, readOnly: true as const,
  selection: { core: "fabric", mcVersion: "1.21.4", loader: "fabric-loader", loaderVersion: "0.16.10" },
  installation: { status: "receipt-state-unobserved", receiptPresent: null as null, receiptStateObserved: false as const, lastKnownReceiptPresent: null, noReceiptIssuedByImport: true, targetKind: "unknown-until-commit" as const, installedBytesVerified: false },
  fabricOfflineSetup: { applicable: true, state: "unobserved", action: null, requiresExplicitAuthorization: true },
  inventory: { status: "plan-only" as const, expected: "manifest-only", persisted: false, readOnly: true, managedComponent: false },
  required: ["CORE_RECEIPT_REQUIRED", "EULA_REQUIRED"],
  confirmations: [{ code: "IMPORT_COMMIT", required: true, status: "pending" }, { code: "EULA_CONSENT", requiredBeforeStart: true, status: "not-observed" }],
  claims: { receiptInstalled: null as null, receiptStateObserved: false as const, ready: false as const, started: false as const },
};
function makeApi(inspect = vi.fn(async (): Promise<ImportInspectResponse> => ({ planId: "plan-123", expiresAt: "2026-11-24T01:00:00Z", plan: { format: "modrinth-mrpack", files: [1, 2, 3], blockers: [], warnings: [1] }, setup, meta: { readOnly: true, requiresConfirmation: true } })),
  listImportInbox = vi.fn(async () => ({ items: ["pack.mrpack", "folder"], count: 2, truncated: false, skippedUnsafe: 0, readOnly: true as const, root: "imports" as const }))) {
  return { listRuntimes: vi.fn(async () => ({ items: [] })), inspectImport: inspect, listImportInbox } as unknown as ApiClient & { inspectImport: ReturnType<typeof vi.fn>; listImportInbox: ReturnType<typeof vi.fn> };
}

describe("LibraryPage import inspect (bounded read-only)", () => {
  it("inspects only after explicit click and shows inspected-plan-only state; no commit/install buttons", async () => {
    const user = userEvent.setup();
    const api = makeApi();
    render(<LibraryPage section="imports" api={api} meta={meta} onNotify={() => {}} />);
    expect(await screen.findByRole("button", { name: "仅预检（不安装）" })).toBeDisabled();
    await user.type(screen.getByPlaceholderText("pack.mrpack"), "pack.mrpack");
    await user.click(screen.getByRole("button", { name: "仅预检（不安装）" }));
    await waitFor(() => expect(api.inspectImport).toHaveBeenCalledWith("pack.mrpack"));
    expect(await screen.findByText(/已预检 · 仅计划，未安装\/未写入/)).toBeInTheDocument();
    expect(screen.getByText(/receiptPresent=null/)).toBeInTheDocument();
    expect(screen.getByText(/receiptPresent=null 不等于 false\/未安装/)).toBeInTheDocument();
    expect(screen.getByText(/inventory=plan-only/)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /^(安装|commit|启动|执行)/ })).not.toBeInTheDocument();
  });

  it("explicitly loads literal inbox names and fills the shortlist into inspect", async () => {
    const user = userEvent.setup();
    const api = makeApi();
    render(<LibraryPage section="imports" api={api} meta={meta} onNotify={() => {}} />);
    expect(api.listImportInbox).not.toHaveBeenCalled();
    await user.click(screen.getByRole("button", { name: "加载收件箱列表" }));
    await waitFor(() => expect(api.listImportInbox).toHaveBeenCalledTimes(1));
    expect(await screen.findByText(/收件箱短名单/)).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "folder" }));
    expect(screen.getByPlaceholderText("pack.mrpack")).toHaveValue("folder");
    await user.click(screen.getByRole("button", { name: "仅预检（不安装）" }));
    await waitFor(() => expect(api.inspectImport).toHaveBeenCalledWith("folder"));
  });

  it("old inbox API 404 falls back to literal name input, not arbitrary path", async () => {
    const user = userEvent.setup();
    const listImportInbox = vi.fn(async () => { throw new ApiError({ code: "NOT_FOUND", message: "not implemented", status: 404 }); });
    const api = makeApi(undefined, listImportInbox);
    render(<LibraryPage section="imports" api={api} meta={meta} onNotify={() => {}} />);
    await user.click(screen.getByRole("button", { name: "加载收件箱列表" }));
    expect(await screen.findByText(/当前后端没有收件箱列表 API/)).toBeInTheDocument();
    await user.type(screen.getByPlaceholderText("pack.mrpack"), "manual.mrpack");
    await user.click(screen.getByRole("button", { name: "仅预检（不安装）" }));
    await waitFor(() => expect(api.inspectImport).toHaveBeenCalledWith("manual.mrpack"));
  });

  it("permission denied inbox list does not fabricate names", async () => {
    const user = userEvent.setup();
    const listImportInbox = vi.fn(async () => { throw new ApiError({ code: "FORBIDDEN", message: "forbidden", status: 403 }); });
    const api = makeApi(undefined, listImportInbox);
    render(<LibraryPage section="imports" api={api} meta={meta} onNotify={() => {}} />);
    await user.click(screen.getByRole("button", { name: "加载收件箱列表" }));
    expect(await screen.findByText(/读取收件箱需要 operate 权限/)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "pack.mrpack" })).not.toBeInTheDocument();
  });

  it("renders absent optional setup as unknown, not installed", async () => {
    const user = userEvent.setup();
    const api = makeApi(vi.fn(async () => ({ planId: "plan-1", plan: { format: "directory", files: [] }, setup: null })));
    render(<LibraryPage section="imports" api={api} meta={meta} onNotify={() => {}} />);
    await user.type(screen.getByPlaceholderText("pack.mrpack"), "pack");
    await user.click(screen.getByRole("button", { name: "仅预检（不安装）" }));
    expect(await screen.findByText(/receipt、inventory、ready 状态未知/)).toBeInTheDocument();
    expect(screen.queryByText(/receiptPresent=null/)).not.toBeInTheDocument();
  });

  it("reports permission/route failures without a fake plan", async () => {
    const user = userEvent.setup();
    const api = makeApi(vi.fn(async () => { throw new ApiError({ code: "FORBIDDEN", message: "forbidden", status: 403 }); }));
    render(<LibraryPage section="imports" api={api} meta={meta} onNotify={() => {}} />);
    await user.type(screen.getByPlaceholderText("pack.mrpack"), "pack");
    await user.click(screen.getByRole("button", { name: "仅预检（不安装）" }));
    expect(await screen.findByText(/需要 operate 权限/)).toBeInTheDocument();
    expect(screen.queryByText(/已预检 · 仅计划/)).not.toBeInTheDocument();
  });

  it("drops a late inspect response when path changes", async () => {
    const user = userEvent.setup();
    let resolveInspect: (value: ImportInspectResponse) => void = () => {};
    const pending = new Promise<ImportInspectResponse>((resolve) => { resolveInspect = resolve; });
    const api = makeApi(vi.fn(() => pending));
    render(<LibraryPage section="imports" api={api} meta={meta} onNotify={() => {}} />);
    const input = screen.getByPlaceholderText("pack.mrpack");
    await user.type(input, "a");
    await user.click(screen.getByRole("button", { name: "仅预检（不安装）" }));
    fireEvent.change(input, { target: { value: "b" } });
    resolveInspect({ planId: "late-plan", plan: { format: "modrinth-mrpack", files: [] }, setup });
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(screen.queryByText(/已预检 · 仅计划/)).not.toBeInTheDocument();
    expect(screen.queryByText(/late-plan/)).not.toBeInTheDocument();
  });
});

describe("native directory picker", () => {
  it("offers the server inbox and a desktop handoff in a regular browser", () => {
    render(<LibraryPage section="imports" api={makeApi()} meta={meta} onNotify={() => {}} />);
    expect(screen.getByText(/在 macOS 桌面应用打开此页/)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "选择目录…" })).not.toBeInTheDocument();
  });

  it("sends no path and preserves the current preflight when the native picker is cancelled", async () => {
    const user = userEvent.setup();
    const api = makeApi();
    const postMessage = vi.fn(async () => ({ state: "cancelled" }));
    vi.stubGlobal("webkit", { messageHandlers: { chooseImportDirectory: { postMessage } } });
    try {
      render(<LibraryPage section="imports" api={api} meta={meta} onNotify={() => {}} />);
      await user.type(screen.getByPlaceholderText("pack.mrpack"), "folder");
      await user.click(screen.getByRole("button", { name: "仅预检（不安装）" }));
      await screen.findByRole("region", { name: "导入预检结果" });
      await user.click(screen.getByRole("button", { name: "选择目录…" }));
      expect(postMessage).toHaveBeenCalledExactlyOnceWith(null);
      expect(api.inspectImport).toHaveBeenCalledTimes(1);
      expect(screen.getByPlaceholderText("pack.mrpack")).toHaveValue("folder");
      expect(screen.getByRole("region", { name: "导入预检结果" })).toBeInTheDocument();
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
