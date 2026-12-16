import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { ApiClient } from "../../api/client";
import { ApiError, NetworkError } from "../../api/errors";
import { diskVerification } from "./FileProgress";
import { SpeedTrend } from "./SpeedTrend";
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
    setBandwidthPriority: vi.fn().mockResolvedValue({ ok: true }),
    reconnectTransfer: vi.fn().mockResolvedValue({ ok: true }),
    prioritizeTransfer: vi.fn().mockResolvedValue({ ok: true }),
    setGameTransferLimit: vi.fn().mockResolvedValue({}),
    setTransferLimit: vi.fn().mockResolvedValue({}), controlTransferQueue: vi.fn().mockResolvedValue({ changed: 1 }),
    getTransfers: vi.fn().mockResolvedValue(response(items)), controlTransfer: vi.fn().mockResolvedValue({ ok: true }),
    cancelOperation: vi.fn().mockResolvedValue({}), setTransferParallelism: vi.fn().mockResolvedValue({}),
  };
}
const show = (mock: ReturnType<typeof client>) => render(<TransfersPage api={mock as unknown as ApiClient} />);

function checking(checkedBytes: number): Transfer {
  const total = 128 * 1024 ** 2;
  return transfer({ state: "verifying", connections: 0, speed: 0, eta: null, bytes: total, total, pausable: false,
    verification: { checkedBytes, totalBytes: total } });
}

it("reports actual disk reads in place of 100% transfer progress, including the final comparison and a failed checksum", async () => {
  const first = checking(32 * 1024 ** 2);
  const api = client([first]);
  show(api);
  const label = "paper.jar · 文件校验进度";
  const meter = await screen.findByRole("progressbar", { name: label });
  const area = within(meter.closest("article")!);
  expect(area.getByText("正在校验")).toBeVisible();
  expect(area.getByText("已下载 128.0 MiB")).toBeVisible();
  expect(area.getByText("校验 25%")).toBeVisible();
  expect(meter).toHaveAttribute("aria-valuetext", "已读取 32.0 MiB / 128.0 MiB");
  expect(meter).toHaveAttribute("value", String(32 * 1024 ** 2));
  expect(area.queryByText(/100%|已完成|MiB\/s|约剩/)).toBeNull();
  api.getTransfers.mockResolvedValue(response([checking(128 * 1024 ** 2)]));
  await act(async () => fireEvent.click(button("刷新")));
  expect(await screen.findByText("已读完，正在比对摘要")).toBeVisible();
  expect(screen.getByRole("progressbar", { name: label })).toHaveAttribute("aria-valuetext", "已读完，正在比对摘要");
  expect(area.queryByText(/校验 100%|已完成/)).toBeNull();
  api.getTransfers.mockResolvedValue(response([{ ...first, state: "failed", errorCode: "HASH_MISMATCH" }]));
  await act(async () => fireEvent.click(button("刷新")));
  expect(await screen.findByText(/文件校验未通过/)).toBeVisible();
  expect(screen.queryByRole("progressbar", { name: label })).toBeNull();
  expect(screen.queryByText(/已读完|校验 25%/)).toBeNull();
});

it("keeps transfers visible when a timestamp is missing or beyond the date range", async () => {
  const api = client([
    { ...checking(0), createdAtMs: undefined } as unknown as Transfer,
    transfer({ id: "other", label: "server.jar", state: "failed", updatedAtMs: Number.MAX_SAFE_INTEGER }),
    transfer({ id: "valid", label: "valid.jar" }),
  ]);
  const { container } = show(api);
  expect(await screen.findByText("校验 0%")).toBeVisible();
  expect(screen.getByText("server.jar")).toBeVisible();
  expect(container.querySelectorAll("article.transfer-row time")).toHaveLength(1);
  expect(container.querySelector("time")).toHaveAttribute("datetime", new Date(100000).toISOString());
});

it("does not fabricate disk progress for older backends, other phases, groups or inconsistent counters", async () => {
  const item = checking(0);
  const totalBytes = item.total!;
  expect(diskVerification(item)).toEqual({ checkedBytes: 0, totalBytes });
  for (const change of [
    { verification: undefined }, { verification: null }, { state: "paused" }, { state: "cancelled" },
    { state: "downloading" }, { state: "succeeded" }, { state: "failed" }, { bytes: 1 },
    { total: 1 }, { pack: {} }, { libraries: {} }, { parallelProgress: [{}] },
    { total: 0, bytes: 0, verification: { totalBytes: 0, checkedBytes: 0 } },
    ...[-1, 0.2, NaN, Infinity, totalBytes + 1, "1"].map(checkedBytes => ({ verification: { totalBytes, checkedBytes } })),
  ]) expect(diskVerification({ ...item, ...change } as Transfer)).toBeUndefined();
  const api = client([{ ...item, verification: undefined }]);
  show(api);
  expect(await screen.findByText("正在校验")).toBeVisible();
  expect(screen.queryByRole("progressbar", { name: /文件校验进度/ })).toBeNull();
  expect(screen.queryByText(/已读取 |正在比对摘要/)).toBeNull();
  expect(screen.getByRole("progressbar", { name: "等待校验结果" })).not.toHaveAttribute("value");
  expect(screen.queryByText(/100%/)).toBeNull();
});

const sharing = { canConfigure: true, canControlQueue: true, limitKiBps: 4096, effectiveLimitKiBps: 2048 };
const fileA = transfer({ id: "jobA", label: "paper.jar", bandwidthPreference: { revision: 14, preferred: false } });
const fileB = transfer({ id: "jobB", kind: "runtime.library.install", instanceName: null, instanceId: null,
  label: "Temurin 21", connections: 1, bandwidthPreference: { revision: 14, preferred: false } });
const shareGroup = () => screen.getByRole("group", { name: "优先分配带宽" });

it("gives one live file preference without changing global settings or the pending queue", async () => {
  const api = client([]);
  api.getTransfers.mockResolvedValue(response([fileA, fileB], sharing));
  const list = (a = fileA, b = fileB) => api.setBandwidthPriority.mockImplementationOnce(async () => {
    api.getTransfers.mockResolvedValue(response([a, b], sharing));
    return { ok: true };
  });
  show(api);
  const group = await screen.findByRole("group", { name: "优先分配带宽" });
  const pick = (text: RegExp) => within(group).getByRole("button", { name: text });
  expect(group).toHaveTextContent("总上限 2 MiB/s");
  expect(pick(/默认均分/)).toHaveAttribute("aria-pressed", "true");
  pick(/Temurin 21/).focus();
  expect(api.setBandwidthPriority).not.toHaveBeenCalled();
  list({ ...fileA, bandwidthPreference: { revision: 15, preferred: false } },
    { ...fileB, bandwidthPreference: { revision: 15, preferred: true } });
  fireEvent.click(pick(/Temurin 21/));
  await waitFor(() => {
    expect(pick(/Temurin 21/)).toHaveAttribute("aria-pressed", "true");
    expect(pick(/Temurin 21/)).toBeEnabled();
  });
  fireEvent.click(pick(/Temurin 21/));
  expect(api.setBandwidthPriority).toHaveBeenCalledTimes(1);
  expect(api.setBandwidthPriority).toHaveBeenCalledWith("jobB", 14, true);
  list({ ...fileA, bandwidthPreference: { revision: 16, preferred: true } },
    { ...fileB, bandwidthPreference: { revision: 16, preferred: false } });
  fireEvent.click(pick(/星岛 · paper.jar/));
  await waitFor(() => {
    expect(pick(/星岛 · paper.jar/)).toHaveAttribute("aria-pressed", "true");
    expect(pick(/星岛 · paper.jar/)).toBeEnabled();
  });
  expect(api.setBandwidthPriority).toHaveBeenLastCalledWith("jobA", 15, true);
  list();
  fireEvent.click(pick(/默认均分/));
  await waitFor(() => {
    expect(pick(/默认均分/)).toHaveAttribute("aria-pressed", "true");
    expect(pick(/默认均分/)).toBeEnabled();
  });
  expect(api.setBandwidthPriority).toHaveBeenLastCalledWith("jobA", 16, false);
  expect(api.setTransferLimit).not.toHaveBeenCalled();
  expect(api.setTransferParallelism).not.toHaveBeenCalled();
  expect(api.prioritizeTransfer).not.toHaveBeenCalled();
});

it("offers a reset for the last preferred file, hiding it when concurrency or the limit ends", async () => {
  const api = client([]);
  api.getTransfers.mockResolvedValue(response([{ ...fileB, bandwidthPreference: { revision: 5, preferred: true } }], sharing));
  show(api);
  await screen.findByRole("group", { name: "优先分配带宽" });
  expect(within(shareGroup()).getByRole("button", { name: /默认均分/ })).toBeEnabled();
  api.getTransfers.mockResolvedValue(response([fileB], sharing));
  fireEvent.click(screen.getByRole("button", { name: "刷新" }));
  await waitFor(() => expect(screen.queryByRole("group", { name: "优先分配带宽" })).toBeNull());
  expect(api.setBandwidthPriority).not.toHaveBeenCalled();
});

it.each([
  response([fileA, fileB], { ...sharing, canConfigure: false }),
  response([fileA, fileB], { ...sharing, canControlQueue: false }),
  response([fileA, fileB], { ...sharing, effectiveLimitKiBps: 0 }),
  response([fileA, fileB], { ...sharing, effectiveLimitKiBps: undefined }),
  response([fileA, { ...fileB, state: "paused" }], sharing),
  response([fileA, fileA], sharing),
  response([transfer({ id: "A" }), transfer({ id: "B" })], sharing),
  response([{ ...fileA, bandwidthPreference: { revision: 0, preferred: true } }, { ...fileB, pausable: false }], sharing),
  response([{ ...fileA, bandwidthPreference: { revision: 15, preferred: true } },
    { ...fileB, bandwidthPreference: { revision: 15, preferred: true } }], sharing),
])("does not offer an invalid or unauthorized bandwidth adjustment %#", async snapshot => {
  const api = client([]);
  api.getTransfers.mockResolvedValue(snapshot);
  show(api);
  await screen.findByRole("region", { name: "当前任务" });
  expect(screen.queryByRole("group", { name: "优先分配带宽" })).toBeNull();
  expect(api.setBandwidthPriority).not.toHaveBeenCalled();
});

it("blocks competing writes until a fresh snapshot even on an ambiguous response", async () => {
  const api = client([]);
  api.getTransfers.mockResolvedValue(response([fileA, fileB], sharing));
  let reject!: (error: unknown) => void;
  api.setBandwidthPriority.mockImplementation(() => new Promise((_, fail) => { reject = fail; }));
  show(api);
  await screen.findByRole("group", { name: "优先分配带宽" });
  fireEvent.click(within(shareGroup()).getByRole("button", { name: /Temurin/ }));
  const other = within(shareGroup()).getByRole("button", { name: /paper/ });
  expect(other).toBeDisabled();
  fireEvent.click(other);
  expect(api.setBandwidthPriority).toHaveBeenCalledTimes(1);
  api.getTransfers.mockResolvedValue(response([fileA, { ...fileB, bandwidthPreference: { revision: 42, preferred: true } }], sharing));
  reject(new Error("private location"));
  await screen.findByText(/没能确认调整/);
  await waitFor(() => expect(other).toBeEnabled());
  expect(document.body.textContent).not.toContain("private location");
  expect(within(shareGroup()).getByRole("button", { name: /Temurin/ })).toHaveAttribute("aria-pressed", "true");
  expect(api.setBandwidthPriority).toHaveBeenCalledTimes(1);
});

it("keeps keyboard focus during a background read and distinguishes copies of the same file", async () => {
  const api = client([]);
  const snapshot = response([{ ...fileA, id: "copy-00000001" }, { ...fileA, id: "copy-00000002" }], sharing);
  api.getTransfers.mockResolvedValue(snapshot);
  show(api);
  const group = await screen.findByRole("group", { name: "优先分配带宽" });
  const first = within(group).getByRole("button", { name: /paper.jar · 00000001/ });
  expect(within(group).getByRole("button", { name: /paper.jar · 00000002/ })).toBeEnabled();
  let release!: (data: TransferList) => void;
  api.getTransfers.mockImplementationOnce(() => new Promise<TransferList>(resolve => { release = resolve; }));
  first.focus();
  fireEvent.click(screen.getByRole("button", { name: "刷新" }));
  expect(first).toBeEnabled();
  expect(first).toHaveFocus();
  await act(async () => { release(snapshot); });
  expect(first).toHaveFocus();
  expect(api.setBandwidthPriority).not.toHaveBeenCalled();
});

it("uses a local POST, current offer revision and disabled automatic retries", async () => {
  const request = vi.fn(async (_url: string | URL | Request, _init?: RequestInit) => { throw new Error("offline"); });
  const api = new ApiClient({ tokenProvider: () => "test", fetchImpl: request });
  await expect(api.setBandwidthPriority("job/1", 144, false)).rejects.toBeTruthy();
  expect(request).toHaveBeenCalledTimes(1);
  expect(String(request.mock.calls[0]![0])).toMatch(/\/job%2F1\/bandwidth-priority$/);
  expect(request.mock.calls[0]![1]).toMatchObject({
    method: "POST", mode: "same-origin", redirect: "error", cache: "no-store", body: '{"revision":144,"preferred":false}',
  });
});

it("jumps from an active file to the global limit without submitting any change on focus", async () => {
  const api = client([]);
  const item = transfer({ liveParallelism: { target: 2, pending: 7 } });
  api.getTransfers.mockResolvedValue(response([item], { canAdjustParallelism: true }));
  show(api);
  const info = await screen.findByRole("button", { name: /2 个连接.*调整全局下载连接/ });
  expect(info).toHaveAccessibleDescription("待分配 7 段");
  const select = screen.getByLabelText("下载连接");
  expect(select).toHaveAccessibleDescription(/按新上限分配剩余分段/);
  let frame: FrameRequestCallback | undefined;
  vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => { frame = callback; return 1; });
  fireEvent.click(info);
  act(() => frame!(10));
  expect(select).toHaveFocus();
  expect(api.setTransferParallelism).not.toHaveBeenCalled();
  api.getTransfers.mockResolvedValue(response([transfer({ connections: 2,
    liveParallelism: { target: 1, pending: 4 } })], { canAdjustParallelism: true, parallelism: 1 }));
  fireEvent.change(select, { target: { value: "1" } });
  expect(await screen.findByText(/正在降至 1 个/)).toBeVisible();
  expect(select).toHaveValue("1");
  expect(api.setTransferParallelism).toHaveBeenCalledExactlyOnceWith(1);
  expect(api.controlTransfer).not.toHaveBeenCalled();
  expect(api.cancelOperation).not.toHaveBeenCalled();
});

it("explains a real bandwidth cap while adjusting live lanes but does not surface private policy to scoped users", async () => {
  const api = client([]);
  const item = transfer({ liveParallelism: { target: 2, pending: 7 } });
  const cap = { canAdjustParallelism: true, gameLimitKiBps: 0, effectiveLimitKiBps: 2048, limitReason: "disabled" } as const;
  api.getTransfers.mockResolvedValue(response([item], cap));
  const view = show(api);
  await screen.findByText(/所有连接共享总上限/);
  view.unmount();
  api.getTransfers.mockResolvedValue(response([item], { ...cap, canConfigure: false }));
  show(api);
  await screen.findByText("paper.jar");
  expect(screen.queryByText(/共享总上限|开服限速已关闭/)).toBeNull();
});

it("shows the cap separately from active connections and never promises an idle tail will accelerate", async () => {
  const api = client([]);
  api.getTransfers.mockResolvedValue(response([
    transfer({ connections: 1, liveParallelism: { target: 4, pending: 0 } }),
    transfer({ id: "second", connections: 3, liveParallelism: { target: 4, pending: 3 } }),
  ], { canAdjustParallelism: true, parallelism: 4 }));
  show(api);
  const first = (await screen.findByRole("button", { name: /1 个连接.*调整全局/ })).closest("article")!;
  expect(first).toHaveTextContent("没有待分配的分段");
  expect(first).not.toHaveTextContent(/已加速|4 个连接/);
  expect(screen.getByText(/可用上限 4 个，待分配 3 段/)).toBeVisible();
});

it.each([
  ["older backend", {}, {}],
  ["restricted", { canAdjustParallelism: true, canConfigure: false }, {}],
  ["no partial storage", { canAdjustParallelism: true, resumable: false }, {}],
  ["downgraded", { canAdjustParallelism: true }, { fallback: "limit" }],
  ["paused", { canAdjustParallelism: true }, { state: "paused" }],
  ["invalid target", { canAdjustParallelism: true }, { liveParallelism: { target: 3, pending: 1 } }],
  ["invalid waiting count", { canAdjustParallelism: true }, { liveParallelism: { target: 2, pending: -1 } }],
  ["single whole file", { canAdjustParallelism: true }, { liveParallelism: undefined, connections: 1 }],
] as const)("does not offer live tuning for %s", async (_name, options, patch) => {
  const api = client([]);
  const item = transfer({ liveParallelism: { target: 2, pending: 1 }, ...patch } as Partial<Transfer>);
  api.getTransfers.mockResolvedValue(response([item], options));
  show(api);
  await screen.findByText("paper.jar");
  expect(screen.queryByRole("button", { name: /调整全局下载连接/ })).toBeNull();
  expect(screen.queryByText(/待分配 1 段/)).toBeNull();
});
const button = (name: string) => screen.getByRole("button", { name });
const advance = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });

it("plots real observations only and resets after a long gap, a new clock or a missing sample", () => {
  const trend = (at: number, speed: number | null) =>
    <SpeedTrend at={at} speed={speed} format={value => value + " B"} />;
  const view = render(trend(1000, 400));
  const points = () => view.container.querySelector("polyline")?.getAttribute("points")?.split(" ") ?? [];
  expect(points()).toHaveLength(1);
  view.rerender(trend(2000, 120));
  view.rerender(trend(2090, 100));
  expect(points()).toHaveLength(2);
  expect(screen.getByRole("img")).toHaveAccessibleName(/峰值 400 B/);
  for (let i = 3; i < 35; i++) view.rerender(trend(i * 1000, 250));
  expect(points()).toHaveLength(31);
  expect(screen.getByRole("img")).toHaveAccessibleName(/峰值 250 B/);
  view.rerender(trend(60000, 20));
  expect(points()).toHaveLength(1);
  view.rerender(trend(10000, 0));
  expect(screen.getByRole("img")).toHaveAccessibleName(/暂无写入/);
  view.rerender(trend(11000, null));
  expect(points()).toHaveLength(0);
  expect(screen.getByRole("img")).toHaveAccessibleName(/等待采样/);
});

it("shows a distinction between a slow source and the first speed sample", async () => {
  const view = show(client([transfer({ meter: "stalled", speed: 0, eta: null })]));
  expect(await screen.findByText("等待来源继续传输")).toBeVisible();
  expect(screen.getByText("等待数据")).toBeVisible();
  expect(screen.queryByText(/约剩/)).not.toBeInTheDocument();
  view.unmount();
  show(client([transfer({ meter: "starting", speed: 0, eta: null })]));
  expect(await screen.findByText("测速中")).toBeVisible();
  expect(screen.queryByText("等待来源继续传输")).not.toBeInTheDocument();
});

it("shows a slow range reconnect separately from retries and saved bytes, even after completion", async () => {
  const view = show(client([transfer({ slowRestarts: 1, resumedBytes: 524288, attempt: 2 })]));
  const row = within(await screen.findByRole("article"));
  expect(row.getByText("慢速分段已重连 1 次")).toBeVisible();
  expect(row.getByText("第 2 次连接")).toBeVisible();
  expect(row.getByText("断点续传 512.0 KiB")).toBeVisible();
  view.unmount();
  show(client([transfer({ state: "succeeded", slowRestarts: 1, bytes: 2 ** 23 })]));
  expect(await screen.findByText("慢速分段已重连 1 次")).toBeVisible();
  expect(screen.getByText("已完成")).toBeVisible();
});

it("does not imply a slow range when a legacy server is silent or no reconnect occurred", async () => {
  show(client([transfer({ id: "older" }), transfer({ id: "none", slowRestarts: 0 })]));
  expect(await screen.findAllByRole("article")).toHaveLength(2);
  expect(screen.queryByText(/慢速分段/)).not.toBeInTheDocument();
});

it.each(["ENOSPC", "EDQUOT", "JAVA_DISK_FULL", "DISK_SPACE_INSUFFICIENT"])("explains disk failure %s without promising a saved checkpoint", async errorCode => {
  show(client([transfer({ state: "failed", errorCode })]));
  expect(await screen.findByText(/服务器所在磁盘空间不足/)).toBeVisible();
  expect(screen.queryByText(/已保留当前进度/)).not.toBeInTheDocument();
});

it("keeps frozen progress separate from the checkpoint that finished writing on pause", async () => {
  const job = transfer({ state: "paused", pauseCheckpoint: { state: "saving" } });
  const api = client([job]);
  show(api);
  expect(await screen.findByText(/正在保存断点/)).toBeVisible();
  expect(screen.queryByText(/当前文件已保存/)).not.toBeInTheDocument();
  api.getTransfers.mockResolvedValue(response([{ ...job, pauseCheckpoint: { state: "saved", bytes: job.bytes + 28219 } }]));
  fireEvent.click(button("刷新"));
  expect(await screen.findByText("当前文件已保存 2.0 MiB")).toHaveAttribute("title", "2125371 B");
  expect(screen.getByText(/比暂停时多写入 27.6 KiB/)).toBeVisible();
  expect(screen.getByRole("progressbar")).toHaveAttribute("value", String(job.bytes));
  expect(button("继续")).toBeEnabled();
  api.getTransfers.mockResolvedValue(response([transfer({ resumedBytes: job.bytes + 28219 })]));
  fireEvent.click(button("继续"));
  await screen.findByText("正在下载");
  expect(screen.queryByText(/当前文件已保存|比暂停时多写入/)).not.toBeInTheDocument();
});

it("can show a saved first write even when paused at zero, and shows no invented progress for queued tasks", async () => {
  show(client([transfer({ state: "paused", bytes: 0, pauseCheckpoint: { state: "saved", bytes: 512 } }),
    transfer({ id: "empty", state: "paused", bytes: 0 }),
    transfer({ id: "none", state: "paused", pauseCheckpoint: { state: "unavailable" } })]));
  expect(await screen.findByText("当前文件已保存 512 B")).toBeVisible();
  expect(screen.getByText("继续后将重新排队。")).toBeVisible();
  expect(screen.getByText(/没有可用断点/)).toBeVisible();
});

it("does not assume a checkpoint from legacy capability, malformed data or another phase", async () => {
  const checkpoint = { state: "saved" as const, bytes: 512 };
  const jobs: Partial<Transfer>[] = [
    {}, { pauseCheckpoint: { ...checkpoint, bytes: 0 } }, { pauseCheckpoint: { ...checkpoint, bytes: -1 } },
    { pauseCheckpoint: { ...checkpoint, bytes: 0.7 } }, { pauseCheckpoint: { ...checkpoint, bytes: 2 ** 24 } },
    { total: null, pauseCheckpoint: checkpoint }, { pauseCheckpoint: checkpoint, fallback: "range" },
    { pauseCheckpoint: checkpoint, resumable: false }, { pauseCheckpoint: checkpoint, state: "succeeded" },
    { pauseCheckpoint: checkpoint, parallelProgress: [{ index: 1, total: 1024, bytes: 12, attempt: 1 }] },
  ];
  show(client(jobs.map((fields, i) => transfer({ id: String(i), state: "paused", ...fields }))));
  expect((await screen.findAllByText(/继续时会检查断点/)).length).toBeGreaterThan(0);
  expect(screen.queryByText(/当前文件已保存|已保留当前进度|多写入/)).not.toBeInTheDocument();
});

it("keeps seconds in short estimates", async () => {
  show(client([transfer({ speed: 2048, eta: 82 })]));
  expect(await screen.findByText("约剩 1 分钟 22 秒")).toBeVisible();
});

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
  expect(row.getByText("当前文件约剩 6 秒")).toBeVisible();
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
  const select = await screen.findByRole("combobox", { name: "下载连接" });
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

it("supports live presets and precise custom units without resubmitting or resuming a task", async () => {
  const api = client([]);
  const saved = (limitKiBps: number) => api.getTransfers.mockResolvedValue(response([], { limitKiBps }));
  saved(0);
  show(api);
  const select = await screen.findByRole("combobox", { name: "全局总限速" });
  expect(select).toHaveValue("0");
  saved(2048);
  await act(async () => fireEvent.change(select, { target: { value: "2048" } }));
  expect(api.setTransferLimit).toHaveBeenCalledExactlyOnceWith(2048);
  expect(select).toHaveValue("2048");
  fireEvent.change(select, { target: { value: "custom" } });
  const input = screen.getByRole("textbox", { name: "自定义总限速" });
  expect(input).toHaveFocus();
  for (const value of ["0", "-1", "1025", "1e4", "0.0001", "Infinity"]) {
    fireEvent.change(input, { target: { value } });
    expect(button("应用限速")).toBeDisabled();
    expect(input).toHaveAttribute("aria-invalid", "true");
  }
  fireEvent.change(input, { target: { value: "1.5" } });
  saved(1536);
  await act(async () => fireEvent.click(button("应用限速")));
  expect(api.setTransferLimit).toHaveBeenLastCalledWith(1536);
  expect(select).toHaveValue("1536");
  fireEvent.change(select, { target: { value: "custom" } });
  fireEvent.change(screen.getByRole("combobox", { name: "限速单位" }), { target: { value: "KiB/s" } });
  fireEvent.change(screen.getByRole("textbox"), { target: { value: "23" } });
  saved(23);
  await act(async () => fireEvent.click(button("应用限速")));
  expect(api.setTransferLimit).toHaveBeenLastCalledWith(23);
  expect(select).toHaveValue("23");
  saved(0);
  await act(async () => fireEvent.change(select, { target: { value: "0" } }));
  expect(api.setTransferLimit).toHaveBeenLastCalledWith(0);
  expect(api.controlTransfer).not.toHaveBeenCalled();
  expect(api.controlTransferQueue).not.toHaveBeenCalled();
});

it("only offers bulk resume for this session's batch and reconciles a lost response with one read", async () => {
  const api = client([]);
  const manual = transfer({ id: "single", state: "paused" });
  const active = transfer({ id: "active" });
  const locked = transfer({ id: "locked", pausable: false, cancellable: false });
  const options = { canControlQueue: true, canConfigure: false, limitKiBps: 256 };
  api.getTransfers.mockResolvedValue(response([manual, active, locked], options));
  show(api);
  const pause = await screen.findByRole("button", { name: "全部暂停（1）" });
  expect(button("恢复队列（0）")).toBeDisabled();
  expect(screen.queryByRole("combobox")).not.toBeInTheDocument();
  expect(screen.getByText(/全局总限速 · 256 KiB/)).toBeVisible();
  api.getTransfers.mockResolvedValue(response([manual, { ...active, state: "paused", batchPaused: true }, locked], options));
  api.controlTransferQueue.mockRejectedValueOnce(new NetworkError("lost"));
  await act(async () => fireEvent.click(pause));
  expect(api.controlTransferQueue).toHaveBeenCalledExactlyOnceWith("pause");
  expect(screen.getByText("随队列暂停")).toBeVisible();
  expect(button("全部暂停（0）")).toBeDisabled();
  api.getTransfers.mockResolvedValue(response([manual, active, locked], options));
  await act(async () => fireEvent.click(button("恢复队列（1）")));
  expect(api.controlTransferQueue).toHaveBeenLastCalledWith("resume");
  expect(api.controlTransferQueue).toHaveBeenCalledTimes(2);
  expect(api.controlTransfer).not.toHaveBeenCalled();
  expect(screen.getByText("已暂停")).toBeVisible();
  expect(screen.getByText("已恢复 1 项")).toBeVisible();
});

it("removes queue controls and private rows when the session is revoked and hides new actions on older backends", async () => {
  const api = client([transfer()]);
  show(api);
  await screen.findByRole("article");
  expect(screen.queryByLabelText("全局总限速")).not.toBeInTheDocument();
  expect(screen.queryByRole("button", { name: /全部暂停/ })).not.toBeInTheDocument();
  api.getTransfers.mockResolvedValue(response([transfer()], { limitKiBps: 1024, canControlQueue: true }));
  await act(async () => fireEvent.click(button("刷新")));
  expect(button("全部暂停（1）")).toBeEnabled();
  api.getTransfers.mockRejectedValue(new ApiError({ status: 401, code: "UNAUTHORIZED", message: "revoked" }));
  await act(async () => fireEvent.click(button("刷新")));
  expect(screen.queryByRole("article")).not.toBeInTheDocument();
  expect(screen.queryByRole("combobox")).not.toBeInTheDocument();
  expect(screen.queryByRole("button", { name: /全部暂停/ })).not.toBeInTheDocument();
});

it("does not retry lost queue writes or preference updates", async () => {
  const fetchImpl = vi.fn().mockRejectedValue(new TypeError("offline"));
  const api = new ApiClient({ fetchImpl, tokenProvider: () => "synthetic", retries: 2 });
  await expect(api.setTransferLimit(8192)).rejects.toBeInstanceOf(NetworkError);
  await expect(api.setGameTransferLimit(128)).rejects.toBeInstanceOf(NetworkError);
  await expect(api.controlTransferQueue("pause")).rejects.toBeInstanceOf(NetworkError);
  await expect(api.controlTransferQueue("resume")).rejects.toBeInstanceOf(NetworkError);
  expect(fetchImpl.mock.calls.map(([url, init]) => [url, init.method, init.body])).toEqual([
    ["/api/v1/transfers/preferences", "PUT", '{"limitKiBps":8192}'],
    ["/api/v1/transfers/preferences", "PUT", '{"gameLimitKiBps":128}'],
    ["/api/v1/transfers/pause-all", "POST", undefined],
    ["/api/v1/transfers/resume-all", "POST", undefined],
  ]);
});

it("shows the backend's effective cap and reason while keeping both configured values and the draft distinct", async () => {
  const api = client([]);
  const normal = { limitKiBps: 1024, gameLimitKiBps: 0, effectiveLimitKiBps: 1024, limitReason: "disabled" } as const;
  api.getTransfers.mockResolvedValue(response([], normal));
  show(api);
  const game = await screen.findByRole("combobox", { name: "开服限速" });
  const regular = screen.getByRole("combobox", { name: "普通限速" });
  expect(game).toHaveValue("0");
  expect(screen.getByText("开服限速已关闭")).toBeVisible();
  const idle = { ...normal, gameLimitKiBps: 512, limitReason: "idle" } as const;
  api.getTransfers.mockResolvedValue(response([], idle));
  await act(async () => fireEvent.change(game, { target: { value: "512" } }));
  expect(api.setGameTransferLimit).toHaveBeenCalledExactlyOnceWith(512);
  expect(screen.getByText("当前总上限 · 1 MiB/s")).toBeVisible();
  expect(screen.getByText(/当前后台没有正在运行的服务器/)).toBeVisible();
  fireEvent.change(game, { target: { value: "custom" } });
  const input = screen.getByRole("textbox", { name: "自定义开服限速" });
  expect(input).toHaveFocus();
  fireEvent.change(input, { target: { value: "1.5" } });
  api.getTransfers.mockResolvedValue(response([], { ...idle, effectiveLimitKiBps: 512, limitReason: "game" }));
  await act(async () => fireEvent.click(button("刷新")));
  expect(input).toHaveValue("1.5");
  expect(screen.getByText("当前总上限 · 512 KiB/s")).toBeVisible();
  expect(screen.getByText(/本机开服中，已启用开服限速/)).toBeVisible();
  api.getTransfers.mockResolvedValue(response([], { ...idle, gameLimitKiBps: 1536, limitReason: "normal" }));
  await act(async () => fireEvent.click(button("应用限速")));
  expect(api.setGameTransferLimit).toHaveBeenLastCalledWith(1536);
  expect(regular).toHaveValue("1024");
  expect(game).toHaveValue("1536");
  expect(game).toHaveFocus();
  expect(screen.getByText(/普通限速更低或相同/)).toBeVisible();
  expect(screen.getByText("当前总上限 · 1 MiB/s")).toBeVisible();
  fireEvent.change(game, { target: { value: "custom" } });
  fireEvent.keyDown(screen.getByRole("textbox"), { key: "Escape" });
  expect(game).toHaveFocus();
  api.getTransfers.mockResolvedValue(response([], normal));
  await act(async () => fireEvent.change(game, { target: { value: "0" } }));
  expect(api.setGameTransferLimit).toHaveBeenLastCalledWith(0);
  expect(api.setGameTransferLimit).toHaveBeenCalledTimes(3);
  expect(api.setTransferLimit).not.toHaveBeenCalled();
  expect(api.controlTransferQueue).not.toHaveBeenCalled();
});

it("refreshes after a lost update without overwriting game activity or leaking it across role changes", async () => {
  const api = client([]);
  const settings = { limitKiBps: 0, gameLimitKiBps: 512, effectiveLimitKiBps: 0, limitReason: "idle" } as const;
  api.getTransfers.mockResolvedValue(response([], settings));
  show(api);
  const game = await screen.findByRole("combobox", { name: "开服限速" });
  api.setGameTransferLimit.mockRejectedValueOnce(new NetworkError("offline"));
  const live = { ...settings, effectiveLimitKiBps: 512, limitReason: "game" } as const;
  api.getTransfers.mockResolvedValue(response([], live));
  await act(async () => fireEvent.change(game, { target: { value: "2048" } }));
  expect(api.setGameTransferLimit).toHaveBeenCalledExactlyOnceWith(2048);
  expect(screen.getByText(/未能确认设置/)).toBeVisible();
  expect(game).toHaveValue("512");
  expect(screen.getByText("当前总上限 · 512 KiB/s")).toBeVisible();
  api.getTransfers.mockResolvedValue(response([], { ...live, canConfigure: false }));
  await act(async () => fireEvent.click(button("刷新")));
  expect(screen.queryByText(/开服|当前总上限/)).not.toBeInTheDocument();
  expect(screen.queryByRole("combobox")).not.toBeInTheDocument();
  api.getTransfers.mockResolvedValue(response([], { limitKiBps: 256 }));
  await act(async () => fireEvent.click(button("刷新")));
  expect(screen.getByRole("combobox", { name: "全局总限速" })).toHaveValue("256");
  expect(screen.queryByLabelText("开服限速")).not.toBeInTheDocument();
});

const queued = (id: string, queuePosition?: number, fields: Partial<Transfer> = {}) =>
  transfer({ id, label: id, instanceName: id, queuePosition, state: "queued", speed: 0, bytes: 0, total: null, ...fields });
const queueData = (items: Transfer[], extra: Partial<TransferList> = {}) =>
  response(items, { canPrioritize: true, canControlQueue: true, ...extra });
const names = () => screen.getAllByRole("heading", { level: 3 }).map(node => node.textContent);

it("orders only schedulable waits by position and keeps equal-time rows stable across reversed snapshots", async () => {
  const api = client([]);
  const items = [
    queued("c", 3), queued("unknown"), queued("b", 2, { state: "waiting" }), queued("a", 1),
    queued("paused", 5, { state: "paused" }), queued("finished", 6, { state: "failed" }),
    queued("newer", 7, { state: "succeeded", updatedAtMs: 201000 }), queued("checking", 8, { state: "verifying" }),
    queued("z", 4, { state: "downloading" }), queued("d", undefined, { state: "downloading" }),
  ];
  api.getTransfers.mockResolvedValue(queueData(items));
  show(api);
  await screen.findByText("排队第 1");
  expect(names()).toEqual(["d", "z", "checking", "a", "b", "c", "unknown", "paused", "newer", "finished"]);
  expect(screen.getAllByText(/^排队第/)).toHaveLength(3);
  expect(screen.getAllByRole("button", { name: "优先下载" })).toHaveLength(2);
  expect(screen.getByText(/不会中断当前下载/)).toBeVisible();
  const before = names();
  api.getTransfers.mockResolvedValue(queueData([...items].reverse()));
  await act(async () => fireEvent.click(button("刷新")));
  expect(names()).toEqual(before);
  expect(api.prioritizeTransfer).not.toHaveBeenCalled();
});

it.each([{ canConfigure: false }, { canPrioritize: undefined }, { canControlQueue: false }])(
  "does not show or infer global order when priority is unavailable %j", async flags => {
    const api = client([]);
    api.getTransfers.mockResolvedValue(queueData([queued("b", 1), queued("a", 2)], flags));
    show(api);
    await screen.findByText("等待下载");
    expect(names()).toEqual(["a", "b"]);
    expect(screen.queryByText(/排队第|优先下载|可调度/)).toBeNull();
  },
);

it("locks priority through the acknowledgement and the new read without promoting optimistically", async () => {
  const api = client([]);
  const one = queued("one", 1), two = queued("two", 2);
  api.getTransfers.mockResolvedValue(queueData([one, two]));
  let ack!: () => void;
  let refresh!: () => void;
  api.prioritizeTransfer.mockImplementationOnce(() => new Promise(resolve => { ack = () => resolve({ ok: true }); }));
  show(api);
  const move = await screen.findByRole("button", { name: "优先下载" });
  fireEvent.click(move);
  fireEvent.click(move);
  expect(api.prioritizeTransfer).toHaveBeenCalledExactlyOnceWith("two");
  expect(move).toBeDisabled();
  expect(names()).toEqual(["one", "two"]);
  api.getTransfers.mockImplementationOnce(() => new Promise(resolve => {
    refresh = () => resolve(queueData([{ ...one, queuePosition: 2 }, { ...two, queuePosition: 1 }]));
  }));
  await act(async () => ack());
  expect(move).toBeDisabled();
  expect(names()).toEqual(["one", "two"]);
  await act(async () => refresh());
  expect(names()).toEqual(["two", "one"]);
  const first = screen.getAllByRole("article")[0]!;
  expect(first).toHaveFocus();
  expect(first).toHaveTextContent("排队第 1");
  expect(within(first).queryByRole("button", { name: "优先下载" })).toBeNull();
  expect(button("优先下载")).toBeEnabled();
  expect(api.controlTransfer).not.toHaveBeenCalled();
});

it.each([[409, "位置已变化"], [403, "没有调整队列的权限"], [404, "任务已不可用"], [503, "未能确认调整结果"]] as const)(
  "refreshes rather than replaying a priority request on %i", async (status, message) => {
    const api = client([]);
    api.getTransfers.mockResolvedValue(queueData([queued("one", 1), queued("two", 2)]));
    api.prioritizeTransfer.mockRejectedValue(new ApiError({ status, message: "/private/example", code: "ERROR" }));
    show(api);
    const move = await screen.findByRole("button", { name: "优先下载" });
    api.getTransfers.mockResolvedValue(queueData([queued("one", 1)]));
    await act(async () => fireEvent.click(move));
    expect(screen.getByText(new RegExp(message))).toBeVisible();
    expect(screen.queryByText(/private|two/)).toBeNull();
    expect(api.prioritizeTransfer).toHaveBeenCalledOnce();
    expect(api.getTransfers).toHaveBeenCalledTimes(2);
    api.getTransfers.mockResolvedValue(queueData([queued("one", 1)], { canConfigure: false }));
    await act(async () => fireEvent.click(button("刷新")));
    expect(screen.queryByText(new RegExp(message))).toBeNull();
  },
);

it("sends one empty priority POST with an encoded ID and no automatic retry", async () => {
  const fetchImpl = vi.fn().mockRejectedValue(new TypeError("lost"));
  await expect(new ApiClient({ fetchImpl, retries: 2 }).prioritizeTransfer("a/b")).rejects.toBeInstanceOf(NetworkError);
  expect(fetchImpl).toHaveBeenCalledExactlyOnceWith("/api/v1/transfers/a%2Fb/prioritize", expect.objectContaining({
    method: "POST", redirect: "error", cache: "no-store",
  }));
  expect(fetchImpl.mock.calls[0]![1].body).toBeUndefined();
});

it("lets the operator reconnect one lease without changing the queue, cap or task", async () => {
  const item = transfer({ connections: 1, reconnectRevision: 930184 });
  const api = client([item]);
  let ack!: () => void;
  api.reconnectTransfer.mockImplementationOnce(() => new Promise(resolve => { ack = () => resolve({ ok: true }); }));
  show(api);
  const button = await screen.findByRole("button", { name: "重新连接" });
  expect(screen.getByText(/每项任务限一次/)).toBeVisible();
  fireEvent.click(button);
  expect(button).toBeDisabled();
  fireEvent.click(button);
  expect(api.reconnectTransfer).toHaveBeenCalledExactlyOnceWith("job", 930184);
  expect(api.controlTransfer).not.toHaveBeenCalled();
  expect(api.cancelOperation).not.toHaveBeenCalled();
  expect(api.setTransferLimit).not.toHaveBeenCalled();
  await act(async () => { ack(); });
  expect(screen.queryByRole("button", { name: "重新连接" })).toBeNull();
  expect(screen.getByText(/已请求重连/)).toBeVisible();
  api.getTransfers.mockResolvedValue(response([{ ...item, reconnectRevision: undefined, manualRestarts: 1 }]));
  fireEvent.click(screen.getByRole("button", { name: "刷新" }));
  expect(await screen.findByText("手动重连 1 次")).toBeVisible();
  expect(screen.queryByText(/已请求重连/)).toBeNull();
});

it("hides reconnect without a current, authorized and single-file offer", async () => {
  const rows: Partial<Transfer>[] = [{ reconnectRevision: undefined }, { connections: 2 }, { pausable: false },
    { state: "paused" }, { fallback: "limit" }, { manualRestarts: 1 }, { reconnectRevision: 0 },
    { reconnectRevision: 1.5 }, { files: { completed: 1, total: 3 } }];
  const api = client(rows.map((x, i) => transfer({ id: "row-" + i, reconnectRevision: 147, connections: 1, ...x })));
  show(api);
  await screen.findAllByRole("button", { name: "取消" });
  expect(screen.queryByRole("button", { name: "重新连接" })).toBeNull();
  expect(api.reconnectTransfer).not.toHaveBeenCalled();
});

it.each([409, 403, 404])("refreshes a refused reconnect without exposing the server response (%i)", async status => {
  const api = client([transfer({ connections: 1, reconnectRevision: 332 })]);
  api.reconnectTransfer.mockRejectedValue(new ApiError({ status, code: "ERROR", message: "private URL" }));
  show(api);
  const request = await screen.findByRole("button", { name: "重新连接" });
  api.getTransfers.mockResolvedValue(response([transfer({ connections: 1 })]));
  fireEvent.click(request);
  expect(await screen.findByRole("alert")).toHaveTextContent(status === 409 ? "连接已变化" :
    status === 403 ? "请检查权限" : "没有找到可重连的任务");
  expect(screen.queryByText(/private URL/)).toBeNull();
  expect(screen.queryByRole("button", { name: "重新连接" })).toBeNull();
  expect(api.reconnectTransfer).toHaveBeenCalledOnce();
});

it("sends only the current revision and never replays reconnect after a lost ACK", async () => {
  const fetchImpl = vi.fn().mockRejectedValue(new TypeError("lost"));
  await expect(new ApiClient({ fetchImpl, retries: 3 }).reconnectTransfer("a/b", 834)).rejects.toBeInstanceOf(NetworkError);
  expect(fetchImpl).toHaveBeenCalledExactlyOnceWith("/api/v1/transfers/a%2Fb/reconnect", expect.objectContaining({
    method: "POST", body: '{"revision":834}', redirect: "error", mode: "same-origin", cache: "no-store",
  }));
});

it("records manual and automatic reconnects separately, omitting the ephemeral revision", async () => {
  show(client([transfer({ state: "succeeded", receivedBytes: 100, elapsedMs: 4010,
    reconnectRevision: 6408201, manualRestarts: 1, slowRestarts: 1 })]));
  fireEvent.click(await screen.findByRole("button", { name: "查看统计" }));
  const note = (screen.getByLabelText("可复制的统计内容") as HTMLTextAreaElement).value;
  expect(note).toContain("手动重连 1 次\n慢速分段重连 1 次");
  expect(note).not.toContain("6408201");
});

const MiB = 1024 ** 2;
const pack = { completed: 3, total: 12, verifiedBytes: 8 * MiB, receivedBytes: 10 * MiB, totalBytes: 40 * MiB };

it("distinguishes identical imports by their task suffix, never by a private path or untrusted id", async () => {
  const id = "019e4a06-eebd-7fec-8495-7e01";
  const jobs = ["b0ff352a", "9ab3434c", "../private"].map(end =>
    transfer({ id: id + end, instanceName: null, label: "Fabric 1.21.4", kind: "import.commit", pack }));
  show(client(jobs));
  const row = await screen.findByRole("article", { name: /任务尾号 b0ff352a/ });
  expect(within(row).getByText("任务尾号 b0ff352a")).toBeVisible();
  expect(screen.getByRole("article", { name: /任务尾号 9ab3434c/ })).toBeVisible();
  expect(screen.queryByText(/private|019e4a06/)).toBeNull();
});

it("distinguishes loader dependencies from the installer, a split JAR and a modpack", async () => {
  const job = transfer({ kind: "core.installer.install", phase: "loader-libraries", label: "[2 of 30] lib.jar",
    libraries: { completed: 8, total: 30, verifiedBytes: MiB * 4, receivedBytes: MiB * 7, totalBytes: MiB * 14,
      parallelFiles: 2, reusedFiles: 3, reusedBytes: MiB * 3 },
    libraryRate: { speed: 4 * MiB, meter: "active", eta: 2 } });
  const api = client([job, transfer({ id: "other" })]);
  show(api);
  const row = within((await screen.findByText(job.label!)).closest("article")!);
  expect(row.getByText("并行下载 2 个依赖")).toBeVisible();
  expect(row.getByText("已核对依赖 8 / 30")).toBeVisible();
  expect(row.getByText("依赖进度 7.0 MiB / 14.0 MiB · 50%")).toBeVisible();
  expect(row.getByText(/其中复用 3 个依赖/)).toBeVisible();
  expect(row.getByText("依赖 4.0 MiB/s")).toBeVisible();
  expect(row.getByText("依赖约剩 2 秒")).toBeVisible();
  expect(row.getByRole("progressbar", { name: "加载器依赖总进度" })).toHaveAttribute("value", String(MiB * 7));
  expect(row.getByRole("progressbar", { name: "当前文件进度" })).toHaveAttribute("value", String(MiB * 2));
  expect(row.queryByText(/Mojang|整包/)).toBeNull();
  expect(screen.getByLabelText("可见任务合计速度")).toHaveTextContent("5.0 MiB/s");
  api.getTransfers.mockResolvedValue(response([{ ...job, libraryRate: undefined, libraries: undefined }]));
  await act(async () => fireEvent.click(button("刷新")));
  expect(row.getByText("正在下载加载器依赖")).toBeVisible();
  expect(row.queryByText(/并行下载/)).toBeNull();
  expect(row.getAllByRole("progressbar")).toHaveLength(1);
});

it("does not double count range connections or treat multiple files as slices", async () => {
  const api = client([transfer({ segments: [
    { size: 4 * MiB, bytes: 2 * MiB, active: true },
    { size: 4 * MiB, bytes: 0, active: true },
  ] })]);
  show(api);
  const row = within(await screen.findByRole("article"));
  expect(row.getByText(/分段详情/)).toBeVisible();
  expect(row.queryByText(/并行下载/)).toBeNull();
  expect(screen.getByLabelText("可见任务合计速度")).toHaveTextContent("1.0 MiB/s");
  expect(row.getByRole("progressbar")).toHaveAttribute("value", String(MiB * 2));
  api.getTransfers.mockResolvedValue(response([transfer({ state: "succeeded", bytes: 8 * MiB })]));
  await act(async () => fireEvent.click(button("刷新")));
  expect(screen.queryByText(/分段详情/)).toBeNull();
});

it("shows a single pack-wide estimate across files without adding the file speed twice", async () => {
  const packRate = { speed: MiB * 2, eta: 15, meter: "active" as const };
  const job = transfer({ kind: "import.commit", pack, packRate });
  show(client([job, transfer({ id: "next" })]));
  const row = within((await screen.findAllByRole("article")).find(r => r.textContent?.includes("整包已接收"))!);
  expect(row.getByText("整包 2.0 MiB/s")).toBeVisible();
  expect(row.getByText("整包约剩 15 秒")).toBeVisible();
  expect(row.queryByText(/当前文件约剩/)).toBeNull();
  expect(screen.getByLabelText("可见任务合计速度")).toHaveTextContent("3.0 MiB/s");
});

it("does not show stale file timing when a pack stalls or its total is unknown", async () => {
  const packRate = { speed: MiB * 2, eta: 15, meter: "active" as const };
  const job = transfer({ kind: "import.commit", pack: { ...pack, totalBytes: null }, packRate });
  const api = client([job]);
  show(api);
  const row = within(await screen.findByRole("article"));
  expect(row.getByText("整包 2.0 MiB/s")).toBeVisible();
  expect(row.queryByText(/约剩/)).toBeNull();
  api.getTransfers.mockResolvedValue(response([{ ...job, packRate: { ...packRate, meter: "stalled" } }]));
  await act(async () => fireEvent.click(button("刷新")));
  expect(row.getByText("等待来源继续传输")).toBeVisible();
  expect(row.queryByText(/约剩|MiB\/s/)).toBeNull();
  expect(screen.getByLabelText("可见任务合计速度")).toHaveTextContent("等待数据");
});

it("separates verified, received and current file progress and accepts lower received bytes after a retry", async () => {
  const job = transfer({ kind: "import.commit", files: { completed: 1, total: 2 }, pack, total: 4 * MiB });
  const api = client([job]);
  show(api);
  const row = within(await screen.findByRole("article"));
  expect(row.getByText("已完成文件 3 / 12")).toBeVisible();
  expect(row.queryByText("文件 1 / 2")).toBeNull();
  expect(row.getByText("整包已接收 10.0 MiB / 40.0 MiB · 25%")).toBeVisible();
  expect(row.getByText("已校验 8.0 MiB")).toBeVisible();
  expect(row.getByText("当前文件 2.0 MiB / 4.0 MiB · 50%")).toBeVisible();
  expect(row.getByText("当前文件约剩 6 秒")).toBeVisible();
  expect(row.getByRole("progressbar", { name: "整合包接收进度" })).toHaveAttribute("value", String(10 * MiB));
  expect(row.getByRole("progressbar", { name: "当前文件进度" })).toHaveAttribute("max", String(4 * MiB));
  api.getTransfers.mockResolvedValue(response([{ ...job, bytes: MiB, attempt: 2, pack: { ...pack, receivedBytes: 9 * MiB } }]));
  await act(async () => fireEvent.click(button("刷新")));
  expect(row.getByText("整包已接收 9.0 MiB / 40.0 MiB · 22%")).toBeVisible();
  expect(row.getByText("已校验 8.0 MiB")).toBeVisible();
});

it("keeps unknown pack sizes distinct from file totals and does not invent percentage or ETA", async () => {
  show(client([transfer({ kind: "import.commit", pack: { ...pack, totalBytes: null }, total: null, eta: null })]));
  const row = within(await screen.findByRole("article"));
  expect(row.getByText("整包已接收 10.0 MiB · 总量未知")).toBeVisible();
  expect(row.getByText("当前文件 2.0 MiB")).toBeVisible();
  expect(row.queryByText(/%|约剩/)).toBeNull();
  expect(row.queryByRole("progressbar")).toBeNull();
});

it("reports verified small-file hits separately from the live rate and large-file resume", async () => {
  const hit = { ...pack, reusedFiles: 2, reusedBytes: 3 * MiB };
  const job = transfer({ kind: "import.commit", pack: hit, resumedBytes: MiB,
    packRate: { speed: 2 * MiB, eta: 15, meter: "active" } });
  show(client([job, { ...job, id: "finished", state: "succeeded", speed: 0 }]));
  expect(await screen.findAllByText("其中复用 2 个小文件 · 3.0 MiB，不计入实时下载速度")).toHaveLength(2);
  expect(screen.getByText("断点续传 1.0 MiB")).toBeVisible();
  expect(screen.getByLabelText("可见任务合计速度")).toHaveTextContent("2.0 MiB/s");
  expect(screen.getAllByText("整包进度 10.0 MiB / 40.0 MiB · 25%")).toHaveLength(2);
});

it("preserves cold download progress for absent or inconsistent hit counts", async () => {
  const cases = [{}, { reusedFiles: 1 }, { reusedFiles: 0, reusedBytes: 0 }, { reusedFiles: 4, reusedBytes: MiB },
    { reusedFiles: 1, reusedBytes: 9 * MiB }, { reusedFiles: -1, reusedBytes: MiB }];
  show(client(cases.map((fields, i) => transfer({ id: String(i), kind: "import.commit", pack: { ...pack, ...fields } }))));
  expect(await screen.findAllByText(/整包已接收/)).toHaveLength(cases.length);
  expect(screen.queryByText(/其中复用/)).toBeNull();
});

const usage = { enabled: false, available: true, files: 4, bytes: 6 * MiB,
  limitBytes: 1024 * MiB, limitFiles: 1024, retentionHours: 168 };

function cacheClient() {
  return { ...client([]), getPackCache: vi.fn().mockResolvedValue(usage),
    setPackCacheEnabled: vi.fn().mockImplementation(async enabled => ({ ...usage, enabled })),
    clearPackCache: vi.fn().mockResolvedValue({ ...usage, files: 1, bytes: MiB }) };
}
const cachePage = (api: ReturnType<typeof cacheClient>, packReuse = true) =>
  <TransfersPage api={api as unknown as ApiClient} packReuse={packReuse} />;
const cacheToggle = () => screen.getByRole("button", { name: /整合包小文件复用/ });
const check = () => screen.getByRole("checkbox", { name: "启用小文件复用" });
const click = (element: HTMLElement) => act(async () => { fireEvent.click(element); });

it("requires both the advertised capability and global configuration permission, polling only the queue", async () => {
  vi.useFakeTimers();
  const api = cacheClient();
  const view = show(api);
  await advance(0);
  expect(screen.queryByText(/整合包小文件复用/)).toBeNull();
  api.getTransfers.mockResolvedValue(response([], { canConfigure: false }));
  await advance(5000);
  view.rerender(cachePage(api));
  expect(screen.queryByText(/整合包小文件复用/)).toBeNull();
  api.getTransfers.mockResolvedValue(response([]));
  await advance(10000);
  expect(cacheToggle()).toHaveAttribute("aria-expanded", "false");
  expect(api.getPackCache).not.toHaveBeenCalled();
  await click(cacheToggle());
  await advance(15000);
  expect(api.getPackCache).toHaveBeenCalledOnce();
  expect(api.getTransfers.mock.calls.length).toBeGreaterThan(4);
  await click(button("清理小文件缓存"));
  api.getTransfers.mockResolvedValue(response([], { canConfigure: false }));
  await advance(5000);
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(screen.queryByText(/整合包小文件复用/)).toBeNull();
  expect(api.clearPackCache).not.toHaveBeenCalled();
});

it("edits reuse separately, preserving unsaved choices and custom speed across reads, collapse and clear", async () => {
  const api = cacheClient();
  api.getTransfers.mockResolvedValue(response([], { limitKiBps: 0 }));
  render(cachePage(api));
  fireEvent.change(await screen.findByLabelText("全局总限速"), { target: { value: "custom" } });
  const input = screen.getByLabelText("自定义总限速");
  fireEvent.change(input, { target: { value: "1.5" } });
  await click(cacheToggle());
  expect(screen.getByRole("region", { name: "整合包小文件复用" })).toHaveTextContent("6.0 MiB / 1.0 GiB · 4 / 1024 个文件 · 有效期 7 天");
  expect(check()).not.toBeChecked();
  expect(button("保存复用设置")).toBeDisabled();
  await click(check());
  await click(cacheToggle());
  expect(cacheToggle()).toHaveTextContent("修改未保存");
  await click(cacheToggle());
  await click(button("刷新缓存用量"));
  await click(button("刷新"));
  expect(check()).toBeChecked();
  await click(button("清理小文件缓存"));
  expect(button("取消")).toHaveFocus();
  fireEvent.keyDown(document, { key: "Escape" });
  expect(button("清理小文件缓存")).toHaveFocus();
  expect(api.clearPackCache).not.toHaveBeenCalled();
  await click(button("清理小文件缓存"));
  await click(button("确认清理"));
  expect(api.clearPackCache).toHaveBeenCalledOnce();
  expect(screen.getByText(/已执行清理/)).toBeVisible();
  expect(screen.getByText(/1 \/ 1024 个文件/)).toBeVisible();
  expect(check()).toBeChecked();
  expect(api.setPackCacheEnabled).not.toHaveBeenCalled();
  await click(button("撤销修改"));
  expect(check()).not.toBeChecked();
  await click(check());
  await click(button("保存复用设置"));
  expect(api.setPackCacheEnabled).toHaveBeenCalledExactlyOnceWith(true, expect.any(AbortSignal));
  expect(button("保存复用设置")).toBeDisabled();
  await click(check());
  await click(button("保存复用设置"));
  expect(api.setPackCacheEnabled).toHaveBeenLastCalledWith(false, expect.any(AbortSignal));
  expect(button("清理小文件缓存")).toBeEnabled();
  expect(input).toHaveValue("1.5");
  for (const method of [api.setTransferLimit, api.setGameTransferLimit, api.setTransferParallelism,
    api.controlTransferQueue, api.controlTransfer]) expect(method).not.toHaveBeenCalled();
});

it("guards unavailable, invalid and ambiguous snapshots, reconciling a lost save only by explicit refresh", async () => {
  const api = cacheClient();
  api.getPackCache.mockResolvedValueOnce({ ...usage, available: false }).mockResolvedValueOnce({ ...usage, bytes: -1 });
  render(cachePage(api));
  await click(await screen.findByRole("button", { name: /整合包小文件复用/ }));
  expect(screen.getByText(/缓存暂不可用/)).toBeVisible();
  expect(screen.queryByRole("checkbox")).toBeNull();
  await click(button("刷新缓存用量"));
  expect(screen.getByRole("alert")).toHaveTextContent(/无法读取/);
  await click(button("刷新缓存用量"));
  await click(check());
  api.setPackCacheEnabled.mockRejectedValueOnce(new NetworkError("/private/example"));
  await click(button("保存复用设置"));
  expect(screen.getByRole("alert")).toHaveTextContent(/未能确认/);
  expect(screen.queryByText(/private/)).toBeNull();
  expect(screen.queryByRole("checkbox")).toBeNull();
  api.getPackCache.mockResolvedValueOnce({ ...usage, enabled: true, bytes: 0, files: 0, retentionHours: 36, limitFiles: 20 });
  await click(button("刷新缓存用量"));
  expect(check()).toBeChecked();
  expect(screen.getByText(/0 \/ 20 个文件 · 有效期 36 小时/)).toBeVisible();
  expect(button("清理小文件缓存")).toBeDisabled();
  expect(button("保存复用设置")).toBeDisabled();
  expect(api.setPackCacheEnabled).toHaveBeenCalledOnce();
});

it("drops late reads on collapse or session change and does not carry a draft into the next account", async () => {
  const api = cacheClient();
  let finish!: () => void;
  api.getPackCache.mockImplementationOnce(() => new Promise(resolve => { finish = () => resolve({ ...usage, enabled: true }); }));
  const view = render(cachePage(api));
  await click(await screen.findByRole("button", { name: /整合包小文件复用/ }));
  await click(cacheToggle());
  expect(api.getPackCache.mock.calls[0]?.[0].aborted).toBe(true);
  await click(cacheToggle());
  await act(async () => finish());
  expect(check()).not.toBeChecked();
  await click(check());
  api.getPackCache.mockReturnValueOnce(new Promise(() => {}));
  await click(button("刷新缓存用量"));
  const next = cacheClient();
  view.rerender(cachePage(next));
  expect(api.getPackCache.mock.calls[2]?.[0].aborted).toBe(true);
  await click(await screen.findByRole("button", { name: /整合包小文件复用/ }));
  expect(check()).not.toBeChecked();
  expect(button("保存复用设置")).toBeDisabled();
});

it("sends only explicit pack cache requests with exact bodies, no credential redirects and no write retries", async () => {
  const fetchImpl = vi.fn().mockResolvedValueOnce(new Response(JSON.stringify(usage))).mockRejectedValue(new TypeError("lost"));
  const api = new ApiClient({ fetchImpl, tokenProvider: () => "synthetic", retries: 2 });
  expect(await api.getPackCache()).toEqual(usage);
  await expect(api.setPackCacheEnabled(false)).rejects.toBeInstanceOf(NetworkError);
  await expect(api.clearPackCache()).rejects.toBeInstanceOf(NetworkError);
  expect(fetchImpl.mock.calls.map(([url, init]) => [url, init.method, init.body])).toEqual([
    ["/api/v1/transfers/pack-cache", "GET", undefined],
    ["/api/v1/transfers/pack-cache", "PUT", '{"enabled":false}'],
    ["/api/v1/transfers/pack-cache/clear", "POST", '{"confirm":true}'],
  ]);
  for (const [, init] of fetchImpl.mock.calls) {
    expect(init).toMatchObject({ cache: "no-store", mode: "same-origin", redirect: "error", headers: { Authorization: "Bearer synthetic" } });
  }
});

it.each([403, 404])("blocks repeat requests after a cache endpoint reports %i", async status => {
  const api = cacheClient();
  api.getPackCache.mockRejectedValue(new ApiError({ status, code: "DENIED", message: "/private/example" }));
  render(cachePage(api));
  await click(await screen.findByRole("button", { name: /整合包小文件复用/ }));
  expect(screen.getByRole("alert")).toHaveTextContent(status === 403 ? /权限/ : /不支持/);
  expect(screen.queryByText(/private/)).toBeNull();
  expect(screen.queryByRole("button", { name: "刷新缓存用量" })).toBeNull();
  await click(cacheToggle());
  await click(cacheToggle());
  expect(api.getPackCache).toHaveBeenCalledOnce();
});

it("a slow clear does not steal focus or allow concurrent writes", async () => {
  const api = cacheClient();
  let finish!: () => void;
  api.clearPackCache.mockImplementationOnce(() => new Promise(resolve => {
    finish = () => resolve({ ...usage, bytes: 0, files: 0 });
  }));
  render(cachePage(api));
  await click(await screen.findByRole("button", { name: /整合包小文件复用/ }));
  await click(check());
  await click(button("清理小文件缓存"));
  await click(button("确认清理"));
  expect(button("正在清理…")).toBeDisabled();
  expect(button("保存复用设置")).toBeDisabled();
  expect(button("刷新缓存用量")).toBeDisabled();
  button("刷新").focus();
  await act(async () => finish());
  expect(button("刷新")).toHaveFocus();
  expect(button("清理小文件缓存")).toBeDisabled();
  expect(button("保存复用设置")).toBeEnabled();
  expect(api.clearPackCache).toHaveBeenCalledOnce();
});

function dualImport(fields: Partial<Transfer> = {}) {
  return transfer({
    kind: "import.commit", instanceName: null, label: "Fabric 1.21.4",
    bytes: MiB, total: 4 * MiB, attempt: 2, speed: MiB, eta: 3, connections: 2,
    pack: { ...pack, parallelFiles: 2, reusedFiles: 1, reusedBytes: 2 * MiB },
    packRate: { speed: 3 * MiB, eta: 10, meter: "active" }, ...fields,
  });
}

it("keeps parallel imports as one task, with both streams in pack totals and just one file in the retry meter", async () => {
  const api = client([dualImport()]);
  show(api);
  const row = within(await screen.findByRole("article"));
  expect(row.getByText("并行下载 2 个文件")).toBeVisible();
  expect(row.getByText("2 个连接")).toBeVisible();
  expect(row.getByText("已完成文件 3 / 12")).toBeVisible();
  expect(row.getByText("整包进度 10.0 MiB / 40.0 MiB · 25%")).toBeVisible();
  expect(row.getByText("已校验 8.0 MiB")).toBeVisible();
  expect(row.getByText(/其中复用 1 个小文件 · 2.0 MiB，不计入实时下载速度/)).toBeVisible();
  expect(row.getByText("整包 3.0 MiB/s")).toBeVisible();
  expect(row.getByText("整包约剩 10 秒")).toBeVisible();
  expect(screen.getByLabelText("可见任务合计速度")).toHaveTextContent("3.0 MiB/s");
  expect(screen.getByText("下载 1 项")).toBeVisible();
  const file = row.getByText("其中一个文件 1.0 MiB / 4.0 MiB · 25%");
  expect(file.parentElement).toHaveTextContent("第 2 次连接");
  expect(file.parentElement).not.toHaveTextContent(/整包|约剩|MiB\/s/);
  const whole = row.getByRole("progressbar", { name: "整合包接收进度" });
  const single = row.getByRole("progressbar", { name: "当前文件进度" });
  expect([whole, single].map(bar => [bar.getAttribute("value"), bar.getAttribute("max")]))
    .toEqual([[10 * MiB, 40 * MiB], [MiB, 4 * MiB]].map(pair => pair.map(String)));
  expect(screen.getByLabelText("下载连接")).toHaveAccessibleDescription(/单连接.*逐个下载.*双连接.*四连接.*最多同时下载 4 个小文件.*让出连接/);
});

it("shows the server's remaining retry delay and reason without scheduling a client retry", async () => {
  vi.useFakeTimers();
  const retry = (ms: number, reason: Transfer["retryReason"]) =>
    transfer({ state: "retrying", attempt: 2, retryInMs: ms, retryReason: reason });
  const api = client([retry(2100, "rate-limit")]);
  show(api);
  await advance(0);
  const row = within(screen.getByRole("article"));
  const pause = button("暂停");
  pause.focus();
  expect(screen.getByText("重连 1 项")).toBeVisible();
  expect(row.getByText("来源限制请求频率，约 3 秒后自动重试。")).toBeVisible();
  expect(row.queryByText(/MiB\/s|约剩/)).toBeNull();
  api.getTransfers.mockResolvedValue(response([retry(1000, "unavailable")]));
  await advance(1000);
  expect(row.getByText("来源暂时不可用，约 1 秒后自动重试。")).toBeVisible();
  api.getTransfers.mockResolvedValue(response([retry(80, "network")]));
  await advance(1000);
  expect(row.getByText("网络连接中断，即将自动重试。")).toBeVisible();
  api.getTransfers.mockResolvedValue(response([transfer({ attempt: 2, retryInMs: 1000, retryReason: "network" })]));
  await advance(1000);
  expect(screen.queryByText(/自动重试|重连 1 项/)).toBeNull();
  expect(pause).toHaveFocus();
  expect(api.getTransfers).toHaveBeenCalledTimes(4);
  expect(api.controlTransfer).not.toHaveBeenCalled();
  expect(api.cancelOperation).not.toHaveBeenCalled();
});

it("falls back on older or inconsistent snapshots, without exposing unknown retry fields", async () => {
  const reason = "internal-detail" as Transfer["retryReason"];
  const items = [{}, { retryInMs: 500, retryReason: reason }, { retryInMs: 0 }, { retryInMs: 61000 },
    { retryInMs: 3.5 }, { retryInMs: -1 }].map((props, index) => transfer({
      state: "retrying", retryReason: "network", id: "retry-" + index, ...props,
    }));
  show(client(items));
  expect(await screen.findAllByText("正在等待下载来源恢复，无需再次提交。")).toHaveLength(items.length);
  expect(screen.queryByText(/自动重试|internal-detail/)).toBeNull();
});

it("reconciles live snapshots, retry backoff and a return to one file without moving keyboard focus", async () => {
  vi.useFakeTimers();
  const api = client([dualImport({ pack, connections: 4 })]);
  show(api);
  await advance(0);
  const row = within(screen.getByRole("article"));
  expect(row.getByText("正在下载包内文件")).toBeVisible();
  const pause = button("暂停");
  pause.focus();
  api.getTransfers.mockResolvedValue(response([dualImport()]));
  await advance(1000);
  expect(row.getByText("并行下载 2 个文件")).toBeVisible();
  expect(pause).toHaveFocus();
  api.getTransfers.mockResolvedValue(response([dualImport({ state: "retrying", attempt: 3, bytes: 0,
    pack: { ...pack, parallelFiles: 2, receivedBytes: 9 * MiB } })]));
  await advance(1000);
  expect(row.getByText("等待重连")).toBeVisible();
  expect(row.getByText("准备第 3 次连接")).toBeVisible();
  expect(row.getByText("整包已接收 9.0 MiB / 40.0 MiB · 22%")).toBeVisible();
  expect(row.getByText("已校验 8.0 MiB")).toBeVisible();
  expect(row.queryByText(/并行|其中一个文件|个连接|MiB\/s|约剩/)).toBeNull();
  expect(screen.getByLabelText("可见任务合计速度")).toHaveTextContent("等待传输");
  api.getTransfers.mockResolvedValue(response([dualImport({ pack, connections: 1, bytes: 2 * MiB, total: 5 * MiB })]));
  await advance(1000);
  expect(row.getByText("当前文件 2.0 MiB / 5.0 MiB · 40%")).toBeVisible();
  expect(pause).toHaveFocus();
  expect(api.controlTransfer).not.toHaveBeenCalled();
  expect(api.getTransfers).toHaveBeenCalledTimes(4);
});

it("does not infer file concurrency from connections, preferences, unrelated kinds or inconsistent counts", async () => {
  const jobs = [
    dualImport({ kind: "core.install" }), dualImport({ phase: "pack-download" }),
    dualImport({ pack: undefined, files: { completed: 3, total: 12 } }),
    dualImport({ pack: { ...pack, parallelFiles: 2, completed: 11 } }),
    ...[undefined, 0, 1, 3, 4, 2.5].map(parallelFiles => dualImport({ pack: { ...pack, parallelFiles } })),
  ].map((item, index) => ({ ...item, id: String(index) }));
  const api = client([]);
  api.getTransfers.mockResolvedValue(response(jobs, { parallelism: 4, canConfigure: false }));
  show(api);
  const rows = await screen.findAllByRole("article");
  expect(rows).toHaveLength(jobs.length);
  for (const row of rows) {
    expect(row).not.toHaveTextContent(/并行|其中一个文件/);
    expect(row).toHaveTextContent("2 个连接");
  }
});

it("discards stale concurrency and speed in all inactive states, keeping the last verified amount visible", async () => {
  const states = ["queued", "waiting", "paused", "processing", "verifying", "succeeded", "failed", "cancelled"] as const;
  show(client(states.map(state => dualImport({ id: state, state, resumable: false }))));
  const rows = await screen.findAllByRole("article");
  expect(rows).toHaveLength(states.length);
  for (const row of rows) {
    expect(row).not.toHaveTextContent(/并行|其中一个文件|个连接|MiB\/s|约剩/);
    expect(row).toHaveTextContent("已校验 8.0 MiB");
    expect(row).toHaveTextContent("其中复用 1 个小文件");
  }
  expect(screen.getByLabelText("可见任务合计速度")).toHaveTextContent("等待传输");
  expect(button("继续")).toBeEnabled();
  expect(screen.getAllByText(/最近文件/)).toHaveLength(3);
});

it("waits for pack timing instead of promoting one file to the total, and respects unknown sizes and stalls", async () => {
  const api = client([dualImport({ packRate: undefined })]);
  show(api);
  const row = within(await screen.findByRole("article"));
  expect(row.queryByText(/MiB\/s|约剩/)).toBeNull();
  expect(screen.getByLabelText("可见任务合计速度")).toHaveTextContent("测速中");
  const unknown = { ...pack, totalBytes: null, parallelFiles: 2 };
  api.getTransfers.mockResolvedValue(response([dualImport({ pack: unknown })]));
  await click(button("刷新"));
  expect(row.getByText(/总量未知/)).toBeVisible();
  expect(row.getByText("整包 3.0 MiB/s")).toBeVisible();
  expect(row.queryByText(/约剩/)).toBeNull();
  expect(row.getAllByRole("progressbar")).toHaveLength(1);
  api.getTransfers.mockResolvedValue(response([dualImport({ packRate: { meter: "stalled", speed: MiB, eta: 6 } })]));
  await click(button("刷新"));
  expect(row.getByText("等待来源继续传输")).toBeVisible();
  expect(row.queryByText(/MiB\/s|约剩/)).toBeNull();
  expect(screen.getByLabelText("可见任务合计速度")).toHaveTextContent("等待数据");
});

const batch = [
  { index: 4, bytes: MiB, total: 4 * MiB, attempt: 2 },
  { index: 6, bytes: MiB / 2, total: MiB, attempt: 1 },
  { index: 5, bytes: MiB / 4, total: MiB, attempt: 1 },
  { index: 9, bytes: MiB / 4, total: MiB / 2, attempt: 1 },
];

it.each([2, 3, 4])("shows each active file and one aggregate rate at concurrency %i", async count => {
  const item = dualImport({ pack: { ...pack, parallelFiles: count },
    connections: count, parallelProgress: batch.slice(0, count) });
  const api = client([item]);
  show(api);
  const row = within(await screen.findByRole("article"));
  expect(row.getByText("并行下载 " + count + " 个文件")).toBeVisible();
  expect(row.getAllByRole("progressbar")).toHaveLength(count + 1);
  const files = within(row.getByRole("list", { name: "正在下载的文件" }));
  expect(files.getAllByRole("listitem")).toHaveLength(count);
  expect(files.getByText("第 2 次连接")).toBeVisible();
  expect(files.getByRole("progressbar", { name: "文件 4 接收进度" })).toHaveAttribute("aria-valuetext", "25% · 1.0 MiB / 4.0 MiB");
  expect(files.getByRole("progressbar", { name: "文件 6 接收进度" })).toHaveAttribute("value", String(MiB / 2));
  expect(row.getByText("整包 3.0 MiB/s")).toBeVisible();
  expect(row.queryByText(/其中一个文件/)).toBeNull();
  expect(api.controlTransfer).not.toHaveBeenCalled();
});

it("uses the dependency index, drops stopped streams and keeps the action in focus across a refill", async () => {
  vi.useFakeTimers();
  const active = dualImport({ kind: "core.installer.install", phase: "loader-libraries",
    connections: 4, libraries: { ...pack, parallelFiles: 4 }, pack: undefined,
    packRate: undefined, libraryRate: { speed: MiB, meter: "active", eta: 30 }, parallelProgress: batch });
  const api = client([active]);
  show(api);
  await advance(0);
  const row = within(screen.getByRole("article"));
  const pause = row.getByRole("button", { name: /暂停/ });
  pause.focus();
  expect(row.getByText("并行下载 4 个依赖")).toBeVisible();
  expect(row.getByRole("progressbar", { name: "依赖 9 接收进度" })).toBeVisible();
  api.getTransfers.mockResolvedValue(response([{ ...active, connections: 2, parallelProgress: batch.slice(0, 2),
    libraries: { ...pack, parallelFiles: 2 } }]));
  await advance(1000);
  expect(pause).toHaveFocus();
  expect(row.getByText("并行下载 2 个依赖")).toBeVisible();
  expect(row.queryByText(/依赖 9/)).toBeNull();
  api.getTransfers.mockResolvedValue(response([{ ...active, state: "paused" }]));
  await advance(1000);
  const paused = within(screen.getByRole("article"));
  expect(paused.getByText("已暂停")).toBeVisible();
  expect(paused.queryByRole("list", { name: "正在下载的依赖" })).toBeNull();
  expect(paused.queryByText(/并行下载/)).toBeNull();
});

it("uses the single-file fallback for missing, inconsistent or stale stream samples", async () => {
  const invalid = [
    undefined, [], batch.slice(1), [...batch, batch[0]!],
    ...[{ index: 0 }, { index: 99 }, { index: 6 }, { bytes: -1 }, { bytes: MiB + 1 },
      { total: 0 }, { total: 9 }, { attempt: 0 }, { attempt: 1 }, { bytes: 3.5 }]
      .map(change => [{ ...batch[0]!, ...change }, ...batch.slice(1)]),
    [batch[0]!, { ...batch[1]!, bytes: MiB }, ...batch.slice(2)],
  ];
  show(client(invalid.map((parallelProgress, i) => dualImport({ id: String(i), connections: 4,
    pack: { ...pack, parallelFiles: 4 }, parallelProgress }))));
  const rows = await screen.findAllByRole("article");
  expect(rows).toHaveLength(invalid.length);
  for (const row of rows) {
    expect(row).toHaveTextContent("并行下载 4 个文件");
    expect(row).toHaveTextContent("其中一个文件");
    expect(within(row).queryByRole("list")).toBeNull();
  }
});

it("counts network reads independently of offset, cache or a failed retry and ignores missing counters", async () => {
  show(client([
    transfer({ id: "older", state: "cancelled", bytes: 900, total: 1000 }),
    transfer({ id: "zero", state: "succeeded", elapsedMs: 83, receivedBytes: 0, resumedBytes: MiB }),
    transfer({ id: "bad", state: "failed", elapsedMs: -3, receivedBytes: Number.MAX_SAFE_INTEGER + 1 }),
    transfer({ id: "partial", label: "other.jar", state: "failed", receivedBytes: MiB * 6, elapsedMs: 3662000 }),
    transfer({ id: "active", receivedBytes: MiB * 3, elapsedMs: 1500 }),
  ]));
  const history = await screen.findByRole("region", { name: "最近结束" });
  expect(history).toHaveTextContent("2 项共接收 6.0 MiB，另有 2 项无统计");
  expect(within(history).getAllByRole("button", { name: "查看统计" })).toHaveLength(2);
  expect(history).toHaveTextContent("本次接收 0 B");
  expect(history).toHaveTextContent("不足 1 秒");
  expect(history).toHaveTextContent("总耗时 1 小时 1 分 2 秒");
  expect(history).not.toHaveTextContent("NaN");
  expect(within(screen.getByRole("region", { name: "当前任务" })).queryByText("查看统计")).toBeNull();
});

it("filters by displayed task, import suffix, file and instance without hiding the live queue", async () => {
  const jobs = Array.from({ length: 10 }, (_, i) => transfer({
    id: "t-" + i, label: "Thing-" + i + ".jar", instanceName: "世界 " + i, receivedBytes: 1024,
    state: i === 3 ? "failed" : "succeeded", updatedAtMs: 1000 + i,
  }));
  jobs[1] = { ...jobs[1]!, kind: "import.commit", id: "aeeb4433-abc1-7345-a442-abcdfd123456" };
  const api = client([transfer({ id: "ongoing" }), ...jobs]);
  show(api);
  const history = await screen.findByRole("region", { name: "最近结束" });
  const rows = within(history);
  const query = rows.getByRole("searchbox", { name: "搜索下载记录" });
  const result = rows.getByRole("combobox", { name: "下载结果" });
  const search = (s: string) => fireEvent.change(query, { target: { value: s } });
  expect(rows.getAllByRole("article")).toHaveLength(8);
  expect(history).toHaveTextContent("10 项共接收 10.0 KiB");
  fireEvent.click(button("显示全部 10 项"));
  expect(rows.getAllByRole("article")).toHaveLength(10);
  search("  thING-3  ");
  expect(rows.getByRole("article")).toHaveTextContent("世界 3");
  expect(history).toHaveTextContent("1 项共接收 1.0 KiB");
  search("fd123456");
  expect(rows.getByRole("article")).toHaveTextContent("世界 1");
  search("aeeb4433");
  expect(rows.queryByRole("article")).toBeNull();
  search("整合包");
  expect(rows.getByRole("article")).toHaveTextContent("Thing-1.jar");
  search("世界 7");
  fireEvent.change(result, { target: { value: "failed" } });
  expect(history).toHaveTextContent("没有符合条件的记录");
  expect(screen.getByText("正在下载")).toBeVisible();
  search("");
  expect(rows.getByRole("article")).toHaveTextContent("Thing-3.jar");
  api.getTransfers.mockResolvedValue(response([jobs[3]!]));
  await act(async () => fireEvent.click(button("刷新")));
  expect(rows.getByRole("combobox")).toHaveValue("failed");
  fireEvent.click(button("清除筛选"));
  expect(rows.queryByRole("searchbox")).toBeNull();
  expect(api.controlTransfer).not.toHaveBeenCalled();
});

it("refreshes a filtered history without retaining old values or closing an unchanged details view", async () => {
  const row = transfer({ state: "succeeded", receivedBytes: MiB, elapsedMs: 1010 });
  const api = client([row]);
  show(api);
  const link = await screen.findByRole("button", { name: "查看统计" });
  link.focus();
  fireEvent.click(link);
  expect(screen.getByRole("dialog", { name: "下载统计" })).toBeVisible();
  api.getTransfers.mockResolvedValue(response([{ ...row }]));
  await act(async () => fireEvent.click(button("刷新")));
  expect(screen.getByRole("dialog")).toBeVisible();
  fireEvent.keyDown(document, { key: "Escape" });
  expect(link).toHaveFocus();
  fireEvent.click(link);
  api.getTransfers.mockResolvedValue(response([]));
  await act(async () => fireEvent.click(button("刷新")));
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(screen.queryByText(/共接收/)).toBeNull();
});

it("copies a fixed summary without filenames, names, private identifiers or unknown errors", async () => {
  const write = vi.fn().mockResolvedValue(undefined);
  vi.stubGlobal("navigator", { clipboard: { writeText: write } });
  show(client([transfer({ state: "failed", kind: "components.install", receivedBytes: 8181, elapsedMs: 1234,
    fallback: "limit", errorCode: "PRIVATE_DATA", slowRestarts: 1, id: "private-id", label: "secret.jar" })]));
  fireEvent.click(await screen.findByRole("button", { name: "查看统计" }));
  const preview = screen.getByLabelText("可复制的统计内容");
  expect(preview).toHaveValue("方屿 · 安装组件 · 未完成\n本次接收 8181 B\n总耗时 1234 ms\n慢速分段重连 1 次\n改用单连接 · 来源限流或繁忙");
  expect(write).not.toHaveBeenCalled();
  fireEvent.click(button("复制统计"));
  await screen.findByText("已复制上方内容。");
  expect(write).toHaveBeenCalledExactlyOnceWith((preview as HTMLTextAreaElement).value);
});

it("distinguishes reassignments in a task from reconnecting a slow segment", async () => {
  show(client([transfer({ kind: "runtime.library.install", state: "succeeded", receivedBytes: MiB,
    elapsedMs: 4370, reassignedSegments: 2, slowRestarts: 1 })]));
  fireEvent.click(await screen.findByRole("button", { name: "查看统计" }));
  const text = (screen.getByLabelText("可复制的统计内容") as HTMLTextAreaElement).value;
  expect(text).toContain("本次接收 1048576 B");
  expect(text).toContain("已向空闲连接分配 2 段\n慢速分段重连 1 次");
});

it.each([
  [1_024_000, "本次少接收 24,576 B"], [1_048_576, "接收量与文件大小一致"], [1_082_576, "本次多接收 34,000 B"],
] as const)("explains measured handoffs independently of final size and retry writes (%d)", async (receivedBytes, label) => {
  show(client([transfer({ kind: "runtime.library.install", state: "succeeded", bytes: MiB, total: MiB,
    receivedBytes, elapsedMs: 4000, reassignedSegments: 2, retryWrittenBytes: 4096,
    handoffOverlapBytes: 15637, resumedBytes: 45812, label: "private-file" })]));
  fireEvent.click(await screen.findByRole("button", { name: "查看统计" }));
  const note = screen.getByRole("note", { name: "接收量说明" });
  expect(note).toHaveTextContent(label);
  expect(note).toHaveTextContent("旧连接多读了 15,637 B");
  expect(note).toHaveTextContent("不重复写入文件");
  expect(note).toHaveTextContent("从缓冲写入 4.0 KiB");
  const copy = screen.getByLabelText<HTMLTextAreaElement>("可复制的统计内容").value;
  expect(copy).toContain("本次接收 " + receivedBytes + " B");
  expect(copy).toContain("分段交接时多读 15637 B（已计入本次接收）");
  expect(copy).toContain("重试时从缓冲写入 4096 B");
  expect(copy).not.toContain("private-file");
});

it("does not infer an overlap or copy a value larger than all received bytes", async () => {
  show(client([transfer({ state: "failed", kind: "components.install", receivedBytes: 88,
    elapsedMs: 137, handoffOverlapBytes: 89, reassignedSegments: 1 })]));
  fireEvent.click(await screen.findByRole("button", { name: "查看统计" }));
  expect(screen.getByLabelText<HTMLTextAreaElement>("可复制的统计内容").value).not.toContain("多读");
  expect(screen.queryByRole("note", { name: "接收量说明" })).toBeNull();
});

it("keeps the preview selectable if clipboard access fails and omits unsupported metrics", async () => {
  vi.stubGlobal("navigator", { clipboard: { writeText: vi.fn().mockRejectedValue(new Error("private text")) } });
  show(client([transfer({ state: "cancelled", kind: "__proto__", receivedBytes: -4, elapsedMs: 7200000,
    fallback: "path" as Transfer["fallback"], slowRestarts: 0.1, reassignedSegments: -1 })]));
  fireEvent.click(await screen.findByRole("button", { name: "查看统计" }));
  expect(screen.getByLabelText("可复制的统计内容")).toHaveValue("方屿 · 下载文件 · 已取消\n总耗时 7200000 ms");
  expect(screen.getByText("2 小时")).toBeVisible();
  fireEvent.click(button("复制统计"));
  await screen.findByText(/手动复制/);
  expect(document.body).not.toHaveTextContent("private text");
});

it.each([
  [56895445, "本次多接收 15,195 B", "文件已通过校验"],
  [56880250, "接收量与文件大小一致", ""],
  [56879920, "本次少接收 330 B", "不能和接收量相加"],
  [0, "本次少接收 56,880,250 B", "不含已有的本地数据"],
] as const)("compares final size directly with measured traffic %i", async (receivedBytes, expected, explanation) => {
  show(client([transfer({ kind: "core.library.download", state: "succeeded", bytes: 56880250, total: 56880250,
    resumedBytes: 11004, receivedBytes, elapsedMs: 360 })]));
  fireEvent.click(await screen.findByRole("button", { name: "查看统计" }));
  const note = screen.getByRole("note", { name: "接收量说明" });
  expect(note).toHaveTextContent(expected);
  if (explanation) expect(note).toHaveTextContent(explanation);
  const copied = screen.getByLabelText<HTMLTextAreaElement>("可复制的统计内容").value;
  expect(copied).toContain("本次接收 " + receivedBytes + " B");
  expect(copied).not.toContain("paper.jar");
});

it("explains only measured retry writes, as part of the original transfer", async () => {
  show(client([transfer({ kind: "runtime.library.install", state: "succeeded", bytes: MiB, total: MiB,
    receivedBytes: MiB, retryWrittenBytes: 32768, resumedBytes: 1400, label: "private-name" })]));
  fireEvent.click(await screen.findByRole("button", { name: "查看统计" }));
  expect(screen.getByRole("note", { name: "接收量说明" })).toHaveTextContent("短时重试从缓冲写入 32.0 KiB");
  const copied = screen.getByLabelText<HTMLTextAreaElement>("可复制的统计内容").value;
  expect(copied).toContain("本次接收 1048576 B");
  expect(copied).toContain("重试时从缓冲写入 32768 B（已计入本次接收）");
  expect(copied).not.toContain("private-name");
});

it.each<Partial<Transfer>>([
  { kind: "import.commit" }, { kind: "core.installer.install" }, { files: { completed: 2, total: 2 } },
  { bytes: 502 }, { state: "failed" }, { state: "cancelled" }, { receivedBytes: undefined },
  { receivedBytes: 500.5 }, { total: null },
])("omits unproven single-file comparisons and impossible replay values %j", async fields => {
  show(client([transfer({ kind: "runtime.library.install", state: "succeeded", bytes: 530, total: 530, receivedBytes: 580,
    elapsedMs: 820, retryWrittenBytes: 750, ...fields })]));
  fireEvent.click(await screen.findByRole("button", { name: "查看统计" }));
  expect(screen.queryByRole("note", { name: "接收量说明" })).toBeNull();
  expect(screen.getByLabelText<HTMLTextAreaElement>("可复制的统计内容").value).not.toContain("从缓冲写入");
});

it("keeps the latest resume position distinct from reads across attempts and from a multi-file job", async () => {
  const file = transfer({ kind: "core.library.download", state: "succeeded", bytes: 8 * MiB, total: 8 * MiB,
    resumedBytes: 2 * MiB, receivedBytes: 7 * MiB, elapsedMs: 60000 });
  show(client([file, { ...file, id: "many", kind: "core.installer.install" },
    { ...file, id: "invalid", resumedBytes: 10 * MiB }, { ...file, id: "partial", bytes: MiB, state: "cancelled" }]));
  const history = await screen.findByRole("region", { name: "最近结束" });
  expect(within(history).getAllByText(/最近一次续传时已有/)).toHaveLength(1);
  const article = within(history).getByText("最近一次续传时已有 2.0 MiB").closest("article")!;
  expect(article).toHaveTextContent("本次接收 7.0 MiB");
  expect(article).toHaveTextContent("总耗时 1 分");
  fireEvent.click(within(article).getByRole("button", { name: "查看统计" }));
  expect(screen.getByLabelText("可复制的统计内容")).toHaveValue(
    "方屿 · 下载服务端核心 · 已完成\n本次接收 7340032 B\n总耗时 60000 ms\n最近一次续传时已有 2097152 B");
});
