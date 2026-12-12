import { afterEach, expect, it, vi } from "vitest";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ApiClient } from "../../api/client";
import type { InstanceDetail } from "../../api/types";
import { CloneInstance } from "./CloneInstance";

const instance = { id: "source", name: "原服", port: 50501, core: { type: "paper" }, state: "stopped" } as InstanceDetail;

afterEach(() => sessionStorage.clear());

it("defaults to a clean world, blocks the source port and recovers a lost POST on remount", async () => {
  const user = userEvent.setup();
  const cloneInstance = vi.fn().mockRejectedValue(new Error("disconnected"));
  const lookupClone = vi.fn().mockRejectedValueOnce(new Error("offline")).mockResolvedValue({
    operation: { instanceId: "source", id: "job", kind: "instance.clone", state: "succeeded", result: { instanceId: "target" } },
  });
  const api = { cloneInstance, lookupClone } as unknown as ApiClient;
  const view = render(<CloneInstance api={api} instance={instance} />);
  await user.click(screen.getByText("克隆实例"));
  expect(screen.getByRole("checkbox")).not.toBeChecked();
  const port = screen.getByLabelText("新游戏端口");
  await user.type(port, "50501");
  expect(screen.getByText("开始克隆")).toBeDisabled();
  await user.clear(port);
  await user.click(screen.getByText("开始克隆"));
  await waitFor(() => expect(lookupClone).toHaveBeenCalledTimes(1));
  const input = cloneInstance.mock.calls[0]?.[1];
  expect(input).toMatchObject({ name: "原服 副本", copyWorld: false, port: null });
  view.unmount();
  render(<CloneInstance api={api} instance={instance} />);
  await user.click(screen.getByText("查看克隆"));
  expect(await screen.findByText("打开新实例")).toBeEnabled();
  expect(lookupClone).toHaveBeenLastCalledWith("source", input.attemptId);
  expect(cloneInstance).toHaveBeenCalledTimes(1);
});

it("running instances have no clone action and installer-based cores explain the limitation", async () => {
  const api = {} as ApiClient;
  const view = render(<CloneInstance api={api} instance={{ ...instance, state: "running" }} />);
  expect(screen.queryByText("克隆实例")).toBeNull();
  view.rerender(<CloneInstance api={api} instance={{ ...instance, core: { ...instance.core, type: "forge" } }} />);
  await userEvent.click(screen.getByText("克隆实例"));
  expect(screen.getByText(/安装器实例请单独创建/)).toBeInTheDocument();
  expect(screen.queryByText("开始克隆")).toBeNull();
});
