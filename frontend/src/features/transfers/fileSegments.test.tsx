import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { FileProgress } from "./FileProgress";
import { LiveConnections } from "./LiveConnections";
import { intervalWrites, lastPiece, readSegments, writeSample } from "./fileSegments";
import { size } from "./transferSummary";
import type { Transfer } from "./types";

function file(patch: Partial<Transfer> = {}): Transfer {
  return { id: "job", kind: "core.library.download", instanceId: null, instanceName: null,
    label: "a.jar", createdAtMs: 3, updatedAtMs: 5000, phase: "download", state: "downloading",
    elapsedMs: 1900, bytes: 10_240, total: 24_576, resumable: true, connections: 2,
    errorCode: null, files: null, speed: 7, eta: null, resumedBytes: 0, attempt: 1, fallback: null,
    pausable: true, cancellable: true, liveParallelism: { target: 4, pending: 0 },
    segments: [
      { size: 8192, bytes: 1024, active: true },
      { size: 8192, bytes: 8192, active: false },
      { size: 8192, bytes: 1024, active: true },
    ], ...patch };
}

function advanced(patch: Partial<Transfer> = {}) {
  return file({ elapsedMs: 2900, bytes: 12_288,
    segments: [{ size: 8192, bytes: 3072, active: true }, ...file().segments!.slice(1)], ...patch });
}

function finalPiece(patch: Partial<Transfer> = {}) {
  return file({ connections: 1, bytes: 17_408,
    segments: [...file().segments!.slice(0, 2), { size: 8192, bytes: 8192, active: false }], ...patch });
}

it("identifies the one unfinished file interval by position and exact remaining size, including on read-only clients", () => {
  const adjust = vi.fn();
  const view = render(<LiveConnections item={finalPiece()} adjust={adjust} />);
  const action = screen.getByRole("button");
  expect(action).toHaveAccessibleDescription("仅剩第 1 段，还差 7.0 KiB");
  fireEvent.click(action);
  expect(adjust).toHaveBeenCalledOnce();
  view.rerender(<LiveConnections item={finalPiece({ liveParallelism: undefined })} />);
  expect(screen.getByText("仅剩第 1 段，还差 7.0 KiB")).toBeVisible();
  expect(screen.queryByRole("button")).toBeNull();
  view.rerender(<LiveConnections item={file()} adjust={adjust} />);
  expect(screen.getByText("没有待分配的分段")).toBeVisible();
  expect(screen.queryByText(/仅剩/)).toBeNull();
});

it("never implies a final active interval when a worker is waiting, a group switches files or progress disagrees", () => {
  const waiting = file({ connections: 1, segments: [
    ...file().segments!.slice(0, 2), { size: 8192, bytes: 1024, active: false }] });
  for (const row of [waiting, file(), finalPiece({ connections: 3 }), finalPiece({ bytes: 15_000 }),
    finalPiece({ liveParallelism: { pending: 1, target: 1 } }), finalPiece({ files: { completed: 1, total: 2 } }),
    finalPiece({ fallback: "network" }), finalPiece({ state: "paused" }), finalPiece({ total: null }),
    finalPiece({ kind: "import.commit" }), finalPiece({ segments: undefined })]) {
    expect(lastPiece(row)).toBeUndefined();
  }
});

function sample(item: Transfer) {
  return writeSample(item, readSegments(item, item.total!));
}

it("compares only contiguous measurements for the same single file, even across clock changes", () => {
  const start = sample(file());
  expect(intervalWrites(start, sample(advanced({ updatedAtMs: 1 })))).toEqual({ ms: 1000, deltas: [2048, undefined, 0] });
  const bad: Partial<Transfer>[] = [
    { elapsedMs: 1910 }, { elapsedMs: 5000 }, { elapsedMs: 0 }, { elapsedMs: undefined }, { elapsedMs: NaN },
    { elapsedMs: 2890.5 }, { state: "retrying" }, { state: "paused" }, { fallback: "range" }, { attempt: 2 },
    { slowRestarts: 1 }, { resumedBytes: 150 }, { id: "different" }, { createdAtMs: 7 }, { label: "b.jar" },
    { kind: "import.commit" }, { kind: "runtime.library.install" }, { phase: "other" },
    { files: { completed: 0, total: 1 } }, { bytes: 0 }, { segments: undefined }, { connections: 1 },
  ];
  for (const patch of bad) expect(intervalWrites(start, sample(advanced(patch)))).toBeUndefined();
  expect(intervalWrites(sample(file({ kind: "runtime.library.install" })),
    sample(advanced({ kind: "runtime.library.install" })))).toBeDefined();
});

it("drops every delta on a layout change or any backwards cursor, and never counts a newly assigned interval", () => {
  const start = sample(file());
  const shifted = advanced({ segments: [{ size: 8193, bytes: 3072, active: true },
    file().segments![1]!, { size: 8191, bytes: 1024, active: true }] });
  expect(intervalWrites(start, sample(shifted))).toBeUndefined();
  const backwards = advanced({ segments: [{ size: 8192, bytes: 4000, active: true },
    file().segments![1]!, { size: 8192, bytes: 96, active: true }] });
  expect(intervalWrites(start, sample(backwards))).toBeUndefined();
  const assignment = file({ segments: [{ size: 8192, bytes: 1024, active: false }, ...file().segments!.slice(1)] });
  expect(intervalWrites(sample(assignment), sample(advanced()))?.deltas).toEqual([undefined, undefined, 0]);
});

it("reports new tail assignments only when this operation provides a valid measurement", () => {
  const view = render(progress(file({ reassignedSegments: 3 })));
  fireEvent.click(screen.getByText(/分段详情/));
  expect(screen.getByText(/本次任务已向空闲连接分配 3 段/)).toBeVisible();
  for (const reassignedSegments of [undefined, 0, -1, 0.2, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1]) {
    view.rerender(progress(file({ reassignedSegments })));
    expect(screen.queryByText(/已向空闲连接分配/)).toBeNull();
  }
});

it("counts only a measured handoff within actual received traffic", () => {
  const record = { reassignedSegments: 2, receivedBytes: 13742, handoffOverlapBytes: 3502 };
  const view = render(progress(file(record)));
  fireEvent.click(screen.getByText(/分段详情/));
  expect(screen.getByTitle("3502 B")).toHaveTextContent("多读 3.4 KiB");
  for (const patch of [{ reassignedSegments: 0 }, { reassignedSegments: undefined }, { receivedBytes: undefined },
    ...[0, -1, undefined, NaN, Infinity, 5.2, 13743].map(handoffOverlapBytes => ({ handoffOverlapBytes }))]) {
    view.rerender(progress(file({ ...record, ...patch })));
    expect(screen.queryByText(/多读/)).toBeNull();
  }
});

function progress(item: Transfer) {
  return <FileProgress item={item} label="下载" total={item.total!} size={size} />;
}

it("only measures when expanded, distinguishing an observed zero from a missing sample", async () => {
  const view = render(progress(file()));
  const toggle = screen.getByText(/分段详情/);
  fireEvent.click(toggle);
  const details = toggle.closest("details")!;
  fireEvent(details, new Event("toggle"));
  expect(screen.queryByText(/本次无新增/)).toBeNull();
  view.rerender(progress(advanced()));
  await waitFor(() => expect(screen.getByText(/最近 1.0 秒/)).toBeVisible());
  const rows = screen.getAllByRole("listitem");
  expect(within(rows[0]!).getByText("2.0 KiB/s")).toBeVisible();
  expect(within(rows[1]!).queryByText(/本次无新增|\/s/)).toBeNull();
  expect(within(rows[2]!).getByText("本次无新增")).toBeVisible();
  fireEvent.click(toggle);
  fireEvent(details, new Event("toggle"));
  view.rerender(progress(advanced({ elapsedMs: 3900 })));
  fireEvent.click(toggle);
  fireEvent(details, new Event("toggle"));
  expect(screen.queryByText(/本次无新增|平均写入速度/)).toBeNull();
  view.rerender(progress(advanced({ elapsedMs: 4900 })));
  expect(screen.getAllByText("本次无新增")).toHaveLength(2);
  view.rerender(progress(advanced({ state: "retrying" })));
  view.rerender(progress(advanced({ elapsedMs: 5900 })));
  expect(screen.queryByText(/本次无新增|平均写入速度/)).toBeNull();
  expect(screen.getByLabelText("按文件位置排列的分段")).not.toBeVisible();
});

it("can focus on moving segments without renumbering or hiding the full progress bar", () => {
  const view = render(progress(file()));
  fireEvent.click(screen.getByText(/分段详情/));
  fireEvent.click(screen.getByRole("checkbox", { name: "只看传输中" }));
  const rows = screen.getAllByRole("listitem");
  expect(rows).toHaveLength(2);
  expect(rows[1]).toHaveTextContent("第 3 段");
  expect(screen.getByRole("progressbar")).toHaveAttribute("value", "10240");
  view.rerender(progress(finalPiece()));
  expect(screen.getAllByRole("listitem")).toHaveLength(1);
  expect(screen.getByText("第 1 段")).toBeVisible();
  const quiet = file().segments!.map(p => ({ ...p, active: false }));
  view.rerender(progress(file({ segments: quiet, connections: 0 })));
  expect(screen.getByText("当前没有正在传输的分段。")).toBeVisible();
  view.rerender(progress(file({ state: "paused", segments: quiet, connections: 0 })));
  expect(screen.queryByRole("checkbox")).toBeNull();
  expect(screen.getAllByRole("listitem")).toHaveLength(3);
  expect(screen.getAllByText("已暂停")).toHaveLength(2);
});
