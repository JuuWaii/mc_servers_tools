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

async function openHome(topics?: boolean, downloadSummary?: boolean) {
  const streams: { url: string; headers: Headers; signal: AbortSignal }[] = [];
  let stream!: ReadableStreamDefaultController<Uint8Array>;
  const list = vi.fn(() => Response.json({ items: [] }));
  vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
    if (url === "/health") return Response.json({ app: "mc001-backend" });
    if (url === "/api/v1/meta") return Response.json({
      capabilities: { events: { sse: true, topics, downloadSummary }, instances: { create: true } },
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
  const activity = (reading: unknown) => act(async () => {
    const data = typeof reading === "string" ? reading : JSON.stringify(reading);
    stream.enqueue(new TextEncoder().encode(`event: downloads.summary\ndata: ${data}\n\n`));
  });
  return { list, streams, emit, reconnect, activity, disconnect: () => act(async () => stream.close()), unmount: view.unmount };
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

it("shows scoped speed and progress without reopening the stream, changing the instance cursor or polling the list", async () => {
  const hidden = vi.spyOn(document, "hidden", "get").mockReturnValue(false);
  const { list, streams, emit, activity, disconnect } = await openHome(true, true);
  expect(streams[0]?.url).toBe("/api/v1/events?topics=instance,downloads.summary");
  const button = screen.getByRole("button", { name: "下载中心" });
  const active = { active: 1, paused: 0, processing: 0, waiting: 0, bytesPerSecond: 1048576,
    progress: { scope: "file", receivedBytes: 100, totalBytes: 400 } };
  await emit("instance.state", 39);
  await advance(500);
  expect(list).toHaveBeenCalledTimes(2);
  await activity(active);
  expect(button).toHaveTextContent("1.0 MiB/s");
  expect(button).toHaveTextContent("25%");
  expect(button).toHaveAccessibleDescription("正在下载 1 项 · 当前文件已接收 25% · 1.0 MiB/s");
  for (let i = 0; i < 25; i++) await activity({ ...active, active: 2, waiting: 1, bytesPerSecond: null });
  expect(button).toHaveTextContent("速度采样中");
  expect(button).not.toHaveTextContent(/%|MiB/);
  expect(button).toHaveAccessibleDescription("正在下载 2 项 · 排队 1 项");
  await advance(1500);
  expect(list).toHaveBeenCalledTimes(2);
  expect(streams).toHaveLength(1);
  hidden.mockReturnValue(true);
  fireEvent(document, new Event("visibilitychange"));
  await activity({ active: 0, paused: 1, processing: 0, waiting: 0, bytesPerSecond: null });
  expect(button).not.toHaveTextContent("已暂停");
  hidden.mockReturnValue(false);
  fireEvent(document, new Event("visibilitychange"));
  expect(button).toHaveTextContent("已暂停");
  await activity(null);
  expect(button).toHaveTextContent(/^下载中心$/);
  await activity(active);
  await activity("{malformed");
  expect(button).toHaveTextContent(/^下载中心$/);
  await activity(active);
  await disconnect();
  expect(button).toHaveTextContent(/^下载中心$/);
  await advance(1000);
  expect(streams).toHaveLength(2);
  expect(streams[1]?.headers.get("Last-Event-ID")).toBe("39");
});

it("ignores the download hint on a server without topic support", async () => {
  const { streams, activity } = await openHome(false, true);
  expect(streams[0]?.url).toBe("/api/v1/events");
  await activity({ active: 1, paused: 0, waiting: 0, processing: 0, bytesPerSecond: 10 });
  expect(screen.getByRole("button", { name: "下载中心" })).toHaveTextContent(/^下载中心$/);
});
