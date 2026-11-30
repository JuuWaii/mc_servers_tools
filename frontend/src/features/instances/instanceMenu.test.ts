import { act, renderHook } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { INSTANCE_MENU_EVENT, useInstanceMenu, type InstanceMenuAction } from "./instanceMenu";

const action = (instanceId: string, name: InstanceMenuAction) =>
  window.dispatchEvent(new CustomEvent(INSTANCE_MENU_EVENT, { detail: { instanceId, action: name } }));

afterEach(() => {
  vi.unstubAllGlobals();
  window.history.replaceState(null, "", "#");
});

it("leaves existing web navigation in place without a native bridge", () => {
  const navigate = vi.fn();
  const { result } = renderHook(() => useInstanceMenu("A", "实例 A", ["core"], navigate));
  expect(result.current).toBe(false);
  act(() => action("A", "core"));
  expect(navigate).not.toHaveBeenCalled();
});

it("limits commands to the active instance and its published capabilities", () => {
  const publish = vi.fn(async (_context: unknown) => true);
  vi.stubGlobal("webkit", { messageHandlers: { setInstanceMenuContext: { postMessage: publish } } });
  window.history.replaceState(null, "", "#/instance/A/overview");
  const navigate = vi.fn();
  const { rerender, unmount } = renderHook(({ id }) => useInstanceMenu(id, "测试实例", ["core"], navigate), {
    initialProps: { id: "A" },
  });
  expect(publish).toHaveBeenLastCalledWith({ instanceId: "A", name: "测试实例", actions: ["core"] });
  act(() => action("A", "logs"));
  act(() => action("B", "core"));
  expect(navigate).not.toHaveBeenCalled();
  act(() => action("A", "core"));
  expect(navigate).toHaveBeenCalledExactlyOnceWith("core");

  window.history.replaceState(null, "", "#/instance/B/overview");
  act(() => action("A", "core"));
  expect(navigate).toHaveBeenCalledTimes(1);
  rerender({ id: "B" });
  expect(publish.mock.calls.map(([context]) => context)).toContain(null);
  expect(publish).toHaveBeenLastCalledWith({ instanceId: "B", name: "测试实例", actions: ["core"] });
  act(() => action("B", "core"));
  expect(navigate).toHaveBeenCalledTimes(2);

  unmount();
  expect(publish).toHaveBeenLastCalledWith(null);
  act(() => action("B", "core"));
  expect(navigate).toHaveBeenCalledTimes(2);
});
