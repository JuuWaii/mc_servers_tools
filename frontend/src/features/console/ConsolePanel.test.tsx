import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import type { ApiClient } from "../../api/client";
import type { InstanceDetail } from "../../api/types";
import { ConsolePanel } from "./ConsolePanel";

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const line = (seq: number, text: string) => ({ seq, tsMs: 123, level: "info", line: text });
const tick = (ms = 0) => act(() => vi.advanceTimersByTimeAsync(ms));

async function open() {
  let stream!: ReadableStreamDefaultController<Uint8Array>;
  const requests: RequestInit[] = [];
  const listLogs = vi.fn().mockResolvedValueOnce({ items: [line(1, "旧历史")], dropped: 3 })
    .mockResolvedValue({ items: [line(1, "新历史")], dropped: 0 });
  const api = { authHeaders: () => ({}), listLogs } as unknown as ApiClient;
  const instance = { id: "demo", state: "stopped" } as InstanceDetail;
  vi.stubGlobal("fetch", async (url: string, req: RequestInit) => {
    if (!url.includes("/demo/logs/stream?")) throw new Error("unexpected request");
    requests.push(req);
    return new Response(new ReadableStream<Uint8Array>({ start(c) { stream = c; } }));
  });
  const view = render(<ConsolePanel api={api} meta={null} instance={instance}
    onNotify={vi.fn()} canOperate={false} players={[]} />);
  await tick();
  const send = (event: string, seq: number, data: unknown) => act(async () => {
    stream.enqueue(new TextEncoder().encode("id: " + seq + "\nevent: " + event
      + "\ndata: " + JSON.stringify({ data }) + "\n\n"));
  });
  return { listLogs, view, requests, send, close: () => act(async () => stream.close()) };
}

it("resets old, batched, paused and hidden rows before accepting reused line numbers", async () => {
  const { listLogs, send } = await open();
  expect(screen.getByText("旧历史")).toBeVisible();
  await send("log.line", 32, line(32, "旧日志"));
  await tick(81);
  fireEvent.click(screen.getByText("清空视图"));
  await send("log.line", 33, line(33, "上轮内容"));
  await tick(81);
  fireEvent.click(screen.getByText("暂停跟随"));
  await send("log.line", 34, line(34, "旧的未显示内容"));
  await send("stream.reset", 0, { firstSeq: 1 });
  await send("log.line", 1, line(1, "新历史"));
  await send("log.line", 2, line(2, "新日志"));
  await tick(100);
  expect(listLogs).toHaveBeenCalledTimes(2);
  expect(screen.getByText("新历史")).toBeVisible();
  expect(screen.getByText("新日志")).toBeVisible();
  expect(screen.queryByText(/旧|上轮内容/)).toBeNull();
  expect(screen.getByText("暂停跟随")).toBeVisible();
});

it("retries logs immediately and keeps paused text, sequence and filters", async () => {
  const { requests, send, close, view, listLogs } = await open();
  await send("log.line", 4, line(4, "断开之前"));
  await tick(100);
  fireEvent.change(screen.getByRole("combobox"), { target: { value: "info" } });
  fireEvent.click(screen.getByText("暂停跟随"));
  await close();
  fireEvent.click(screen.getByRole("button", { name: /立即重连日志/ }));
  await tick();
  expect(new Headers(requests[1]!.headers).get("Last-Event-ID")).toBe("4");
  await send("log.line", 5, line(5, "重连之后"));
  await tick(1_600);
  expect(requests).toHaveLength(2);
  expect(listLogs).toHaveBeenCalledOnce();
  expect(screen.getByText("断开之前")).toBeVisible();
  expect(screen.queryByText("重连之后")).toBeNull();
  expect(screen.getByRole("combobox")).toHaveValue("info");
  fireEvent.click(screen.getByText(/回到底部/));
  expect(screen.getByText("重连之后")).toBeVisible();
  view.unmount();
  expect(requests[1]!.signal?.aborted).toBe(true);
});
