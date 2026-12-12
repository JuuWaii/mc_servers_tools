import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import type { ApiClient } from "../../api/client";
import type { InstanceDetail, Meta, ScheduleRecord } from "../../api/types";
import { SchedulesPanel } from "./SchedulesPanel";

const meta = { capabilities: { backups: true, schedules: { save: true, snapshot: true } } } as unknown as Meta;
const instance = { id: "a" } as InstanceDetail;
const worlds = [{ id: "world-a", relPath: "world", levelName: "主世界" }, { id: "world-b", relPath: "resource", levelName: "资源岛" }];

function setup(items: ScheduleRecord[] = [], visibleWorlds = worlds, game = instance) {
  const listSchedules = vi.fn().mockResolvedValue({ items });
  const updateSchedule = vi.fn().mockResolvedValue({});
  const createSchedule = vi.fn().mockResolvedValue({});
  const deleteSchedule = vi.fn().mockResolvedValue({});
  const onNotify = vi.fn();
  const api = { listSchedules, updateSchedule, createSchedule, deleteSchedule } as unknown as ApiClient;
  render(<SchedulesPanel api={api} instance={game} meta={meta} worlds={visibleWorlds} onNotify={onNotify} />);
  return { updateSchedule, createSchedule, deleteSchedule, onNotify };
}

const existing: ScheduleRecord = {
  id: "plan", instanceId: instance.id, kind: "snapshot", timezone: "Asia/Shanghai", enabled: true,
  rrule: "FREQ=WEEKLY;BYDAY=MO,WE;BYHOUR=3;BYMINUTE=0", nextRunAtMs: 1776000000000,
  lastRunAtMs: 1775900000000, lastResult: { state: "skipped", reason: "hot-unavailable" },
  snapshotOptions: { worldId: "world-b", mode: "stopped", retention: { keepLast: 4, maxAgeMs: 86400000, maxTotalBytes: 65536, protectIds: ["safe"] } },
};

describe("SchedulesPanel archive workflows", () => {
  it("keeps old Folia saves visible and pausable while only offering backup plans", async () => {
    const item: ScheduleRecord = { ...existing, kind: "save", snapshotOptions: null,
      lastResult: { state: "skipped", reason: "save-unsupported" } };
    const { updateSchedule } = setup([item], worlds, { ...instance, saveRestriction: "folia-shutdown-only" });
    expect(await screen.findByText(/已跳过 · 当前核心不支持定时保存/)).toBeVisible();
    expect(screen.getByText(/正常停服并确认保存/)).toBeVisible();
    expect(screen.getByRole("button", { name: "编辑计划" })).toBeDisabled();
    fireEvent.click(screen.getByRole("button", { name: "暂停" }));
    expect(updateSchedule).toHaveBeenCalledWith("a", "plan", { enabled: false });
    await waitFor(() => expect(screen.getByRole("button", { name: "新建计划" })).toBeEnabled());
    fireEvent.click(screen.getByRole("button", { name: "新建计划" }));
    const dialog = screen.getByRole("dialog");
    expect(within(dialog).getByLabelText("计划类型")).toHaveValue("snapshot");
    expect(within(dialog).queryByRole("option", { name: "自动保存" })).toBeNull();
    expect(within(dialog).getByLabelText("保留方式")).toBeEnabled();
  });

  it("allows deletion but not reactivation of an unsupported paused save", async () => {
    const { deleteSchedule } = setup([{ ...existing, kind: "save", snapshotOptions: null, enabled: false }], worlds,
      { ...instance, saveRestriction: "folia-shutdown-only" });
    expect(await screen.findByRole("button", { name: "启用" })).toBeDisabled();
    fireEvent.click(screen.getByRole("button", { name: "删除计划…" }));
    expect(deleteSchedule).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "确认删除计划" }));
    await waitFor(() => expect(deleteSchedule).toHaveBeenCalledExactlyOnceWith("a", "plan"));
  });

  it("requires a world for a new multi-world backup plan and sends the explicit selection and retention", async () => {
    const { createSchedule } = setup();
    fireEvent.click(screen.getByRole("button", { name: "新建计划" }));
    const dialog = screen.getByRole("dialog");
    fireEvent.change(within(dialog).getByLabelText("计划类型"), { target: { value: "snapshot" } });
    const submit = within(dialog).getByRole("button", { name: "保存计划" });
    expect(submit).toBeDisabled();
    fireEvent.change(within(dialog).getByLabelText("备份世界"), { target: { value: "world-b" } });
    fireEvent.change(within(dialog).getByLabelText("保留方式"), { target: { value: "count" } });
    fireEvent.change(within(dialog).getByLabelText("保留份数"), { target: { value: "2" } });
    fireEvent.click(submit);
    expect(createSchedule).toHaveBeenCalledExactlyOnceWith("a", expect.objectContaining({
      kind: "snapshot", snapshotOptions: { worldId: "world-b", mode: "auto", retention: { keepLast: 2 } },
    }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  });

  it("retains the original multi-day rule, target, and existing retention when just editing the time zone", async () => {
    const { updateSchedule } = setup([existing]);
    expect(await screen.findByText("自动备份 · 资源岛（resource）")).toBeVisible();
    expect(screen.getByText(/已延期 · 当前无法在线备份/)).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "编辑计划" }));
    const dialog = screen.getByRole("dialog");
    expect(within(dialog).getByLabelText("自定义规则（RRULE）")).toHaveValue(existing.rrule);
    fireEvent.click(within(dialog).getByText(/时间设置/));
    fireEvent.change(within(dialog).getByLabelText("时区"), { target: { value: "UTC" } });
    fireEvent.click(within(dialog).getByRole("button", { name: "保存计划" }));
    expect(updateSchedule).toHaveBeenCalledExactlyOnceWith("a", "plan", {
      rrule: existing.rrule, timezone: "UTC", snapshotOptions: existing.snapshotOptions,
    });
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  });

  it("automatically targets a sole world and reports a rejected write in the open editor", async () => {
    const { createSchedule, onNotify } = setup([], [worlds[0]!]);
    createSchedule.mockRejectedValueOnce(new Error("无法保存测试计划"));
    fireEvent.click(screen.getByRole("button", { name: "新建计划" }));
    const dialog = screen.getByRole("dialog");
    fireEvent.change(within(dialog).getByLabelText("计划类型"), { target: { value: "snapshot" } });
    expect(within(dialog).getByLabelText("备份世界")).toHaveValue("world-a");
    fireEvent.click(within(dialog).getByRole("button", { name: "保存计划" }));
    expect(await within(dialog).findByText("无法保存测试计划")).toBeVisible();
    expect(onNotify).not.toHaveBeenCalled();
    expect(within(dialog).getByRole("button", { name: "保存计划" })).toBeEnabled();
  });
});
