import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { App } from "./App";
import { anticipate, FeatureClient, InstancePage, LibraryPage } from "./pages";

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  localStorage.clear();
});

const advance = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));

async function openHome(topics?: boolean) {
  const streams: { url: string; headers: Headers; signal: AbortSignal }[] = [];
  let stream!: ReadableStreamDefaultController<Uint8Array>;
  const list = vi.fn(() => Response.json({ items: [] }));
  vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
    if (url === "/health") return Response.json({ app: "mc001-backend" });
    if (url === "/api/v1/meta") return Response.json({
      capabilities: { events: { sse: true, topics }, instances: { create: true } },
    });
    if (url === "/api/v1/instances?limit=200") return list();
    if (!url.startsWith("/api/v1/events")) throw new Error("unexpected request");
    streams.push({ url, headers: new Headers(init.headers), signal: init.signal! });
    return new Response(new ReadableStream<Uint8Array>({ start(c) { stream = c; } }));
  });
  const view = render(<App />);
  await advance(0);
  expect(screen.getByText("创建你的第一台服务器")).toBeVisible();
  expect(list).toHaveBeenCalledOnce();
  const emit = (topic: string, seq: number) => act(async () => {
    stream.enqueue(new TextEncoder().encode(
      `id: ${seq}\nevent: ${topic}\ndata: ${JSON.stringify({ seq, topic })}\n\n`,
    ));
  });
  const reconnect = async () => {
    await act(async () => stream.close());
    await advance(1000);
  };
  return { list, streams, emit, reconnect, disconnect: () => act(async () => stream.close()), unmount: view.unmount };
}

it("subscribes only to instance changes and recovers a gap even before the first matching event", async () => {
  const { list, streams, emit, reconnect, unmount } = await openHome(true);
  expect(streams[0]?.url).toBe("/api/v1/events?topics=instance");
  await advance(500);
  expect(list).toHaveBeenCalledOnce();
  await reconnect();
  expect(streams[1]?.headers.has("Last-Event-ID")).toBe(false);
  await advance(350);
  expect(list).toHaveBeenCalledTimes(2);
  await emit("instance.state", 71);
  await emit("instance.javaBinding.changed", 84);
  await advance(350);
  expect(list).toHaveBeenCalledTimes(3);
  await reconnect();
  expect(streams[2]?.headers.get("Last-Event-ID")).toBe("84");
  expect(streams.every(s => s.url === "/api/v1/events?topics=instance")).toBe(true);
  await advance(500);
  expect(list).toHaveBeenCalledTimes(3);
  await emit("stream.reset", 2085);
  await advance(350);
  expect(list).toHaveBeenCalledTimes(4);
  unmount();
  expect(streams.at(-1)?.signal.aborted).toBe(true);
});

it("keeps the stream through a hidden interval and refreshes once on return", async () => {
  const hidden = vi.spyOn(document, "hidden", "get").mockReturnValue(false);
  const { list, streams, emit } = await openHome(true);
  hidden.mockReturnValue(true);
  fireEvent(document, new Event("visibilitychange"));
  await emit("instance.renamed", 9);
  await advance(5000);
  expect(list).toHaveBeenCalledOnce();
  expect(streams[0]?.signal.aborted).toBe(false);
  hidden.mockReturnValue(false);
  fireEvent(document, new Event("visibilitychange"));
  await advance(500);
  expect(list).toHaveBeenCalledTimes(2);
  expect(streams).toHaveLength(1);
});

it("keeps the original unfiltered URL on a server without topic support", async () => {
  const { list, streams, emit } = await openHome();
  expect(streams[0]?.url).toBe("/api/v1/events");
  await emit("log.line", 1);
  await advance(500);
  expect(list).toHaveBeenCalledOnce();
  await emit("instance.created", 2);
  await advance(350);
  expect(list).toHaveBeenCalledTimes(2);
});

it("ignores passing pointers, cancelled gestures, detached targets and hidden-page hovers", async () => {
  const client = vi.spyOn(FeatureClient, "preload").mockResolvedValue();
  const page = vi.spyOn(InstancePage, "preload").mockResolvedValue();
  const view = render(<button {...anticipate("instance")}>岛</button>);
  const button = screen.getByRole("button");
  fireEvent.pointerOver(button);
  await advance(40);
  fireEvent.pointerOut(button);
  await advance(200);
  fireEvent.pointerOver(button);
  fireEvent.pointerCancel(button);
  await advance(200);
  fireEvent.pointerOver(button);
  fireEvent(document, new Event("visibilitychange"));
  await advance(200);
  fireEvent.pointerOver(button, { pointerType: "touch" });
  fireEvent.pointerDown(button, { pointerType: "touch", button: 0 });
  await advance(200);
  fireEvent.pointerOver(button);
  view.unmount();
  await advance(200);
  expect(client).not.toHaveBeenCalled();
  expect(page).not.toHaveBeenCalled();
});

it("warms both chunks on deliberate hover, immediate mouse press or keyboard focus", async () => {
  const client = vi.spyOn(FeatureClient, "preload").mockResolvedValue();
  const page = vi.spyOn(LibraryPage, "preload").mockResolvedValue();
  render(<button {...anticipate("library")}>资源库</button>);
  const button = screen.getByRole("button");
  fireEvent.pointerOver(button);
  await advance(150);
  expect(page).toHaveBeenCalledOnce();
  fireEvent.pointerOver(button);
  fireEvent.pointerDown(button, { pointerType: "mouse", button: 0 });
  expect(page).toHaveBeenCalledTimes(2);
  fireEvent.focus(button);
  expect(page).toHaveBeenCalledTimes(3);
  await advance(150);
  expect(client).toHaveBeenCalledTimes(3);
  expect(page).toHaveBeenCalledTimes(3);
});

it("reconnects the status bar on demand, leaving a single subscription with its previous cursor", async () => {
  const { list, streams, emit, disconnect } = await openHome(true);
  await emit("instance.changed", 35);
  await advance(500);
  await disconnect();
  const retry = screen.getByRole("button", { name: "立即重连实例状态" });
  fireEvent.click(retry);
  await advance(0);
  expect(screen.queryByRole("button", { name: "立即重连实例状态" })).not.toBeInTheDocument();
  expect(streams[1]?.headers.get("Last-Event-ID")).toBe("35");
  await emit("stream.dropped", 36);
  await advance(1_500);
  expect(streams).toHaveLength(2);
  expect(list).toHaveBeenCalledTimes(3);
});
