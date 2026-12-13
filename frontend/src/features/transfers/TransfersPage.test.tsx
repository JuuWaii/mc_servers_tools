import { act, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { ApiClient } from "../../api/client";
import { ApiError, NetworkError } from "../../api/errors";
import { TransfersPage } from "./TransfersPage";
import type { Transfer, TransferList } from "./types";

function transfer(fields: Partial<Transfer> = {}): Transfer {
  return { id: "job", kind: "core.install", instanceId: "A", instanceName: "星岛", label: "paper.jar",
    createdAtMs: 100000, updatedAtMs: 101000, state: "downloading", phase: "download", errorCode: null,
    bytes: 2 ** 21, total: 2 ** 23, files: null, attempt: 1, speed: 2 ** 20, eta: 6,
    connections: 2, resumedBytes: 0, fallback: null, cancellable: true, pausable: true, resumable: true, ...fields };
}
function response(items: Transfer[], extra: Partial<TransferList> = {}): TransferList {
  return { parallelism: 2, canConfigure: true, resumable: true, items, ...extra };
}
function client(items: Transfer[]) {
  return {
    getTransfers: vi.fn().mockResolvedValue(response(items)), controlTransfer: vi.fn().mockResolvedValue({ ok: true }),
    cancelOperation: vi.fn().mockResolvedValue({}), setTransferParallelism: vi.fn().mockResolvedValue({}),
  };
}
const show = (mock: ReturnType<typeof client>) => render(<TransfersPage api={mock as unknown as ApiClient} />);
const button = (name: string) => screen.getByRole("button", { name });
const advance = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

it("distinguishes the installer and the Mojang input without labelling other downloads", async () => {
  show(client([
    transfer({ id: "one", label: "forge.jar", kind: "core.installer.install" }),
    transfer({ id: "two", label: "minecraft-server-26.3.jar", phase: "downloading", kind: "core.installer.install" }),
    transfer({ id: "three", phase: "downloading", kind: "core.install" }),
  ]));
  expect(await screen.findByText("正在下载官方安装器")).toBeVisible();
  expect(screen.getByText("正在下载 Mojang 原版服务端")).toBeVisible();
  expect(screen.getByText("正在下载")).toBeVisible();
});

it("shows measured rate, ETA, file count, fallback and byte progress separately", async () => {
  show(client([transfer({ kind: "import.commit", instanceName: null, label: null, attempt: 3,
    files: { completed: 5, total: 11 }, fallback: "limit", connections: 1 })]));
  const row = within(await screen.findByRole("article"));
  expect(row.getByText("文件 5 / 11")).toBeVisible();
  expect(row.getByText("当前文件 2.0 MiB / 8.0 MiB · 25%")).toBeVisible();
  expect(row.getByText("1.0 MiB/s")).toBeVisible();
  expect(row.getByText("约剩 6 秒")).toBeVisible();
  expect(row.getByText(/来源限流/)).toBeVisible();
  expect(row.getByRole("progressbar")).toHaveAttribute("value", String(2 ** 21));
});

it("polls only while visible and rejoins on remount without new writes or fake totals", async () => {
  vi.useFakeTimers();
  const hidden = vi.spyOn(document, "hidden", "get").mockReturnValue(false);
  const api = client([transfer({ total: null, eta: null, speed: 0 })]);
  const first = show(api);
  await advance(0);
  expect(screen.queryByRole("progressbar")).not.toBeInTheDocument();
  expect(screen.queryByText(/%|约剩/)).not.toBeInTheDocument();
  hidden.mockReturnValue(true);
  fireEvent(document, new Event("visibilitychange"));
  await advance(90000);
  expect(api.getTransfers).toHaveBeenCalledTimes(1);
  hidden.mockReturnValue(false);
  fireEvent(document, new Event("visibilitychange"));
  await advance(1000);
  expect(api.getTransfers).toHaveBeenCalledTimes(3);
  first.unmount();
  expect(api.getTransfers.mock.calls[2]?.[0].aborted).toBe(true);
  show(api);
  await advance(0);
  expect(screen.getByText("paper.jar")).toBeVisible();
  expect(api.controlTransfer).not.toHaveBeenCalled();
});

it("keeps the original task on lost pause acknowledgement and confirms cancellation explicitly", async () => {
  const api = client([transfer()]);
  show(api);
  await screen.findByRole("article");
  api.getTransfers.mockResolvedValue(response([transfer({ state: "paused", resumable: false })]));
  api.controlTransfer.mockRejectedValueOnce(new NetworkError("offline"));
  fireEvent.click(button("暂停"));
  expect(await screen.findByText("继续时将重新下载当前文件。")).toBeVisible();
  expect(api.controlTransfer).toHaveBeenCalledExactlyOnceWith("job", "pause");
  api.getTransfers.mockResolvedValue(response([transfer()]));
  fireEvent.click(button("继续"));
  await screen.findByText("正在下载");
  expect(api.controlTransfer).toHaveBeenLastCalledWith("job", "resume");
  fireEvent.click(button("取消"));
  fireEvent.click(button("返回"));
  expect(api.cancelOperation).not.toHaveBeenCalled();
  fireEvent.click(button("取消"));
  api.getTransfers.mockResolvedValue(response([transfer({ state: "cancelled" })]));
  fireEvent.click(button("确认取消"));
  expect(await screen.findByText("已取消")).toBeVisible();
  expect(api.cancelOperation).toHaveBeenCalledExactlyOnceWith("job");
  expect(screen.queryByText("暂停")).not.toBeInTheDocument();
});

it("respects read-only and commit barriers and distinguishes processing from completed downloads", async () => {
  const api = client([]);
  api.getTransfers.mockResolvedValue(response([
    transfer({ state: "processing", kind: "core.installer.install", phase: "installing", pausable: false, cancellable: false }),
    transfer({ id: "failed", state: "failed", errorCode: "HASH_MISMATCH" }),
  ], { canConfigure: false }));
  show(api);
  expect(await screen.findByText("安装器正在准备依赖")).toBeVisible();
  expect(screen.getByText(/文件校验未通过/)).toBeVisible();
  expect(screen.queryByRole("combobox")).not.toBeInTheDocument();
  expect(screen.queryByRole("button", { name: /暂停|继续|取消/ })).not.toBeInTheDocument();
  expect(screen.queryByRole("progressbar")).not.toBeInTheDocument();
});

it("changes one preference without resubmitting downloads; re-reads the saved value", async () => {
  const api = client([]);
  show(api);
  const select = await screen.findByRole("combobox", { name: "每个大文件" });
  expect(select).toHaveValue("2");
  api.getTransfers.mockResolvedValue(response([], { parallelism: 4 }));
  await act(async () => fireEvent.change(select, { target: { value: "4" } }));
  expect(api.setTransferParallelism).toHaveBeenCalledExactlyOnceWith(4);
  expect(select).toHaveValue("4");
  expect(api.controlTransfer).not.toHaveBeenCalled();
});

it("a previous backend cannot populate the new session or an unsupported page", async () => {
  const old = client([]);
  const next = client([]);
  let finish!: (value: TransferList) => void;
  old.getTransfers.mockReturnValue(new Promise<TransferList>(resolve => { finish = resolve; }));
  next.getTransfers.mockRejectedValue(new ApiError({ status: 404, code: "NOT_FOUND", message: "missing" }));
  const view = show(old);
  view.rerender(<TransfersPage api={next as unknown as ApiClient} />);
  await screen.findByText(/当前后台不支持/);
  await act(async () => finish(response([transfer()])));
  expect(screen.queryByText("paper.jar")).not.toBeInTheDocument();
});

it("uses authenticated same-origin reads, escapes IDs and never retries a lost write", async () => {
  const fetchImpl = vi.fn().mockResolvedValueOnce(new Response(JSON.stringify(response([])))).mockRejectedValue(new TypeError("offline"));
  const api = new ApiClient({ fetchImpl, tokenProvider: () => "synthetic", retries: 2 });
  await api.getTransfers();
  expect(fetchImpl.mock.calls[0]?.[0]).toBe("/api/v1/transfers");
  expect(fetchImpl.mock.calls[0]?.[1].headers.Authorization).toBe("Bearer synthetic");
  await expect(api.controlTransfer("a/b", "pause")).rejects.toBeInstanceOf(NetworkError);
  expect(fetchImpl.mock.calls[1]?.[0]).toBe("/api/v1/transfers/a%2Fb/pause");
  await expect(api.setTransferParallelism(1)).rejects.toBeInstanceOf(NetworkError);
  expect(fetchImpl).toHaveBeenCalledTimes(3);
});
