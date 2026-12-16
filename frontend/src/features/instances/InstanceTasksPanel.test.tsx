import { fireEvent, render, screen, within } from "@testing-library/react";
import type { ComponentProps } from "react";
import { expect, it, vi } from "vitest";
import type { ApiClient } from "../../api/client";
import type { InstanceTask } from "../../api/instance-tasks";
import { InstanceTasksPanel, TaskSummary } from "./InstanceTasksPanel";

const task = (fields: Partial<InstanceTask> = {}): InstanceTask => ({
  id: "task-a", instanceId: "instance-a", kind: "storage.snapshot.create", state: "succeeded",
  phase: "hash", progress: { done: 12, total: 12 }, errorCode: null,
  createdAtMs: 1000, updatedAtMs: 5500, ...fields,
});

function panel(operation: InstanceTask, repairs: ComponentProps<typeof InstanceTasksPanel>["repairs"] = {}) {
  const onOpenLogs = vi.fn();
  const api = {
    listInstanceTasks: vi.fn(async () => ({ items: [operation], nextCursor: null })),
    getInstanceTask: vi.fn(async () => ({ operation })),
  } as unknown as ApiClient;
  render(<InstanceTasksPanel api={api} instanceId="instance-a" instanceName="合成实例" taskId="task-a"
    onOpenTask={vi.fn()} onOpenLogs={onOpenLogs} repairs={repairs} />);
  return within(screen.getByRole("region", { name: "任务详情" }));
}

it("shows the result and elapsed record time instead of terminal backup or clone progress", async () => {
  const archive = vi.fn();
  const detail = panel(task(), { archive });
  expect(await detail.findByText("备份已创建")).toBeVisible();
  expect(detail.getByText("记录用时（含等待）")).toBeVisible();
  expect(detail.getByText("4 秒")).toBeVisible();
  expect(detail.queryByText(/hash|12 \/ 12|当前阶段|进度/)).toBeNull();
  fireEvent.click(detail.getByRole("button", { name: "查看存档" }));
  expect(archive).toHaveBeenCalledOnce();

  const row = render(<TaskSummary task={task({ kind: "instance.clone", phase: "verify", updatedAtMs: 67000 })} />);
  expect(row.container).toHaveTextContent("副本已创建 · 用时 1 分 6 秒");
  expect(row.container).not.toHaveTextContent(/校验|12 \/ 12/);
});

it("names the active file hashing phase and avoids inherited counts and unknown internal stages", () => {
  const view = render(<TaskSummary task={task({ state: "running", progress: { done: 5, total: 12 } })} />);
  expect(view.container).toHaveTextContent("计算文件校验值 · 5 / 12 个文件");
  expect(view.container).not.toHaveTextContent("用时");
  view.rerender(<TaskSummary task={task({ kind: "instance.clone", state: "running", phase: "verify" })} />);
  expect(view.container).toHaveTextContent(/^校验文件$/);
  view.rerender(<TaskSummary task={task({ state: "running", phase: "private-step-v4" })} />);
  expect(view.container).toHaveTextContent(/^正在处理$/);
  view.rerender(<TaskSummary task={task({ state: "cancelled", errorCode: "CANCELLED", updatedAtMs: 0 })} />);
  expect(view.container).toHaveTextContent(/^操作已取消$/);
});

it.each([
  ["runtime.provision", "succeeded", "查看 Java 绑定", "java"],
  ["runtime.provision", "failed", "重新检查 Java", "java"],
  ["components.install", "succeeded", "查看组件", "components"],
  ["components.upgrade", "failed", "检查组件", "components"],
  ["core.installer.download", "succeeded", "查看核心", "core"],
  ["storage.restore", "failed", "查看存档", "archive"],
  ["migration.publish", "succeeded", "查看迁移", "migration"],
] as const)("routes %s in state %s through the supplied callback", async (kind, state, label, destination) => {
  const callback = vi.fn();
  const detail = panel(task({ kind, state }), { [destination]: callback });
  fireEvent.click(await detail.findByRole("button", { name: label }));
  expect(callback).toHaveBeenCalledOnce();
});

it("keeps failure help and codes available even if the destination is unavailable", async () => {
  const detail = panel(task({
    kind: "storage.restore", state: "failed", phase: "copy", errorCode: "STORAGE_RESTORE_RECOVERY_REQUIRED",
  }));
  expect(await detail.findByText(/世界恢复未确认/)).toBeVisible();
  expect(detail.queryByRole("button", { name: "查看存档" })).toBeNull();
  fireEvent.click(detail.getByText("任务编号与错误码"));
  expect(detail.getByText("STORAGE_RESTORE_RECOVERY_REQUIRED")).toBeVisible();
  expect(detail.getByRole("button", { name: "查看本实例日志" })).toBeVisible();
});

it("rejects a peer task before showing details or destination actions", async () => {
  const archive = vi.fn();
  const detail = panel(task({ instanceId: "instance-b" }), { archive });
  expect(await detail.findByRole("alert")).toBeVisible();
  expect(detail.queryByRole("button", { name: "查看存档" })).toBeNull();
  expect(detail.queryByRole("button", { name: "查看本实例日志" })).toBeNull();
  expect(detail.queryByText("备份已创建")).toBeNull();
});

it("keeps summaries on paginated history and resets the cursor when filtering", async () => {
  const api = {
    listInstanceTasks: vi.fn(async (_id: string, query: { cursor?: string; state?: string }) => {
      if (query.state === "cancelled") return { items: [], nextCursor: null };
      if (query.cursor) return { items: [task({ id: "older", kind: "instance.clone" })], nextCursor: null };
      return { items: [task()], nextCursor: "older-page" };
    }),
  };
  render(<InstanceTasksPanel api={api as unknown as ApiClient} instanceId="instance-a" instanceName="合成实例"
    onOpenTask={vi.fn()} />);
  expect(await screen.findByText("备份已创建")).toBeVisible();
  fireEvent.click(screen.getByRole("button", { name: "下一页" }));
  expect(await screen.findByText("副本已创建")).toBeVisible();
  fireEvent.change(screen.getByRole("combobox", { name: "任务状态" }), { target: { value: "cancelled" } });
  expect(await screen.findByText("没有符合状态的任务")).toBeVisible();
  expect(api.listInstanceTasks).toHaveBeenLastCalledWith("instance-a",
    { limit: 20, state: "cancelled", cursor: undefined }, expect.any(AbortSignal));
});

it("shows installer transfer sizes only during download and describes the subsequent unmeasured stages", () => {
  const pending = { kind: "core.installer.install", state: "running", transfer: { bytes: 1048576, totalBytes: 1048576 } } as const;
  const view = render(<TaskSummary task={task({ ...pending, phase: "download" })} />);
  expect(view.container).toHaveTextContent(/正在下载官方安装器.*\//);
  for (const [phase, label] of [
    ["verifying-installer", "正在校验安装器和 Java"], ["installing", "正在运行官方安装器并准备依赖"],
    ["checking-libraries", "正在校验依赖和启动文件"], ["publishing", "正在写入服务端文件"],
  ] as const) {
    view.rerender(<TaskSummary task={task({ ...pending, phase })} />);
    expect(view.container).toHaveTextContent(label);
    expect(view.container).not.toHaveTextContent(/%|\/|MiB|1048576/);
  }
});

it.each([
  ["INSTALLER_DEPENDENCY_DOWNLOAD_FAILED", "检查网络和依赖源"],
  ["INSTALLER_NETWORK_FAILED", "域名解析"], ["INSTALLER_TLS_FAILED", "证书"],
  ["INSTALLER_PERMISSION_DENIED", "写入权限"], ["INSTALLER_DISK_FULL", "释放"],
  ["INSTALLER_TIMEOUT", "系统负载"], ["INSTALLER_EXECUTION_FAILED", "原因未确定"],
])("includes safe actionable guidance for %s in both summary and detail", async (errorCode, hint) => {
  const failure = task({ kind: "core.installer.install", state: "failed", phase: "installing", errorCode });
  const row = render(<TaskSummary task={failure} />);
  expect(row.container).toHaveTextContent(hint);
  row.unmount();
  const detail = panel(failure);
  expect(await detail.findByText(new RegExp(hint))).toBeVisible();
});

it("tells loader dependencies apart from vanilla and never treats a file index as completion", () => {
  const pending = task({ kind: "core.installer.install", state: "running", phase: "downloading",
    libraries: { completed: 3, total: 12, reused: 2 }, transfer: { bytes: 600, totalBytes: 900 } });
  const view = render(<TaskSummary task={pending} />);
  expect(view.container).toHaveTextContent("正在准备启动依赖 · 已校验 3 / 12 项 · 复用缓存 2 项 · 600 B / 900 B");
  expect(view.container).not.toHaveTextContent(/Mojang/);
  view.rerender(<TaskSummary task={{ ...pending, libraries: { completed: 0, total: 12, reused: 0 } }} />);
  expect(view.container).toHaveTextContent("已校验 0 / 12 项");
  expect(view.container).not.toHaveTextContent("复用缓存");
  for (const libraries of [undefined, { completed: 1, total: 12, reused: 2 }, { completed: 13, total: 12, reused: 1 }]) {
    view.rerender(<TaskSummary task={{ ...pending, libraries }} />);
    expect(view.container).toHaveTextContent("正在准备服务端文件 · 600 B / 900 B");
    expect(view.container).not.toHaveTextContent(/缓存|已校验|Mojang/);
  }
  view.rerender(<TaskSummary task={{ ...pending, phase: "installing" }} />);
  expect(view.container).not.toHaveTextContent(/缓存|已校验|900 B/);
  view.rerender(<TaskSummary task={{ ...pending, kind: "runtime.install" }} />);
  expect(view.container).not.toHaveTextContent(/缓存|已校验|启动依赖/);
});
