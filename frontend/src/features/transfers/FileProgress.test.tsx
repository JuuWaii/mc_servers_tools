import { fireEvent, render, screen, within } from "@testing-library/react";
import { expect, it } from "vitest";
import { FileProgress } from "./FileProgress";
import type { Transfer } from "./types";

const parts = [
  { size: 12, bytes: 4, active: true },
  { size: 3, bytes: 3, active: false },
  { size: 5, bytes: 0, active: false },
] as const;

function progress(fields: Partial<Transfer> = {}) {
  const item: Transfer = {
    id: "file", kind: "runtime.library.install", instanceId: null, instanceName: null,
    label: "runtime.tar.gz", createdAtMs: 0, updatedAtMs: 10, phase: "download",
    bytes: 7, total: 20, state: "downloading", fallback: null, resumable: true, connections: 1,
    errorCode: null, files: null, speed: 7, eta: null, resumedBytes: 0, attempt: 1,
    pausable: true, cancellable: true, segments: [...parts], ...fields,
  };
  return <FileProgress item={item} total={20} label="文件进度" size={n => n + " B"} />;
}

it("shows file offsets in proportion and keeps one named, accessible total", () => {
  const view = render(progress());
  const meter = screen.getByRole("progressbar", { name: "文件进度" });
  expect(meter).toHaveAttribute("value", "7");
  expect(meter).toHaveAttribute("max", "20");
  const svg = view.container.querySelector("svg")!;
  expect(svg).toHaveAttribute("aria-hidden", "true");
  expect(Array.from(svg.querySelectorAll("rect"), node => [node.getAttribute("x"), node.getAttribute("width")]))
    .toEqual([["0%", "20%"], ["60%", "15%"], ["75%", "0%"]]);
  expect(screen.getByText("已写满 1 / 3")).toBeVisible();
  const disclosure = screen.getByText(/分段详情/);
  const list = screen.getByLabelText("按文件位置排列的分段");
  expect(list).not.toBeVisible();
  fireEvent.click(disclosure);
  expect(list).toBeVisible();
  const rows = within(list).getAllByRole("listitem");
  expect(rows[0]).toHaveTextContent(/传输中.*33%.*4 B \/ 12 B/);
  expect(rows[1]).toHaveTextContent(/已写满.*100%/);
  expect(rows[2]).toHaveTextContent(/等待分配.*0%/);
  view.rerender(progress({ state: "paused", connections: 0, segments: parts.map(p => ({ ...p, active: false })) }));
  expect(screen.queryByText("传输中")).toBeNull();
  expect(screen.getAllByText("已暂停")).toHaveLength(2);
  expect(list).toBeVisible();
  view.rerender(progress({ segments: [{ size: 8, bytes: 4, active: true }, { size: 4, bytes: 0, active: false }, ...parts.slice(1)] }));
  expect(screen.getByText("已写满 1 / 4")).toBeVisible();
  expect(screen.getByRole("progressbar")).toHaveAttribute("value", "7");
  expect(list).toBeVisible();
});

it("keeps the regular single progress bar with old, stale or contradictory detail", () => {
  const view = render(progress());
  const invalid: Partial<Transfer>[] = [
    { segments: undefined }, { segments: [] }, { segments: [{ size: 20, bytes: 7, active: true }] },
    { segments: [null as never, ...parts] }, { segments: Array(25).fill(parts[0]) },
    { segments: [{ size: 10, bytes: -1, active: false }, { size: 10, bytes: 8, active: false }] },
    { segments: [{ size: 6, bytes: 7, active: true }, { size: 14, bytes: 0, active: false }] },
    { segments: parts.slice(0, 2) }, { segments: [parts[0], { ...parts[1], active: true }, parts[2]], connections: 2 },
    { segments: [parts[0], parts[1], { ...parts[2], active: true }] },
    { connections: 0 }, { bytes: 8 }, { state: "paused" }, { state: "verifying" },
    { state: "retrying" }, { state: "succeeded" }, { fallback: "range" }, { resumable: false },
  ];
  for (const snapshot of invalid) {
    view.rerender(progress(snapshot));
    expect(screen.queryByText(/分段详情/)).toBeNull();
    expect(view.container.querySelector("svg")).toBeNull();
    expect(screen.getByRole("progressbar")).not.toHaveClass("sr-only");
  }
});
