import { act, fireEvent, render, screen, within } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { largestDrop, speedSummary } from "./speedSamples";
import { SpeedTrend } from "./SpeedTrend";
import { TransfersPage } from "./TransfersPage";
import { ApiClient } from "../../api/client";
import type { Transfer, TransferList } from "./types";

const trend = (at: number, speed: number | null, capKiBps?: number, files = 1, running = true) =>
  <SpeedTrend at={at} speed={speed} format={n => n + " B"} running={running} files={files} capKiBps={capKiBps} />;
const click = (name: string) => fireEvent.click(screen.getByRole("button", { name }));
const open = () => click("回看 30 秒");
const slider = () => screen.getByRole("slider", { name: "选择下载速度采样点" });
const read = () => slider().getAttribute("aria-valuetext");
const press = (key: string) => fireEvent.keyDown(slider(), { key });

describe("download speed review", () => {
  it("keeps an immutable view as new observations arrive and refreshes on request", () => {
    const ui = render(trend(1000, 10, 2048));
    ui.rerender(trend(2100, 30, 1024, 2));
    ui.rerender(trend(3200, 20, 0));
    open();
    expect(read()).toContain("20 B/s，1 个下载任务，总上限 不限速");
    press("Home");
    expect(read()).toContain("10 B/s，1 个下载任务，总上限 2 MiB/s");
    press("ArrowRight");
    expect(read()).toContain("30 B/s，2 个下载任务，总上限 1 MiB/s");
    const past = read();
    for (let i = 4; i < 50; i++) ui.rerender(trend(i * 1000, 50));
    expect(read()).toBe(past);
    expect(slider()).toHaveAttribute("aria-valuemax", "3");
    click("后一点");
    expect(slider()).toHaveAttribute("aria-valuenow", "3");
    click("峰值 30 B/s");
    expect(read()).toBe(past);
    click("查看最新采样");
    expect(slider()).toHaveAttribute("aria-valuemax", "31");
    expect(slider()).toHaveAttribute("aria-valuenow", "31");
    expect(read()).toContain("50 B/s");
    expect(screen.queryByText("当时总上限")).toBeNull();
    press("ArrowLeft"); expect(slider()).toHaveAttribute("aria-valuenow", "30");
    press("End"); expect(slider()).toHaveAttribute("aria-valuenow", "31");
  });

  it("marks observed limit changes and identifies their policy without guessing between samples", () => {
    const sample = (at: number, limit: number, why: TransferList["limitReason"]) =>
      <SpeedTrend at={at} speed={1024} format={String} capKiBps={limit} limitReason={why} />;
    const ui = render(sample(1000, 4096, "disabled"));
    ui.rerender(sample(2000, 1024, "game"));
    ui.rerender(sample(3000, 512, "daily"));
    ui.rerender(sample(4200, 512, "daily"));
    open();
    click("定位上限变化（2）");
    expect(slider()).toHaveAttribute("aria-valuenow", "2");
    expect(read()).toContain("1 MiB/s，开服限速");
    click("定位上限变化（2）");
    expect(slider()).toHaveAttribute("aria-valuenow", "3");
    expect(read()).toContain("512 KiB/s，时段限速");
    press("Home");
    expect(read()).toContain("4 MiB/s，普通限速");
  });

  it("preserves the last observations while a changed cap resets the meter, without joining the gap", () => {
    const ui = render(trend(1000, 400, 2048));
    ui.rerender(trend(2000, 380, 2048));
    ui.rerender(trend(2150, null, 1024));
    ui.rerender(trend(3350, null, 1024));
    ui.rerender(trend(5050, 190, 1024));
    ui.rerender(trend(6110, 195, 1024));
    expect(ui.container.querySelectorAll("polyline")).toHaveLength(2);
    open();
    expect(slider()).toHaveAttribute("aria-valuemax", "4");
    expect(slider().querySelectorAll("polyline")).toHaveLength(2);
    click("定位上限变化（1）");
    expect(read()).toContain("190 B/s");
    press("ArrowLeft");
    expect(read()).toContain("380 B/s");
    click("关闭");
    ui.rerender(trend(12500, null, 512));
    expect(screen.getByText("回看 30 秒")).toBeDisabled();
  });

  it("keeps the old snapshot open when the download pauses, and starts fresh on resume", () => {
    const ui = render(trend(1000, 10));
    ui.rerender(trend(2000, 0));
    open();
    expect(read()).toContain("0 B/s");
    ui.rerender(trend(3000, null, undefined, 0, false));
    expect(read()).toContain("0 B/s");
    expect(screen.getByText("查看最新采样")).toBeDisabled();
    click("关闭");
    click("回看上次速度");
    expect(slider()).toHaveAttribute("aria-valuemax", "2");
    click("前一点");
    expect(read()).toContain("10 B/s");
    click("关闭");
    ui.rerender(trend(3500, 80));
    open();
    expect(slider()).toHaveAttribute("aria-valuemax", "1");
    expect(screen.getByText("单点采样")).toBeVisible();
    expect(screen.getByText("前一点")).toBeDisabled();
    expect(screen.getByText("后一点")).toBeDisabled();
    expect(read()).toContain("80 B/s");
  });

  it("selects the nearest observed time instead of interpolating a value in the gaps", () => {
    const ui = render(trend(1000, 30));
    ui.rerender(trend(1500, 20));
    ui.rerender(trend(3500, 10));
    open();
    const plot = slider();
    vi.spyOn(plot, "getBoundingClientRect").mockReturnValue({ width: 250, left: 50 } as DOMRect);
    fireEvent.pointerDown(plot, { isPrimary: true, clientX: 208, button: 0 });
    expect(read()).toContain("10 B/s");
    fireEvent.pointerDown(plot, { isPrimary: true, clientX: 102, button: 0 });
    expect(read()).toContain("20 B/s");
    fireEvent.pointerDown(plot, { isPrimary: true, clientX: -100, button: 0 });
    expect(read()).toContain("30 B/s");
    fireEvent.pointerDown(plot, { isPrimary: true, clientX: 300, button: 2 });
    expect(read()).toContain("30 B/s");
  });

  it("does not offer an empty view, report a peak across gaps or save observations when unmounted", () => {
    const ui = render(trend(1000, null));
    expect(screen.getByText("回看 30 秒")).toBeDisabled();
    ui.rerender(trend(2000, 1000));
    ui.rerender(trend(5000, 150));
    open();
    expect(slider()).toHaveAttribute("aria-valuemax", "1");
    expect(within(screen.getByRole("dialog")).getByText("峰值 150 B/s")).toBeVisible();
    ui.unmount();
    render(trend(6000, null, undefined, 0, false));
    expect(screen.queryByText("回看上次速度")).toBeNull();
  });

  it("separates six public categories without retaining the file, instance, operation or unknown kind", () => {
    const kinds = ["runtime.library.install", "runtime.provision", "core.install", "core.library.download",
      "core.fabric.prepare", "core.installer.download", "core.installer.install", "components.install",
      "components.upgrade", "import.commit", "private-kind", "__proto__"];
    const tasks = kinds.map(kind => ({ kind, id: "private-id", label: "private-label", state: "downloading",
      instanceName: "private-instance", speed: 100 })) as Transfer[];
    const all = speedSummary([...tasks, { ...tasks[0]!, state: "paused" }], row => row);
    expect(all).toMatchObject({ speed: 1200, downloading: 12, waitingForData: false });
    expect(all.breakdown.map(({ name, tasks, speed }) => [name, tasks, speed])).toEqual([
      ["Java", 2, 200], ["服务端核心", 3, 300], ["加载器", 2, 200],
      ["整合包", 1, 100], ["组件", 2, 200], ["其他", 2, 200],
    ]);
    expect(JSON.stringify(all)).not.toMatch(/private|__proto__/);
    tasks[0]!.speed = 0;
    expect(all.breakdown[0]!.speed).toBe(200);
  });

  it("uses one whole-pack sample and describes stalled or unmeasured groups without exposing labels", async () => {
    const api = new ApiClient();
    const row = { id: "a", state: "downloading", kind: "import.commit", label: "private.jar", instanceName: "private server",
      bytes: 2048, total: 8192, speed: 130, meter: "active", attempt: 1, createdAtMs: 1000, updatedAtMs: 1000,
      pack: { total: 5, completed: 1, verifiedBytes: 200, receivedBytes: 400, totalBytes: 10000, parallelFiles: 2 },
      packRate: { speed: 2048, meter: "active", eta: 6 },
    } as Transfer;
    const java = { ...row, id: "b", kind: "runtime.provision", pack: undefined, packRate: undefined, speed: 1024 };
    const data: TransferList = { canConfigure: false, items: [
      row, java, { ...java, id: "c", speed: 0, meter: "starting" },
      { ...java, id: "d", kind: "components.upgrade", speed: 0, meter: "stalled" },
      { ...java, id: "e", kind: "core.install", speed: 0, meter: "starting" },
    ], parallelism: 2, resumable: true };
    const reader = vi.spyOn(api, "getTransfers").mockResolvedValue(data);
    render(<TransfersPage api={api} />);
    await act(async () => {});
    open();
    expect(read()).toContain("3.0 KiB/s，5 个下载任务");
    const rows = screen.getByRole("list", { name: "各类任务在所选时刻的下载速度" });
    expect(rows).toHaveTextContent("Java · 2 项1.0 KiB/s1 项测速中");
    expect(rows).toHaveTextContent("服务端核心 · 1 项测速中");
    expect(rows).toHaveTextContent("整合包 · 1 项2.0 KiB/s");
    expect(rows).toHaveTextContent("组件 · 1 项等待数据");
    expect(rows).not.toHaveTextContent("private");
    expect(reader).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole("button", { name: "定位最大降速" })).toBeNull();
  });

  it("jumps to the largest adjacent decrease and keeps the category data frozen with the trace", () => {
    const sample = (at: number, speed: number, count: number, cap = 0, starting = 0) =>
      <SpeedTrend at={at} speed={speed} capKiBps={cap} files={count} format={n => n + " B"}
        breakdown={[{ name: "Java", tasks: count, speed, starting, stalled: 0 }]} />;
    const ui = render(sample(1000, 480, 2));
    ui.rerender(sample(2000, 100, 2, 1024));
    ui.rerender(sample(3000, 900, 2, 1024));
    ui.rerender(sample(4000, 40, 2, 1024, 1));
    ui.rerender(sample(5000, 300, 2, 1024));
    ui.rerender(sample(6000, 110, 1, 1024));
    ui.rerender(sample(7000, 90, 1, 1024));
    open();
    click("定位最大降速");
    expect(slider()).toHaveAttribute("aria-valuenow", "6");
    expect(read()).toContain("比上个采样点少 190 B/s");
    expect(screen.getByText(/任务 2 → 1 项/)).toBeVisible();
    expect(screen.getByText(/Java 降速最多/)).toHaveTextContent("从 300 B/s 降到 110 B/s");
    ui.rerender(sample(8000, 600, 3, 1024));
    expect(screen.getByRole("list")).toHaveTextContent("Java · 1 项110 B/s");
    click("查看最新采样");
    expect(screen.getByRole("list")).toHaveTextContent("Java · 3 项600 B/s");
    expect(read()).not.toContain("比上个");
    expect(largestDrop([{ at: 0, speed: 8 }, { at: 3900, speed: 0 }])).toBeUndefined();
  });

  it("explains when a category stops downloading instead of implying a network fault", () => {
    const sample = (at: number, java: number) => <SpeedTrend at={at} speed={100 + java}
      format={n => n + " B"} files={java ? 2 : 1}
      breakdown={java ? [
        { name: "Java", tasks: 1, speed: java, starting: 0, stalled: 0 },
        { name: "组件", tasks: 1, speed: 100, starting: 0, stalled: 0 },
      ] : [{ name: "组件", tasks: 1, speed: 100, starting: 0, stalled: 0 }]} />;
    const ui = render(sample(1000, 600));
    ui.rerender(sample(2000, 0));
    open();
    expect(screen.getByText(/Java 已无任务/)).toHaveTextContent("上一点为 600 B/s");
    press("Home");
    expect(screen.queryByText(/已无任务/)).toBeNull();
  });

  it("keeps a mixed set of unavailable meters distinct from known zero traffic", () => {
    render(<SpeedTrend at={1000} speed={80} format={n => n + " B"} files={3} breakdown={[
      { name: "Java", tasks: 2, speed: 0, starting: 1, stalled: 1 },
      { name: "整合包", tasks: 1, speed: 80, starting: 0, stalled: 0 },
    ]} />);
    open();
    expect(screen.getByRole("list")).toHaveTextContent("Java · 2 项暂无读数1 项测速中 · 1 项等待数据");
  });

  it("reuses existing queue reads and drops privileged samples immediately on scope change", async () => {
    const api = new ApiClient();
    const transfer = { id: "t1", state: "downloading", kind: "core.install", label: "secret.jar",
      bytes: 1024, total: 4096, files: null, speed: 4000, eta: null, meter: "active",
      resumedBytes: 0, connections: 2, attempt: 1, createdAtMs: 1000, updatedAtMs: 1000 } as Transfer;
    const data: TransferList = { canConfigure: true, items: [transfer], parallelism: 2, resumable: true, effectiveLimitKiBps: 1024 };
    const reader = vi.spyOn(api, "getTransfers").mockResolvedValue(data);
    render(<TransfersPage api={api} />);
    await act(async () => {});
    open();
    expect(within(screen.getByRole("dialog")).queryByText(/secret/)).toBeNull();
    expect(read()).toContain("总上限 1 MiB/s");
    expect(reader).toHaveBeenCalledTimes(1);
    reader.mockResolvedValue({ ...data, canConfigure: false });
    await act(async () => { fireEvent.click(screen.getByText("刷新")); });
    expect(screen.queryByRole("dialog")).toBeNull();
    open();
    expect(read()).not.toContain("总上限");
    expect(reader).toHaveBeenCalledTimes(2);
  });
});
