import { afterEach, describe, expect, it, vi } from "vitest";
import { webcrypto } from "node:crypto";
import { gzipSync } from "node:zlib";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { ArchivePanel } from "./ArchivePanel";
import type { ApiClient } from "../../api/client";
import type { InstanceDetail, Meta, RestoreReview } from "../../api/types";
import { ApiError } from "../../api/errors";

afterEach(() => vi.unstubAllGlobals());

const instance = { id: "inst-1", name: "本地测试", state: "stopped" } as unknown as InstanceDetail;
const meta = { capabilities: { backups: true } } as unknown as Meta;

function makeApi(operationStates: string[] = ["succeeded"]) {
  const getOperation = vi.fn();
  for (const [index, state] of operationStates.entries()) {
    getOperation.mockResolvedValueOnce({ operation: { id: "op-1", kind: "backup", state, progress: null, error: null } });
    if (index === operationStates.length - 1) break;
  }
  const api = {
    listWorlds: vi.fn(async () => ({ items: [{ id: "w-current", relPath: "CURRENT-WORLD", levelName: "CURRENT-WORLD", versionName: "1.21.4" }] })),
    listBackups: vi.fn(async () => ({ items: [
      {
        id: "snapshot-new-123456", instanceId: "inst-1", worldId: "w-old", kind: "manual", state: "ready",
        createdAtMs: Date.now() - 60_000, worldCapture: "snapshot-meta",
        world: { id: "w-old", relPath: "world", levelName: "旧世界", dataVersion: 4189, versionName: "1.21.4" },
        core: { type: "paper", version: "1.21.4", loader: null, loaderVersion: null }, gameVersion: "1.21.4",
        manifest: { totalBytes: 1572864, fileCount: 3 },
      },
      {
        id: "snapshot-legacy-12345", instanceId: "inst-1", worldId: "w-legacy", kind: "manual", state: "ready",
        createdAtMs: Date.now() - 120_000, worldCapture: "legacy-missing", world: null,
        core: { type: "vanilla", version: null, loader: null, loaderVersion: null }, gameVersion: "1.20.4",
        manifest: { totalBytes: null, fileCount: null }, sizeBytes: 2048,
      },
    ] })),
    getInstanceStorageCapabilities: vi.fn(async () => ({ hotBackup: false })),
    createBackup: vi.fn(async () => ({ operation: { id: "op-1", kind: "backup", state: "queued" } })),
    restoreBackup: vi.fn(),
    verifyBackup: vi.fn(async () => ({
      ok: true, checkedCount: 3, fileCount: 3, missing: [], mismatches: [],
      manifestShaMatch: true, manifestHashMatch: true, dataOk: true, sample: 20, consistency: "stopped",
    })),
    getOperation,
  } as unknown as ApiClient & {
    listBackups: ReturnType<typeof vi.fn>;
    getInstanceStorageCapabilities: ReturnType<typeof vi.fn>;
    createBackup: ReturnType<typeof vi.fn>;
    restoreBackup: ReturnType<typeof vi.fn>;
    verifyBackup: ReturnType<typeof vi.fn>;
    getOperation: ReturnType<typeof vi.fn>;
  };
  return api;
}

describe("ArchivePanel historical snapshot UX", () => {
  it("explains the Folia shutdown requirement and leaves stopped backup available", async () => {
    const api = makeApi();
    const options = { ...meta, capabilities: { ...meta.capabilities, actions: { save: true } } } as Meta;
    const game: InstanceDetail = { ...instance, state: "running", saveRestriction: "folia-shutdown-only" };
    const { rerender } = render(<ArchivePanel api={api} meta={options} instance={game} onNotify={() => {}} />);
    expect(await screen.findByText(/Folia 1.21.4 #6 不支持手动或定时保存/)).toBeVisible();
    expect(screen.getByRole("button", { name: "立即保存" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "创建停服备份" })).toBeDisabled();
    expect(api.getInstanceStorageCapabilities).not.toHaveBeenCalled();
    rerender(<ArchivePanel api={api} meta={options} instance={{ ...game, state: "stopped" }} onNotify={() => {}} />);
    await waitFor(() => expect(screen.getByRole("button", { name: "创建停服备份" })).toBeEnabled());
    expect(screen.getByRole("button", { name: "立即保存" })).toBeDisabled();
  });

  it("shows historical world/core and uses manifest.totalBytes (legacy sizeBytes fallback)", async () => {
    const api = makeApi();
    render(<ArchivePanel api={api} meta={meta} instance={instance} onNotify={() => {}} />);
    const backupSection = (await screen.findByRole("heading", { name: "备份历史" })).closest("section")!;
    await waitFor(() => expect(within(backupSection).getByText("旧世界")).toBeInTheDocument());
    expect(within(backupSection).getByText("world")).toBeInTheDocument();
    expect(within(backupSection).getByText(/paper 1\.21\.4/)).toBeInTheDocument();
    expect(within(backupSection).getByText(/vanilla （核心版本未记录）/)).toBeInTheDocument();
    expect(within(backupSection).getByText("1.5 MiB")).toBeInTheDocument();
    expect(within(backupSection).getByText("2.0 KiB")).toBeInTheDocument();
    expect(within(backupSection).getByText("历史世界名称未记录")).toBeInTheDocument();
    // Legacy row must not join the current world name; the current world only appears in the world list.
    expect(within(within(backupSection).getByRole("region", { name: "备份列表" })).queryByText(/CURRENT-WORLD/)).not.toBeInTheDocument();
  });

  it("does not show success while operation is queued/running; only terminal succeeded succeeds", async () => {
    const api = makeApi(["queued", "running", "succeeded"]);
    const onNotify = vi.fn();
    render(<ArchivePanel api={api} meta={meta} instance={instance} onNotify={onNotify} />);
    const worldSection = (await screen.findByRole("heading", { name: "存档操作" })).closest("section")!;
    await within(worldSection).findByText("目标世界");
    fireEvent.click(within(worldSection).getByRole("button", { name: /创建停服备份/ }));
    await waitFor(() => expect(api.getOperation).toHaveBeenCalledTimes(3), { timeout: 6000 });
    expect(onNotify).not.toHaveBeenCalledWith(expect.stringContaining("失败"));
    await waitFor(() => expect(onNotify).toHaveBeenCalledWith("备份完成"));
    expect(api.listBackups).toHaveBeenCalledTimes(2); // initial + reload after true terminal
  });
});

describe("ArchivePanel 浏览器备份下载", () => {
  it.each(["continue", "cancel", "leave"])("暂停后可以继续、取消或离开存档页 %s", async action => {
    const zip = new Uint8Array(gzipSync(Buffer.from("archive")));
    const cancel = vi.fn(), close = vi.fn(), abort = vi.fn(), write = vi.fn();
    const open = vi.fn()
      .mockResolvedValueOnce({ resumable: true, total: zip.length, body: new ReadableStream({
        start(controller) { controller.enqueue(zip.slice(0, 11)); }, cancel,
      }) })
      .mockResolvedValueOnce({ resumable: true, total: zip.length, body: new ReadableStream({
        start(controller) { controller.enqueue(zip.slice(11)); controller.close(); },
      }) });
    vi.stubGlobal("isSecureContext", true);
    vi.stubGlobal("crypto", webcrypto);
    vi.stubGlobal("showSaveFilePicker", async () => ({
      name: "archive.tar.gz", getFile: async () => ({ size: 0, lastModified: 21 }),
      createWritable: async () => new WritableStream({ write, close, abort }),
    }));
    const api = Object.assign(makeApi(), { openBackupArchive: open });
    const onNotify = vi.fn();
    const view = render(<ArchivePanel api={api} meta={meta} instance={instance} onNotify={onNotify} />);
    fireEvent.click((await screen.findAllByRole("button", { name: "下载备份" }))[0]!);
    fireEvent.click(await screen.findByRole("button", { name: "暂停下载" }));
    expect(await screen.findByText(/已暂停 · 保留在当前页面/)).toBeVisible();
    expect(cancel).toHaveBeenCalledOnce();
    expect(open).toHaveBeenCalledOnce();
    expect(close).not.toHaveBeenCalled();
    expect(screen.getByText(/离开此页、刷新或取消下载/)).toBeVisible();
    if (action === "continue") {
      fireEvent.click(screen.getByRole("button", { name: "继续下载" }));
      await waitFor(() => expect(onNotify).toHaveBeenCalledWith(expect.stringContaining("备份已保存，续传复用了")));
      expect(open).toHaveBeenCalledTimes(2);
      expect(open.mock.calls[1]?.[3]).toMatchObject({ offset: 11, sha256: expect.stringMatching(/^[0-9a-f]{64}$/) });
      expect(close).toHaveBeenCalledOnce();
      expect(abort).not.toHaveBeenCalled();
      expect(Buffer.concat(write.mock.calls.map(([part]) => part)).equals(zip)).toBe(true);
    } else {
      if (action === "leave") view.unmount();
      else fireEvent.click(screen.getByRole("button", { name: "取消下载" }));
      await waitFor(() => expect(abort).toHaveBeenCalledOnce());
      expect(close).not.toHaveBeenCalled();
      expect(open).toHaveBeenCalledOnce();
      if (action === "leave") expect(onNotify).not.toHaveBeenCalled();
      else expect(onNotify).toHaveBeenCalledWith("已取消保存备份");
    }
  });
});

describe("ArchivePanel native backup save", () => {
  it("reports native resume only after a successful save", async () => {
    const postMessage = vi.fn(async () => ({ state: "saved", resumedBytes: "3145728", savedBytes: "8388608" }));
    const api = Object.assign(makeApi(), { openBackupArchive: vi.fn() });
    const onNotify = vi.fn();
    vi.stubGlobal("webkit", { messageHandlers: { saveBackupArchive: { postMessage } } });
    render(<ArchivePanel api={api} meta={meta} instance={instance} onNotify={onNotify} />);
    fireEvent.click((await screen.findAllByRole("button", { name: "下载备份" }))[0]!);
    await waitFor(() => expect(onNotify).toHaveBeenCalledWith(expect.stringMatching(/备份已保存，续传复用了 3.*MiB/)));
    expect(api.openBackupArchive).not.toHaveBeenCalled();
  });

  for (const [state, message] of [["saved", "备份已保存"], ["cancelled", "已取消保存备份"]] as const) {
    it(`shows ${state} after the native reply and never starts a browser download`, async () => {
      let reply: (result: { state: typeof state }) => void = () => {};
      const postMessage = vi.fn(() => new Promise<{ state: typeof state }>(resolve => { reply = resolve; }));
      const api = Object.assign(makeApi(), { openBackupArchive: vi.fn() });
      const onNotify = vi.fn();
      vi.stubGlobal("webkit", { messageHandlers: { saveBackupArchive: { postMessage } } });
      render(<ArchivePanel api={api} meta={meta} instance={instance} onNotify={onNotify} />);
      fireEvent.click((await screen.findAllByRole("button", { name: "下载备份" }))[0]!);
      expect(postMessage).toHaveBeenCalledExactlyOnceWith({ instanceId: instance.id, backupId: "snapshot-new-123456" });
      expect(screen.getByRole("button", { name: "正在保存备份…" })).toBeDisabled();
      expect(onNotify).not.toHaveBeenCalled();
      await act(() => reply({ state }));
      expect(onNotify).toHaveBeenCalledExactlyOnceWith(message);
      expect(api.openBackupArchive).not.toHaveBeenCalled();
    });
  }

  it("dismisses only the earlier export notice before starting the next save", async () => {
    const first = vi.fn(), second = vi.fn();
    const onNotify = vi.fn().mockReturnValueOnce(first).mockReturnValueOnce(second);
    const postMessage = vi.fn()
      .mockResolvedValueOnce({ state: "saved" })
      .mockResolvedValueOnce({ state: "cancelled" })
      .mockResolvedValueOnce({ state: "error", reason: "BACKUP_DESTINATION_EXISTS" });
    vi.stubGlobal("webkit", { messageHandlers: { saveBackupArchive: { postMessage } } });
    render(<ArchivePanel api={makeApi()} meta={meta} instance={instance} onNotify={onNotify} />);
    const save = async () => fireEvent.click((await screen.findAllByRole("button", { name: "下载备份" }))[0]!);
    await save();
    await waitFor(() => expect(onNotify).toHaveBeenCalledWith("备份已保存"));
    expect(first).not.toHaveBeenCalled();
    await save();
    expect(first).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(onNotify).toHaveBeenCalledWith("已取消保存备份"));
    expect(second).not.toHaveBeenCalled();
    await save();
    expect(await screen.findByText(/该位置已有同名文件/)).toBeVisible();
    expect(first).toHaveBeenCalledTimes(1);
    expect(second).toHaveBeenCalledTimes(1);
    expect(onNotify).toHaveBeenCalledTimes(2);
  });

  it("surfaces an existing-file error without retrying in the WebView", async () => {
    const postMessage = vi.fn().mockResolvedValue({ state: "error", reason: "BACKUP_DESTINATION_EXISTS" });
    const api = Object.assign(makeApi(), { openBackupArchive: vi.fn() });
    const onNotify = vi.fn();
    vi.stubGlobal("webkit", { messageHandlers: { saveBackupArchive: { postMessage } } });
    render(<ArchivePanel api={api} meta={meta} instance={instance} onNotify={onNotify} />);
    fireEvent.click((await screen.findAllByRole("button", { name: "下载备份" }))[0]!);
    expect(await screen.findByText("该位置已有同名文件，请换一个文件名。")).toBeVisible();
    expect(onNotify).not.toHaveBeenCalled();
    expect(api.openBackupArchive).not.toHaveBeenCalled();
  });
});


describe("ArchivePanel deletion protection", () => {
  const backup = {
    id: "guarded-fixture-123", kind: "manual", state: "ready", instanceId: instance.id, worldId: "w-current",
  } as const;

  it("shows the reason in the row and opens the read-only protection explanation", async () => {
    const protectedBackup = { ...backup, deleteProtection: { reason: "latest" } };
    const api = Object.assign(makeApi(), {
      getBackup: vi.fn().mockResolvedValue({ snapshot: protectedBackup }),
      deleteBackup: vi.fn(),
    });
    api.listBackups.mockResolvedValue({ items: [protectedBackup] });
    render(<ArchivePanel api={api} meta={meta} instance={instance} onNotify={() => {}} />);
    const explain = await screen.findByRole("button", { name: "查看保护原因" });
    expect(within(explain.closest("article")!).getByText("该世界最新的可用备份")).toBeVisible();
    fireEvent.click(explain);
    const dialog = screen.getByRole("dialog", { name: "备份删除保护" });
    expect(within(dialog).getByText(/为同一世界创建一份新备份/)).toBeVisible();
    expect(within(dialog).queryByRole("button", { name: "确认删除" })).not.toBeInTheDocument();
    expect(api.deleteBackup).not.toHaveBeenCalled();
  });

  it("keeps the dialog open and removes confirm when deletion discovers a new restore reference", async () => {
    const api = Object.assign(makeApi(), {
      getBackup: vi.fn().mockResolvedValue({ snapshot: { ...backup, deleteProtection: null } }),
      deleteBackup: vi.fn().mockRejectedValue(new ApiError({
        code: "STORAGE_SNAPSHOT_PROTECTED", status: 409, message: "受保护", details: { reason: "referenced-by-restore" },
      })),
    });
    api.listBackups.mockResolvedValueOnce({ items: [backup] }).mockResolvedValue({
      items: [{ ...backup, deleteProtection: { reason: "referenced-by-restore" } }],
    });
    render(<ArchivePanel api={api} meta={meta} instance={instance} onNotify={() => {}} />);
    fireEvent.click(await screen.findByRole("button", { name: "删除…" }));
    const confirm = within(screen.getByRole("dialog")).getByRole("button", { name: "确认删除" });
    await waitFor(() => expect(confirm).toBeEnabled());
    fireEvent.click(confirm);
    const protectedDialog = await screen.findByRole("dialog", { name: "备份删除保护" });
    expect(within(protectedDialog).getByRole("alert")).toHaveTextContent("已有恢复记录引用这份备份");
    expect(within(protectedDialog).queryByRole("button", { name: "确认删除" })).not.toBeInTheDocument();
    expect(api.deleteBackup).toHaveBeenCalledExactlyOnceWith(instance.id, backup.id);
    expect((await screen.findByRole("button", { name: "查看保护原因" })).closest("article")).toHaveTextContent("已有恢复记录引用这份备份");
  });
});

describe("ArchivePanel hot backup", () => {
  const running = { ...instance, state: "running" } as InstanceDetail;

  it("submits hot mode only when the backend enables it for this running instance", async () => {
    const api = makeApi();
    api.getInstanceStorageCapabilities.mockResolvedValueOnce({ hotBackup: true });
    render(<ArchivePanel api={api} meta={meta} instance={running} onNotify={() => {}} />);
    await screen.findByText("目标世界");
    fireEvent.click(await screen.findByRole("button", { name: "创建在线备份" }));
    expect(api.getInstanceStorageCapabilities).toHaveBeenCalledWith("inst-1");
    expect(api.createBackup).toHaveBeenCalledWith("inst-1", { worldId: "w-current", mode: "hot", kind: "manual" });
  });

  it("requires stopping a running instance when hot backup is unavailable", async () => {
    const api = makeApi();
    render(<ArchivePanel api={api} meta={meta} instance={running} onNotify={() => {}} />);
    await screen.findByText("目标世界");
    expect(screen.getByRole("button", { name: "创建停服备份" })).toBeDisabled();
    expect(api.createBackup).not.toHaveBeenCalled();
  });
});

it("keeps confirmed game saves and save plans reachable when backup APIs are disabled", async () => {
  const saveWorld = vi.fn(async () => ({ result: { saved: true } }));
  const listSchedules = vi.fn(async () => ({ items: [] }));
  const api = Object.assign(makeApi(), { saveWorld, listSchedules });
  const noBackups = { capabilities: { backups: false, actions: { save: true }, schedules: { save: true, snapshot: false } } } as unknown as Meta;
  const onNotify = vi.fn();
  render(<ArchivePanel api={api} meta={noBackups} instance={{ ...instance, state: "running" }} onNotify={onNotify} />);
  fireEvent.click(screen.getByRole("button", { name: "立即保存" }));
  await waitFor(() => expect(onNotify).toHaveBeenCalledWith("游戏已确认保存"));
  expect(saveWorld).toHaveBeenCalledWith(instance.id);
  fireEvent.click(screen.getByRole("button", { name: "定时计划" }));
  await screen.findByRole("heading", { name: "自动保存和备份" });
  expect(listSchedules).toHaveBeenCalledWith(instance.id, expect.any(AbortSignal));
  expect(api.listWorlds).not.toHaveBeenCalled();
  expect(api.listBackups).not.toHaveBeenCalled();
  expect(screen.queryByRole("button", { name: "导入备份" })).not.toBeInTheDocument();
  expect(screen.queryByRole("option", { name: "自动备份" })).not.toBeInTheDocument();
});

describe("ArchivePanel backup verify status", () => {
  it("does not run automatically; 抽样 sends bounded sample and shows pass counts only", async () => {
    const api = makeApi();
    render(<ArchivePanel api={api} meta={meta} instance={instance} onNotify={() => {}} />);
    const backupSection = (await screen.findByRole("heading", { name: "备份历史" })).closest("section")!;
    await within(backupSection).findByText("旧世界");
    expect(api.verifyBackup).not.toHaveBeenCalled();
    fireEvent.click(within(backupSection).getAllByRole("button", { name: "校验" })[0]!);
    await waitFor(() => expect(api.verifyBackup).toHaveBeenCalledWith("inst-1", "snapshot-new-123456", { sample: 20 }));
    expect(await within(backupSection).findByText(/通过（抽样）/)).toBeInTheDocument();
    expect(within(backupSection).getByText(/3\/3 个文件/)).toBeInTheDocument();
    expect(api.createBackup).not.toHaveBeenCalled();
    expect(api.restoreBackup).not.toHaveBeenCalled();
  });

  it("完整 sends sample=null and labels the result 完整", async () => {
    const api = makeApi();
    render(<ArchivePanel api={api} meta={meta} instance={instance} onNotify={() => {}} />);
    const backupSection = (await screen.findByRole("heading", { name: "备份历史" })).closest("section")!;
    fireEvent.click(within(backupSection).getByRole("radio", { name: "完整" }));
    fireEvent.click(within(backupSection).getAllByRole("button", { name: "校验" })[0]!);
    await waitFor(() => expect(api.verifyBackup).toHaveBeenCalledWith("inst-1", "snapshot-new-123456", { sample: null }));
    expect(await within(backupSection).findByText(/通过（完整）/)).toBeInTheDocument();
  });

  it("failure shows counts only, never missing/mismatch paths", async () => {
    const api = makeApi();
    api.verifyBackup.mockResolvedValueOnce({
      ok: false, checkedCount: 3, fileCount: 5, missing: ["secret-world/region/r.0.0.mca"],
      mismatches: [{ path: "secret-world/level.dat", reason: "sha256" }],
      manifestShaMatch: true, manifestHashMatch: true, dataOk: false, sample: 20,
    });
    render(<ArchivePanel api={api} meta={meta} instance={instance} onNotify={() => {}} />);
    const backupSection = (await screen.findByRole("heading", { name: "备份历史" })).closest("section")!;
    fireEvent.click(within(backupSection).getAllByRole("button", { name: "校验" })[0]!);
    expect(await within(backupSection).findByText(/未通过（抽样）/)).toBeInTheDocument();
    expect(within(backupSection).getByText(/缺失 1 \/ 不匹配 1/)).toBeInTheDocument();
    expect(within(backupSection).queryByText(/secret-world/)).not.toBeInTheDocument();
  });

  it("403/error is shown as error, never as pass", async () => {
    const api = makeApi();
    api.verifyBackup.mockRejectedValueOnce(new ApiError({ code: "FORBIDDEN", message: "需要 operate 权限", status: 403 }));
    render(<ArchivePanel api={api} meta={meta} instance={instance} onNotify={() => {}} />);
    const backupSection = (await screen.findByRole("heading", { name: "备份历史" })).closest("section")!;
    fireEvent.click(within(backupSection).getAllByRole("button", { name: "校验" })[0]!);
    expect(await within(backupSection).findByRole("alert")).toHaveTextContent(/需要操作权限/);
    expect(within(backupSection).queryByText(/通过（/)).not.toBeInTheDocument();
  });

  it("unknown response without ok is not treated as pass", async () => {
    const api = makeApi();
    api.verifyBackup.mockResolvedValueOnce({ checkedCount: 1 });
    render(<ArchivePanel api={api} meta={meta} instance={instance} onNotify={() => {}} />);
    const backupSection = (await screen.findByRole("heading", { name: "备份历史" })).closest("section")!;
    fireEvent.click(within(backupSection).getAllByRole("button", { name: "校验" })[0]!);
    expect(await within(backupSection).findByRole("alert")).toHaveTextContent(/ok 必须为布尔值/);
    expect(within(backupSection).queryByText(/通过（/)).not.toBeInTheDocument();
  });

  it("instance change discards an in-flight verify result", async () => {
    const api = makeApi();
    let resolveVerify: ((value: unknown) => void) | undefined;
    api.verifyBackup.mockReturnValueOnce(new Promise((resolve) => { resolveVerify = resolve; }));
    const { rerender } = render(<ArchivePanel api={api} meta={meta} instance={instance} onNotify={() => {}} />);
    const backupSection = (await screen.findByRole("heading", { name: "备份历史" })).closest("section")!;
    fireEvent.click(within(backupSection).getAllByRole("button", { name: "校验" })[0]!);
    await waitFor(() => expect(api.verifyBackup).toHaveBeenCalledTimes(1));
    const other = { ...instance, id: "inst-2", name: "另一个实例" } as unknown as InstanceDetail;
    rerender(<ArchivePanel api={api} meta={meta} instance={other} onNotify={() => {}} />);
    await act(async () => {
      resolveVerify?.({ ok: true, checkedCount: 3, fileCount: 3, missing: [], mismatches: [] });
      await Promise.resolve();
    });
    expect(screen.queryByText(/通过（抽样）/)).not.toBeInTheDocument();
  });
});


describe("ArchivePanel strict verify response parsing", () => {
  const valid = {
    ok: true, manifestShaMatch: true, manifestHashMatch: true, dataOk: true,
    checkedCount: 2, fileCount: 2, missing: [], mismatches: [],
  };
  const cases: Array<{ name: string; response: Record<string, unknown>; expected: RegExp; full?: boolean }> = [
    { name: "ok-only", response: { ok: true }, expected: /manifestShaMatch 必须为布尔值/ },
    { name: "missing arrays", response: { ...valid, missing: undefined }, expected: /missing 必须为数组/ },
    { name: "bad count type", response: { ...valid, checkedCount: "2" }, expected: /checkedCount 必须为非负安全整数/ },
    { name: "checked > fileCount", response: { ...valid, checkedCount: 3, fileCount: 2 }, expected: /checkedCount 不能大于 fileCount/ },
    { name: "ok true but flags false", response: { ...valid, dataOk: false }, expected: /ok=true 但 manifest\/data 检查存在 false/ },
    { name: "ok true but missing", response: { ...valid, missing: ["x"] }, expected: /ok=true 但 missing\/mismatches 非空/ },
    { name: "ok false without evidence", response: { ...valid, ok: false }, expected: /ok=false 但 manifest\/data 均通过且没有 missing\/mismatches/ },
    { name: "full count mismatch", response: { ...valid, checkedCount: 1, fileCount: 2 }, expected: /完整校验的 checkedCount 必须等于 fileCount/, full: true },
  ];
  for (const item of cases) {
    it(`rejects malformed/inconsistent response: ${item.name}`, async () => {
      const api = makeApi();
      api.verifyBackup.mockResolvedValueOnce(item.response);
      render(<ArchivePanel api={api} meta={meta} instance={instance} onNotify={() => {}} />);
      const backupSection = (await screen.findByRole("heading", { name: "备份历史" })).closest("section")!;
      if (item.full) fireEvent.click(within(backupSection).getByRole("radio", { name: "完整" }));
      fireEvent.click((await within(backupSection).findAllByRole("button", { name: "校验" }))[0]!);
      expect(await within(backupSection).findByRole("alert")).toHaveTextContent(item.expected);
      expect(within(backupSection).queryByText(/通过（/)).not.toBeInTheDocument();
    });
  }
});

describe("ArchivePanel verify generation A→B→A", () => {
  it("keeps global monotonic token: old A result cannot win after returning to A", async () => {
    const api = makeApi();
    let resolveOld: ((value: unknown) => void) | undefined;
    let resolveNew: ((value: unknown) => void) | undefined;
    api.verifyBackup
      .mockReturnValueOnce(new Promise((resolve) => { resolveOld = resolve; }))
      .mockReturnValueOnce(new Promise((resolve) => { resolveNew = resolve; }));
    const { rerender } = render(<ArchivePanel api={api} meta={meta} instance={instance} onNotify={() => {}} />);
    let backupSection = (await screen.findByRole("heading", { name: "备份历史" })).closest("section")!;
    fireEvent.click(within(backupSection).getAllByRole("button", { name: "校验" })[0]!);
    await waitFor(() => expect(api.verifyBackup).toHaveBeenCalledTimes(1));

    const other = { ...instance, id: "inst-2", name: "另一个实例" } as unknown as InstanceDetail;
    rerender(<ArchivePanel api={api} meta={meta} instance={other} onNotify={() => {}} />);
    rerender(<ArchivePanel api={api} meta={meta} instance={instance} onNotify={() => {}} />);
    backupSection = (await screen.findByRole("heading", { name: "备份历史" })).closest("section")!;
    fireEvent.click(within(backupSection).getAllByRole("button", { name: "校验" })[0]!);
    await waitFor(() => expect(api.verifyBackup).toHaveBeenCalledTimes(2));

    // 旧 A 请求晚到且是“成功”；新 A 请求是“未通过”。旧结果不得覆盖新结果。
    await act(async () => {
      resolveOld?.({ ok: true, manifestShaMatch: true, manifestHashMatch: true, dataOk: true, checkedCount: 2, fileCount: 2, missing: [], mismatches: [] });
      await Promise.resolve();
    });
    expect(within(backupSection).queryByText(/^通过（抽样）/)).not.toBeInTheDocument();
    await act(async () => {
      resolveNew?.({ ok: false, manifestShaMatch: true, manifestHashMatch: true, dataOk: false, checkedCount: 1, fileCount: 2, missing: ["hidden"], mismatches: [] });
      await Promise.resolve();
    });
    expect(await within(backupSection).findByText(/未通过（抽样）/)).toBeInTheDocument();
    expect(within(backupSection).queryByText(/^通过（抽样）/)).not.toBeInTheDocument();
  });
});

describe("ArchivePanel target and history scope", () => {
  it("selects a sole present world and requires an explicit choice among several", async () => {
    const api = makeApi();
    const first = { id: "w-first", relPath: "first", levelName: "First" };
    const second = { id: "w-second", relPath: "second", levelName: "Second" };
    vi.mocked(api.listWorlds).mockResolvedValueOnce({ items: [first, { ...second, present: false }] })
      .mockResolvedValueOnce({ items: [first, second] });
    const props = { api, meta, instance, onNotify: vi.fn() };
    const view = render(<ArchivePanel {...props} />);
    const command = await screen.findByRole("region", { name: "存档操作" });
    expect(await within(command).findByText("First")).toBeVisible();
    expect(within(command).queryByRole("radio")).toBeNull();
    expect(screen.queryByRole("radio", { name: "选择世界 second" })).toBeNull();
    expect(screen.getByRole("button", { name: "创建停服备份" })).toBeEnabled();

    view.rerender(<ArchivePanel {...props} instance={{ ...instance, id: "other-instance" }} />);
    const radio = await screen.findByRole("radio", { name: "选择世界 second" });
    expect(radio).not.toBeChecked();
    const button = screen.getByRole("button", { name: "创建停服备份" });
    expect(button).toBeDisabled();
    fireEvent.click(radio);
    fireEvent.click(button);
    expect(api.createBackup).toHaveBeenCalledExactlyOnceWith("other-instance", { worldId: "w-second", worldRelPath: "second", mode: "auto" });
  });

  it("sends both filters for later pages and ignores a delayed page after changing filters", async () => {
    const api = makeApi();
    const row = { id: "recent", worldId: "w-current", instanceId: instance.id, kind: "manual", state: "ready" };
    let resolveOld: (page: unknown) => void = () => {};
    api.listBackups.mockImplementation((_instanceId, query) => {
      if (query.cursor) return new Promise(resolve => { resolveOld = resolve; });
      if (query.category === "scheduled") return Promise.resolve({ items: [], nextCursor: null });
      return Promise.resolve({ items: [row], nextCursor: "more" });
    });
    render(<ArchivePanel api={api} meta={meta} instance={instance} onNotify={() => {}} />);
    await screen.findByRole("option", { name: "CURRENT-WORLD" });
    fireEvent.change(screen.getByLabelText("历史世界"), { target: { value: "w-current" } });
    fireEvent.change(screen.getByLabelText("备份分类"), { target: { value: "imported" } });
    fireEvent.click(await screen.findByRole("button", { name: "加载更多备份" }));
    expect(api.listBackups).toHaveBeenCalledWith(instance.id, { worldId: "w-current", category: "imported", cursor: "more" });

    fireEvent.change(screen.getByLabelText("备份分类"), { target: { value: "scheduled" } });
    expect(await screen.findByText("没有符合当前筛选条件的备份。")).toBeVisible();
    await act(() => resolveOld({ items: [{ ...row, id: "old-late", world: { levelName: "过期结果" } }], nextCursor: "another" }));
    expect(screen.queryByText("过期结果")).toBeNull();
    expect(screen.queryByRole("button", { name: "加载更多备份" })).toBeNull();
  });
});

describe("ArchivePanel restore review", () => {
  const core = { type: "paper", version: null, loader: null, loaderVersion: null };
  const world = { worldVersion: "1.21.4", gameVersion: "1.21.4", dataVersion: 4189, core };
  const recorded: RestoreReview = {
    backupId: "snapshot-new-123456",
    source: { ...world, name: "捕获时的世界", createdAtMs: 1700000000000, importedAtMs: null, sizeBytes: 1572864, fileCount: 3 },
    target: { ...world, worldId: "w-old", name: "当前目标世界", present: true, protectBeforeRestore: true },
    warnings: [], differences: [], blockers: [],
    space: { stage: { availableBytes: 1200000000, requiredBytes: 250000000 }, protection: null, shared: true, enough: true },
    mustStop: false, canRestore: true, revision: "a".repeat(64),
  };

  it("shows the source, live target, and protection and requires a fresh review after a submission conflict", async () => {
    const api = Object.assign(makeApi(), {
      reviewBackupRestore: vi.fn().mockResolvedValue({ review: recorded }),
    });
    api.restoreBackup.mockRejectedValue(new ApiError({ code: "STORAGE_RESTORE_REVIEW_CHANGED", status: 409, message: "review changed" }));
    render(<ArchivePanel api={api} meta={meta} instance={instance} onNotify={() => {}} />);
    fireEvent.click((await screen.findAllByRole("button", { name: "恢复…" }))[0]!);
    const dialog = screen.getByRole("dialog");
    const submit = within(dialog).getByRole("button", { name: "确认恢复" });
    expect(submit).toBeDisabled();
    expect(await within(dialog).findByText("捕获时的世界")).toBeVisible();
    expect(within(dialog).getByText("当前目标世界")).toBeVisible();
    expect(within(dialog).getByText("替换前自动备份")).toBeVisible();
    expect(within(dialog).getByText(/需要约.*当前可用/)).toBeVisible();
    expect(submit).toBeEnabled();
    fireEvent.click(submit);
    expect(api.restoreBackup).toHaveBeenCalledExactlyOnceWith(instance.id, recorded.backupId, recorded.revision);
    expect(await within(dialog).findByText("世界或版本已变化，请重新检查恢复方案。")).toBeVisible();
    expect(submit).toBeDisabled();
    api.reviewBackupRestore.mockResolvedValue({ review: {
      ...recorded, canRestore: false, revision: null, blockers: ["incompatible"],
      differences: [{ field: "gameVersion", kind: null, source: "1.20.4", target: "1.21.4" }],
    } });
    fireEvent.click(within(dialog).getByRole("button", { name: "重新检查" }));
    expect(await within(dialog).findByText("备份与目标版本不兼容")).toBeVisible();
    expect(within(dialog).getByRole("list", { name: "版本差异" })).toHaveTextContent("备份 1.20.4 / 目标 1.21.4");
    expect(submit).toBeDisabled();
  });

  it("discards a pending review when switching instances and preserves the new instance's recovery block", async () => {
    let resolvePrevious: (result: { review: RestoreReview }) => void = () => {};
    const api = Object.assign(makeApi(), {
      reviewBackupRestore: vi.fn().mockImplementationOnce(() => new Promise(resolve => { resolvePrevious = resolve; }))
        .mockResolvedValueOnce({ review: { ...recorded, canRestore: false, revision: null, blockers: ["pending"], source: { ...recorded.source, name: "新实例的备份" } } }),
    });
    const props = { api, meta, instance, onNotify: () => {} };
    const view = render(<ArchivePanel {...props} />);
    fireEvent.click((await screen.findAllByRole("button", { name: "恢复…" }))[0]!);
    expect(screen.getByRole("button", { name: "确认恢复" })).toBeDisabled();
    view.rerender(<ArchivePanel {...props} instance={{ ...instance, id: "inst-other" }} restoreBlocked />);
    fireEvent.click((await screen.findAllByRole("button", { name: "恢复…" }))[0]!);
    expect(await screen.findByText("新实例的备份")).toBeVisible();
    await act(() => resolvePrevious({ review: recorded }));
    expect(screen.queryByText("捕获时的世界")).toBeNull();
    expect(screen.getByText("上次恢复尚未确认")).toBeVisible();
    expect(screen.getByRole("button", { name: "确认恢复" })).toBeDisabled();
  });
});

it("retains the current backup page after an error and safely retries only the failed page", async () => {
  const api = makeApi();
  const first = { id: "a", instanceId: instance.id, world: { levelName: "第一页的世界" } };
  const next = { id: "b", instanceId: instance.id, world: { levelName: "第二页的世界" } };
  let failures = 0;
  api.listBackups.mockImplementation((_id, query) => {
    if (!query.cursor) return Promise.resolve({ items: [first], nextCursor: "next" });
    if (!failures++) return Promise.reject(new Error("分页查询失败"));
    return Promise.resolve({ items: [next], nextCursor: null });
  });
  render(<ArchivePanel api={api} meta={meta} instance={instance} onNotify={() => {}} />);
  fireEvent.click(await screen.findByRole("button", { name: "加载更多备份" }));
  expect(await screen.findByText("分页查询失败")).toBeVisible();
  expect(screen.getByText("第一页的世界")).toBeVisible();
  fireEvent.click(screen.getByRole("button", { name: "重试" }));
  expect(await screen.findByText("第二页的世界")).toBeVisible();
  expect(screen.getByText("第一页的世界")).toBeVisible();
  expect(screen.queryByRole("button", { name: "加载更多备份" })).toBeNull();
});
