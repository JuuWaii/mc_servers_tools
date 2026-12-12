import { act, fireEvent, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, it, vi } from "vitest";
import type { ApiClient } from "../../api/client";
import type { InstanceDetail, Meta } from "../../api/types";
import { InstallSession } from "../useInstallTask";
import { ComponentInstallDialog } from "./ComponentInstallDialog";

const instance = { id: "inst-1", name: "Paper", state: "stopped", mcVersion: "1.21.4", core: { type: "paper" } } as InstanceDetail;
const meta = { capabilities: { instanceTasks: true, components: { install: true } } } as Meta;
const accepted = { id: "17c8e70e-f5af-47e4-98d4-8a99aaefab24", kind: "components.install", instanceId: instance.id, state: "queued" };
const done = { operation: { ...accepted, state: "succeeded" } };
afterEach(() => vi.useRealTimers());

async function start() {
  const user = userEvent.setup();
  const onInstalled = vi.fn();
  const api = {
    planComponent: vi.fn().mockResolvedValue({ plan: { source: "local", installable: true, kind: "plugin", blockers: [], warnings: [] } }),
    installComponent: vi.fn().mockResolvedValue({ operation: accepted }),
    getOperation: vi.fn(),
  };
  const session: InstallSession = new Map();
  const view = (open = true, scope = session) => <InstallSession.Provider value={scope}>
    <ComponentInstallDialog api={api as unknown as ApiClient} meta={meta} open={open} instance={instance}
      onInstalled={onInstalled} onClose={() => {}} />
  </InstallSession.Provider>;
  const { rerender } = render(view());
  await user.click(screen.getByRole("tab", { name: "本地 JAR" }));
  await user.type(screen.getByPlaceholderText("<data>/imports/foo.jar"), "data/imports/demo.jar");
  const plan = screen.getByRole("button", { name: "生成安装计划" });
  expect(plan).toBeDisabled();
  await user.click(screen.getByRole("checkbox"));
  await user.click(plan);
  const confirm = screen.getByRole("button", { name: "确认安装" });
  expect(confirm).toBeEnabled();
  vi.useFakeTimers();
  async function submit() {
    await act(async () => { fireEvent.click(confirm); });
    expect(api.installComponent).toHaveBeenCalledWith(instance.id, {
      source: "local", kind: "plugin", path: "data/imports/demo.jar", trustConfirmed: true,
    });
  }
  return { api, onInstalled, submit, toggle: (open: boolean, scope?: InstallSession) => rerender(view(open, scope)) };
}

it("keeps a slow transfer locked beyond a minute, retries only GET and follows write then completion", async () => {
  const { api, onInstalled, submit } = await start();
  api.getOperation.mockResolvedValue({ operation: { ...accepted, state: "running",
    progress: { phase: "downloading", done: 1024, bytes: 1024, total: 8192, attempt: 4 } } });
  await submit();
  expect(screen.getByText("正在排队")).toBeVisible();
  expect(screen.getByRole("link", { name: "查看实例任务" })).toHaveAttribute("href", "#/instance/inst-1/tasks/" + accepted.id);
  await act(() => vi.advanceTimersByTimeAsync(63_000));
  expect(api.getOperation.mock.calls.length).toBeGreaterThan(80);
  expect(screen.getByText(/下载组件 1.0 KiB \/ 8.0 KiB · 第 4 次连接/)).toBeVisible();
  expect(screen.queryByRole("button", { name: "确认安装" })).toBeNull();
  api.getOperation.mockRejectedValueOnce(new Error("private"));
  await act(() => vi.advanceTimersByTimeAsync(750));
  expect(screen.getByText(/暂时查不到原任务/)).toBeVisible();
  expect(screen.queryByText(/private/)).toBeNull();
  api.getOperation.mockResolvedValueOnce({ operation: { ...accepted, state: "running", progress: { phase: "installing" } } })
    .mockResolvedValueOnce(done);
  await act(async () => { fireEvent.click(screen.getByRole("button", { name: "重新查询进度" })); });
  expect(screen.getByText("正在写入组件")).toBeVisible();
  await act(() => vi.advanceTimersByTimeAsync(5000));
  expect(onInstalled).toHaveBeenCalledExactlyOnceWith("组件安装完成，下次开服时生效。");
  expect(api.installComponent).toHaveBeenCalledTimes(1);
  expect(api.getOperation.mock.calls.every(([id]) => id === accepted.id)).toBe(true);
});

it.each([{ id: "other" }, { instanceId: "inst-2" }, { instanceId: undefined }, { kind: "components.upgrade" }])(
  "ignores unrelated completion %j and can read the original again", async mismatch => {
    const { api, onInstalled, submit } = await start();
    api.getOperation.mockResolvedValueOnce({ operation: { ...done.operation, ...mismatch } }).mockResolvedValueOnce(done);
    await submit();
    await act(() => vi.advanceTimersByTimeAsync(750));
    expect(onInstalled).not.toHaveBeenCalled();
    expect(screen.getByText(/暂时查不到原任务/)).toBeVisible();
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: "重新查询进度" })); });
    expect(onInstalled).toHaveBeenCalledOnce();
    expect(api.getOperation).toHaveBeenLastCalledWith(accepted.id);
    expect(api.installComponent).toHaveBeenCalledOnce();
  },
);

it("closing ignores a late result, reopening reads the same task, a different login sees no receipt", async () => {
  const { api, onInstalled, submit, toggle } = await start();
  let resolve!: (op: typeof done) => void;
  api.getOperation.mockReturnValueOnce(new Promise(r => { resolve = r; })).mockResolvedValueOnce(done);
  await submit();
  await act(() => vi.advanceTimersByTimeAsync(750));
  toggle(false);
  await act(async () => resolve(done));
  expect(onInstalled).not.toHaveBeenCalled();
  toggle(true, new Map());
  expect(screen.getByRole("tab", { name: "本地 JAR" })).toBeVisible();
  toggle(false);
  toggle(true);
  await act(() => vi.advanceTimersByTimeAsync(1000));
  expect(api.getOperation).toHaveBeenCalledTimes(2);
  expect(api.installComponent).toHaveBeenCalledOnce();
  expect(onInstalled).toHaveBeenCalledOnce();
});

it("never polls or claims an unrelated submission receipt", async () => {
  const { api, submit, onInstalled } = await start();
  api.installComponent.mockResolvedValueOnce({ operation: { ...done.operation, kind: "components.upgrade" } });
  await submit();
  await act(() => vi.advanceTimersByTimeAsync(5000));
  expect(screen.getByText(/无法确认提交结果/)).toBeVisible();
  expect(api.getOperation).not.toHaveBeenCalled();
  expect(onInstalled).not.toHaveBeenCalled();
  expect(screen.queryByRole("button", { name: "确认安装" })).toBeNull();
});
