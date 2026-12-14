import { act, cleanup, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { useVisibleRead } from "./useVisibleRead";

let hidden = false;
const visibility = async (value: boolean) => {
  await act(async () => {
    hidden = value;
    document.dispatchEvent(new Event("visibilitychange"));
  });
};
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

it.each([2000, 3000, 5000])("pauses %d ms reads for a hidden minute and refreshes immediately on return", async interval => {
  const load = vi.fn(async () => "current");
  const view = renderHook(() => useVisibleRead(load, [], { interval }));
  await advance(0);
  await advance(60_000);
  const foreground = load.mock.calls.length;
  expect(foreground).toBe(1 + 60_000 / interval);
  await visibility(true);
  await advance(60_000);
  expect(load).toHaveBeenCalledTimes(foreground);
  await visibility(false);
  expect(load).toHaveBeenCalledTimes(foreground + 1);
  expect(view.result.current[0].data).toBe("current");
  await advance(interval);
  expect(load).toHaveBeenCalledTimes(foreground + 2);
});

it("defers the first read when hidden and only polls a pending snapshot", async () => {
  hidden = true;
  const load = vi.fn().mockResolvedValueOnce("running").mockResolvedValue("succeeded");
  const view = renderHook(() => useVisibleRead(load, [], {
    interval: state => state.data === "running" ? 3000 : undefined,
  }));
  await advance(60_000);
  expect(load).not.toHaveBeenCalled();
  await visibility(false);
  expect(view.result.current[0].data).toBe("running");
  await advance(3000);
  expect(view.result.current[0].data).toBe("succeeded");
  await advance(60_000);
  expect(load).toHaveBeenCalledTimes(2);
});

it("queues one refresh behind an outstanding read and skips the invalidated result", async () => {
  let finish!: (value: string) => void;
  let finishRefresh!: (value: string) => void;
  const load = vi.fn()
    .mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }))
    .mockImplementationOnce(() => new Promise(resolve => { finishRefresh = resolve; }));
  const view = renderHook(() => useVisibleRead(load, [], { interval: 2000 }));
  await advance(5000);
  await visibility(true);
  await visibility(false);
  act(() => { view.result.current[1](); view.result.current[1](); });
  expect(load).toHaveBeenCalledTimes(1);
  await act(async () => finish("older snapshot"));
  expect(load).toHaveBeenCalledTimes(2);
  expect(view.result.current[0].data).toBeNull();
  await act(async () => finishRefresh("fresh snapshot"));
  expect(view.result.current[0].data).toBe("fresh snapshot");
});

it("aborts on query change and cannot publish a late result from a prior instance or filter", async () => {
  let finishOld!: (value: string) => void;
  const load = vi.fn((query: string, _signal: AbortSignal) =>
    query === "A/queued" ? new Promise(resolve => { finishOld = resolve; }) : Promise.resolve(query));
  const view = renderHook(({ query }) => useVisibleRead(signal => load(query, signal), [query]),
    { initialProps: { query: "A/queued" } });
  view.rerender({ query: "B/running" });
  await advance(0);
  expect(load.mock.calls[0]?.[1].aborted).toBe(true);
  expect(view.result.current[0].data).toBe("B/running");
  await act(async () => finishOld("A/queued"));
  expect(view.result.current[0].data).toBe("B/running");
  view.unmount();
  expect(load.mock.calls[1]?.[1].aborted).toBe(true);
});

it("commits just one loading view before the first result and retains the result during refresh", async () => {
  const render = vi.fn();
  let finish!: (value: string) => void;
  const view = renderHook(() => {
    render();
    return useVisibleRead(() => new Promise<string>(resolve => { finish = resolve; }), []);
  });
  expect(render).toHaveBeenCalledOnce();
  expect(view.result.current[0].status).toBe("loading");
  await act(async () => finish("first"));
  act(() => view.result.current[1]());
  expect(view.result.current[0]).toMatchObject({ status: "loading", data: "first" });
  await act(async () => finish("fresh"));
  expect(view.result.current[0]).toMatchObject({ status: "success", data: "fresh" });
});
