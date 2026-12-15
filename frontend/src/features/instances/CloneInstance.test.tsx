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

const pinned = [
  { source: "forge", gameVersion: "1.20.1", build: "47.4.28", javaMajor: 17 },
  { source: "neoforge", gameVersion: "1.21.1", build: "21.1.268", javaMajor: 21 },
  { source: "forge", gameVersion: "26.3", build: "66.1.8", javaMajor: 25 },
  { source: "neoforge", gameVersion: "26.3", build: "26.3.0.109", javaMajor: 25 },
] as const;
const capability = { managedLoaderClone: true, managedLoaders: [...pinned] };
function prepared(profile: typeof pinned[number] = pinned[0]) {
  return { ...instance, mcVersion: profile.gameVersion, javaBinding: { runtimeId: "runtime", version: String(profile.javaMajor) },
    core: { type: profile.source, version: profile.build, loader: profile.source, loaderVersion: profile.build } } as InstanceDetail;
}

it.each(pinned)("only offers a new world on $source $gameVersion and sends one clone request", async profile => {
  const user = userEvent.setup();
  const operation = { instanceId: instance.id, id: "job", kind: "instance.clone", state: "succeeded", result: { instanceId: "copy" } };
  const cloneInstance = vi.fn().mockResolvedValue({ operation });
  const api = { cloneInstance } as unknown as ApiClient;
  render(<CloneInstance api={api} instance={prepared(profile)} core={capability} />);
  await user.click(screen.getByText("克隆实例"));
  expect(screen.getByText(new RegExp(profile.build + " · Java " + profile.javaMajor))).toBeVisible();
  expect(screen.getByText(/无需重新下载或运行安装器/)).toBeVisible();
  expect(screen.getByText(/手动放入的模组/)).toBeVisible();
  expect(screen.queryByRole("checkbox")).toBeNull();
  const name = screen.getByLabelText("新实例名称");
  await user.clear(name);
  await user.type(name, "原服 ");
  expect(screen.getByText("开始克隆")).toBeDisabled();
  expect(screen.getByRole("alert")).toHaveTextContent("与源实例不同");
  await user.type(name, "试验");
  await user.type(screen.getByLabelText("新游戏端口"), "50237");
  await user.click(screen.getByText("开始克隆"));
  expect(await screen.findByText("打开新实例")).toBeEnabled();
  expect(cloneInstance).toHaveBeenCalledTimes(1);
  expect(cloneInstance).toHaveBeenCalledWith("source", {
    name: "原服 试验", port: 50237, copyWorld: false, attemptId: expect.stringMatching(/^[0-9a-f-]{36}$/),
  });
});

it("never offers the installed loader path without both manager support and the exact profile", async () => {
  const api = {} as ApiClient;
  const sample = prepared();
  const view = render(<CloneInstance api={api} instance={sample} />);
  await userEvent.click(screen.getByText("克隆实例"));
  for (const core of [null, {}, { ...capability, managedLoaderClone: false },
    { ...capability, managedLoaders: [] }, { ...capability, managedLoaders: [{...pinned[0], javaMajor: -5}] }]) {
    view.rerender(<CloneInstance api={api} instance={sample} core={core} />);
    expect(screen.queryByText("开始克隆")).toBeNull();
  }
  for (const patch of [{ loaderVersion: null }, { loaderVersion: "latest" }, { loader: "neoforge" }, { loaderVersion: "47.4.27" }]) {
    view.rerender(<CloneInstance api={api} instance={{ ...sample, core: { ...sample.core, ...patch } }} core={capability} />);
    expect(screen.queryByText("开始克隆")).toBeNull();
    expect(screen.getByText("查看核心安装")).toBeVisible();
  }
  for (const javaBinding of [null, { ...sample.javaBinding!, needsRebind: true }]) {
    view.rerender(<CloneInstance api={api} instance={{ ...sample, javaBinding }} core={capability} />);
    expect(screen.getByText(/绑定有效的 Java 17/)).toBeVisible();
    expect(screen.getByText("配置 Java")).toBeVisible();
    expect(screen.queryByText("开始克隆")).toBeNull();
  }
});

it("forgets a hidden world selection if refreshed instance metadata now indicates a managed loader", async () => {
  const user = userEvent.setup();
  const cloneInstance = vi.fn().mockResolvedValue({ operation: { instanceId: "source", kind: "instance.clone", state: "cancelled" } });
  const api = { cloneInstance } as unknown as ApiClient;
  const view = render(<CloneInstance api={api} instance={instance} core={capability} />);
  await user.click(screen.getByText("克隆实例"));
  await user.click(screen.getByRole("checkbox"));
  view.rerender(<CloneInstance api={api} instance={prepared()} core={capability} />);
  expect(screen.queryByRole("checkbox")).toBeNull();
  await user.click(screen.getByText("开始克隆"));
  expect(cloneInstance.mock.calls[0]![1].copyWorld).toBe(false);
});
