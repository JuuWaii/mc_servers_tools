import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { expect, it, vi } from "vitest";
import { ApiClient } from "../../api/client";
import { ApiError } from "../../api/errors";
import type { RuntimeRecord, RuntimeReferences, RuntimeSwitchRequest } from "../../api/types";
import { LibraryPage } from "./LibraryPage";
import { switchTargets } from "./JavaSwitch";

const old: RuntimeRecord = {
  id: "managed-temurin-21-old", vendor: "Temurin", version: "21.0.5", arch: "x86_64", major: 21, kind: "managed",
  state: "active", absPath: "/test/old/bin/java", needsRebind: true, verifiedAtMs: 123,
};
const target: RuntimeRecord = {
  ...old, arch: "arm64", version: "21.0.8", id: "managed-temurin-21+arm64", absPath: "/test/new/bin/java", needsRebind: false,
};
const rows: RuntimeReferences["items"] = Array.from({ length: 24 }, (_, i) => ({
  instanceId: "00000000-1111-4111-8111-" + String(i).padStart(12, "0"),
  name: "竹海 " + String(i).padStart(2, "0"), mcVersion: "1.21.4", configured: i !== 1, running: i !== 0,
}));
const hash = "1f".repeat(32);
const reply = (input: RuntimeSwitchRequest) => ({
  planHash: hash, fromRuntimeId: old.id, toRuntimeId: target.id, applied: input.confirm,
  items: input.instanceIds.map(id => {
    const { instanceId, name, mcVersion, running } = rows.find(row => id === row.instanceId)!;
    return { instanceId, name, mcVersion, running };
  }),
});
const button = (name: string) => screen.getByRole("button", { name });
const select = () => screen.getByRole("combobox", { name: "目标 Java" });
const applyName = "确认更换（2）";
const switchName = "更换下次启动的 Java";

async function display(allow = true, n = 3, targets = [target]) {
  const api = {
    listRuntimes: vi.fn(async () => ({ items: [old, ...targets], canManage: true, canViewReferences: true, canRebindMany: allow })),
    runtimeReferences: vi.fn(async () => ({ runtimeId: old.id, items: rows.slice(0, n), total: n })),
    switchRuntimes: vi.fn(async (input: RuntimeSwitchRequest) => reply(input)),
  };
  const onNotify = vi.fn();
  const view = render(<LibraryPage section="runtimes" api={api as unknown as ApiClient} meta={null} onNotify={onNotify} />);
  const triggers = await screen.findAllByRole("button", { name: "查看引用实例" });
  fireEvent.click(triggers[0]!);
  await screen.findByText(/个实例正在引用/);
  return { api, view, onNotify };
}

async function choose() {
  const user = userEvent.setup();
  await user.click(button(switchName));
  expect(select()).toHaveValue("");
  expect(screen.queryByText("竹海 01")).toBeNull();
  expect(button("预览更换")).toBeDisabled();
  await user.selectOptions(select(), target.id);
  expect(within(screen.getByRole("dialog")).getByText(target.absPath)).toBeVisible();
  expect(button("预览更换")).toBeDisabled();
  await user.click(button("全选当前结果（2）"));
  await user.click(button("预览更换"));
  return user;
}

it("shows only known native active targets of the same major from a different directory", () => {
  expect(switchTargets(old, [
    old, { ...target, major: 17 }, { ...target, state: "missing" }, { ...target, needsRebind: true },
    { ...target, absPath: old.absPath }, { ...target, rosetta: true }, { ...target, verifiedAtMs: null },
    { ...target, recoverable: true }, target,
  ])).toEqual([target]);
  expect(switchTargets({ ...old, major: undefined }, [target])).toEqual([]);
});

it("keeps read-only and single-runtime references free of bulk actions", async () => {
  const { view, api } = await display(false);
  expect(screen.queryByText(switchName)).toBeNull();
  expect(api.switchRuntimes).not.toHaveBeenCalled();
  view.unmount();
  await display(true, 3, []);
  expect(screen.queryByText(switchName)).toBeNull();
});

it("makes the exact next-launch selection explicit and confirms a server preview only once", async () => {
  const { api, onNotify } = await display();
  const user = await choose();
  const draft = { fromRuntimeId: old.id, toRuntimeId: target.id, instanceIds: [rows[0]!.instanceId, rows[2]!.instanceId] };
  expect(api.switchRuntimes).toHaveBeenCalledTimes(1);
  expect(api.switchRuntimes).toHaveBeenCalledWith({ ...draft, confirm: false }, expect.any(AbortSignal));
  expect(screen.getByText("当前进程不变")).toBeVisible();
  expect(within(screen.getByRole("dialog")).queryByRole("checkbox")).toBeNull();
  await user.click(button("返回修改"));
  expect(select()).toHaveValue(target.id);
  expect(within(screen.getByRole("dialog")).getAllByRole("checkbox", { checked: true })).toHaveLength(2);
  await user.click(button("预览更换"));
  await user.click(button(applyName));
  expect(api.switchRuntimes).toHaveBeenCalledTimes(3);
  expect(api.switchRuntimes).toHaveBeenLastCalledWith({ ...draft, confirm: true, planHash: hash }, expect.any(AbortSignal));
  expect(onNotify).toHaveBeenCalledWith(expect.stringContaining("已更换 2 个实例"));
  expect(api.listRuntimes).toHaveBeenCalledTimes(2);
  expect(screen.queryByRole("dialog")).toBeNull();
});

it("retains selected rows across filters and enforces the 20-instance limit", async () => {
  const { api } = await display(true, 24);
  fireEvent.click(button(switchName));
  expect(button("全选当前结果（23）")).toBeDisabled();
  const filter = screen.getByRole("searchbox", { name: "筛选可更换的实例" });
  fireEvent.change(filter, { target: { value: "竹海 0" } });
  fireEvent.click(button("全选当前结果（9）"));
  fireEvent.change(filter, { target: { value: "竹海 1" } });
  fireEvent.click(button("全选当前结果（10）"));
  fireEvent.change(filter, { target: { value: "竹海 2" } });
  fireEvent.click(within(screen.getByRole("dialog")).getAllByRole("checkbox")[0]!);
  expect(screen.getByText("已选 20 个（含筛选外 19 个）")).toBeVisible();
  expect(within(screen.getByRole("dialog")).getAllByRole("checkbox")[1]).toBeDisabled();
  fireEvent.click(button("清空选择"));
  expect(within(screen.getByRole("dialog")).getAllByRole("checkbox")[1]).toBeEnabled();
  expect(api.switchRuntimes).not.toHaveBeenCalled();
});

it.each(["target", "order", "confirm", "hash"])("rejects a mismatched preview (%s)", async kind => {
  const { api } = await display();
  api.switchRuntimes.mockImplementationOnce(async input => {
    const result = reply(input);
    if (kind === "target") result.toRuntimeId = "different";
    if (kind === "confirm") result.applied = true;
    if (kind === "order") result.items.reverse();
    if (kind === "hash") result.planHash = "incomplete";
    return result;
  });
  await choose();
  expect(await screen.findByRole("alert")).toHaveTextContent("无法预览");
  expect(screen.queryByText(applyName)).toBeNull();
  expect(api.switchRuntimes).toHaveBeenCalledTimes(1);
});

it.each([409, 403, 0])("drops the confirmation and re-reads bindings when apply fails (%i)", async status => {
  const { api, onNotify } = await display();
  const user = await choose();
  api.switchRuntimes.mockRejectedValueOnce(status ? new ApiError({ status, code: "FAIL", message: "private" }) : new Error());
  await user.click(button(applyName));
  expect(await screen.findByRole("alert")).toHaveTextContent(status === 409 ? "已变化" : status ? "管理员" : "无法确认");
  expect(screen.queryByText(applyName)).toBeNull();
  expect(screen.queryByText("private")).toBeNull();
  await user.click(button("返回引用列表"));
  expect(await screen.findByText(switchName)).toBeVisible();
  expect(api.runtimeReferences).toHaveBeenCalledTimes(2);
  expect(api.switchRuntimes).toHaveBeenCalledTimes(2);
  expect(onNotify).not.toHaveBeenCalled();
});

it("guards a pending apply against double submission and Escape", async () => {
  const { api, onNotify } = await display();
  await choose();
  let resolve!: () => void;
  api.switchRuntimes.mockImplementationOnce(input => new Promise(done => { resolve = () => done(reply(input)); }));
  fireEvent.click(button(applyName));
  fireEvent.keyDown(document, { key: "Escape" });
  expect(button("正在更换…")).toBeDisabled();
  fireEvent.click(button("正在更换…"));
  expect(api.switchRuntimes).toHaveBeenCalledTimes(2);
  resolve();
  await waitFor(() => expect(onNotify).toHaveBeenCalledTimes(1));
});

it("never transparently replays a switch POST", async () => {
  const send = vi.fn(async (_url: string | URL | Request, _init?: RequestInit) => { throw new Error("lost connection"); });
  const api = new ApiClient({ tokenProvider: () => "test", fetchImpl: send });
  const input: RuntimeSwitchRequest = { fromRuntimeId: old.id, toRuntimeId: target.id,
    instanceIds: [rows[0]!.instanceId], confirm: true, planHash: hash };
  await expect(api.switchRuntimes(input)).rejects.toBeTruthy();
  expect(send).toHaveBeenCalledTimes(1);
  expect(String(send.mock.calls[0]![0])).toMatch(/\/runtimes\/rebind$/);
  expect(send.mock.calls[0]![1]).toMatchObject({ method: "POST", redirect: "error", cache: "no-store", mode: "same-origin", body: JSON.stringify(input) });
});
