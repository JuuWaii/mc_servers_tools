import { act, cleanup, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { ApiClient } from "../../api/client";
import type { InstanceTask } from "../../api/instance-tasks";
import type { InstanceDetail } from "../../api/types";
import { PlayerConsolePanel } from "../players/PlayerConsolePanel";
import { InstanceTasksPanel } from "./InstanceTasksPanel";

vi.mock("../console/ConsolePanel", () => ({ ConsolePanel: () => null }));

let hidden = false;
const visibility = (value: boolean) => act(async () => {
  hidden = value;
  document.dispatchEvent(new Event("visibilitychange"));
});
const advance = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));

beforeEach(() => {
  vi.useFakeTimers();
  hidden = false;
  vi.spyOn(document, "hidden", "get").mockImplementation(() => hidden);
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

it("refreshes the actual player view on return while honoring updated read-only access", async () => {
  const getPlayerRoster = vi.fn();
  getPlayerRoster.mockResolvedValue({ online: 1, max: 10, players: ["Initial"], canOperate: true });
  const api = { getPlayerRoster } as unknown as ApiClient;
  const instance = { id: "server-a", state: "running" } as InstanceDetail;
  render(<PlayerConsolePanel api={api} instance={instance} meta={null} onNotify={vi.fn()} />);
  await advance(0);
  await advance(6000);
  expect(getPlayerRoster).toHaveBeenCalledTimes(4);
  expect(screen.getByRole("button", { name: "Initial" })).toBeVisible();
  await visibility(true);
  getPlayerRoster.mockResolvedValue({ online: 1, max: 10, players: ["Returning"], canOperate: false });
  await advance(60_000);
  expect(getPlayerRoster).toHaveBeenCalledTimes(4);
  await visibility(false);
  expect(getPlayerRoster).toHaveBeenCalledTimes(5);
  expect(screen.getByText("Returning")).toBeVisible();
  expect(screen.queryByRole("form", { name: "玩家管理" })).toBeNull();
});

it("refreshes the task list and pending detail on return, then stops polling the completed detail", async () => {
  const task: InstanceTask = {
    id: "task-a", instanceId: "server-a", kind: "runtime.provision", state: "running",
    phase: "download", progress: null, errorCode: null, createdAtMs: 100, updatedAtMs: 200,
  };
  const peer = { ...task, id: "peer-task", instanceId: "server-b", kind: "peer-only" };
  const listInstanceTasks = vi.fn(async () => ({ items: [task, peer], nextCursor: null }));
  const getInstanceTask = vi.fn(async () => ({ operation: { ...task } }));
  const api = { listInstanceTasks, getInstanceTask } as unknown as ApiClient;
  render(<InstanceTasksPanel api={api} instanceId="server-a" instanceName="本实例" taskId={task.id} onOpenTask={vi.fn()} />);
  await advance(0);
  await advance(6000);
  expect(listInstanceTasks).toHaveBeenCalledTimes(2);
  expect(getInstanceTask).toHaveBeenCalledTimes(3);
  expect(screen.queryByText("peer-only")).toBeNull();
  await visibility(true);
  task.state = "succeeded";
  await advance(60_000);
  expect(listInstanceTasks).toHaveBeenCalledTimes(2);
  expect(getInstanceTask).toHaveBeenCalledTimes(3);
  await visibility(false);
  expect(listInstanceTasks).toHaveBeenCalledTimes(3);
  expect(getInstanceTask).toHaveBeenCalledTimes(4);
  expect(screen.getAllByText("已完成").filter(element => element.tagName !== "OPTION")).toHaveLength(2);
  await advance(6000);
  expect(listInstanceTasks).toHaveBeenCalledTimes(4);
  expect(getInstanceTask).toHaveBeenCalledTimes(4);
});
