import { describe, expect, it, vi } from "vitest";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { DeleteInstanceDialog } from "./DeleteInstanceDialog";
import type { ApiClient } from "../../api/client";
import type { InstanceDetail } from "../../api/types";

function makeInstance(overrides: Partial<InstanceDetail> = {}): InstanceDetail {
  return {
    id: "inst-1",
    name: "生存服",
    state: "stopped",
    stateReason: null,
    mcVersion: "1.21.4",
    core: { type: "paper", version: null, loader: null, loaderVersion: null },
    javaBinding: null,
    javaBindingRunning: null,
    port: 25565,
    players: null,
    metrics: { tps: null, mspt: null, tpsReason: "no-source", msptReason: "no-source" },
    isolation: { rootDir: "/tmp/x", pid: null, startedAtMs: null, trustBoundary: "same-user-process" },
    createdAtMs: 1,
    updatedAtMs: 1,
    ...overrides,
  } as InstanceDetail;
}

function makeApi(): ApiClient & { deleteInstance: ReturnType<typeof vi.fn> } {
  return { deleteInstance: vi.fn(async () => ({ deleted: true, instanceId: "inst-1", retainedData: "/trash/x", purged: false })) } as unknown as ApiClient & { deleteInstance: ReturnType<typeof vi.fn> };
}

describe("DeleteInstanceDialog 安全确认", () => {
  it("运行中实例不能进入删除确认", () => {
    render(<DeleteInstanceDialog open api={makeApi()} instance={makeInstance({ state: "running" })} onClose={() => {}} onDeleted={() => {}} />);
    expect(screen.getByText(/请先停止实例/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "继续" })).toBeDisabled();
  });

  it("在第一或第二次确认取消均不发送删除请求", async () => {
    const user = userEvent.setup();
    const api = makeApi();
    const onClose = vi.fn();
    render(<DeleteInstanceDialog open api={api} instance={makeInstance()} onClose={onClose} onDeleted={() => {}} />);
    expect(screen.queryByRole("textbox")).toBeNull();
    await user.click(screen.getByRole("button", { name: "取消" }));
    expect(api.deleteInstance).not.toHaveBeenCalled();
    await user.click(screen.getByRole("button", { name: "继续" }));
    expect(screen.getByRole("dialog", { name: "再次确认删除实例" })).toBeVisible();
    expect(screen.getByRole("button", { name: "取消" })).toHaveFocus();
    await user.keyboard("{Escape}");
    expect(api.deleteInstance).not.toHaveBeenCalled();
    expect(onClose).toHaveBeenCalledTimes(2);
  });

  it.each([false, true])("只在第二次确认提交一次 request（永久删除=%s）", async purge => {
    const user = userEvent.setup();
    const api = makeApi();
    render(<DeleteInstanceDialog open api={api} instance={makeInstance()} onClose={() => {}} onDeleted={() => {}} />);
    if (purge) await user.click(screen.getByRole("checkbox", { name: "永久删除实例数据" }));
    await user.click(screen.getByRole("button", { name: "继续" }));
    expect(api.deleteInstance).not.toHaveBeenCalled();
    await user.click(screen.getByRole("button", { name: purge ? "确认永久删除" : "确认删除" }));
    expect(api.deleteInstance).toHaveBeenCalledExactlyOnceWith("inst-1", { confirmName: "生存服", purgeData: purge });
  });
});
