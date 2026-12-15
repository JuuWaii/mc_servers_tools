import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { SseClient, type SseClientOptions } from "./sse";

beforeEach(() => vi.useFakeTimers());
afterEach(() => { vi.useRealTimers(); });

function harness(extra: Partial<SseClientOptions> = {}) {
  const list: { req: RequestInit; port: ReadableStreamDefaultController<Uint8Array> }[] = [];
  const onMessage = vi.fn(), onStatus = vi.fn(), onStreamReset = vi.fn();
  const fetchImpl = vi.fn(async (_url: Parameters<typeof fetch>[0], req?: RequestInit) => {
    return new Response(new ReadableStream<Uint8Array>({ start(port) { list.push({ req: req!, port }); } }),
      { headers: { "content-type": "text/event-stream; charset=utf-8" } });
  });
  const client = new SseClient({ url: "/stream", fetchImpl, onMessage, onStatus, onStreamReset, ...extra });
  client.start();
  const send = async (value: string) => {
    list.at(-1)!.port.enqueue(new TextEncoder().encode(value));
    await vi.advanceTimersByTimeAsync(0);
  };
  return { client, list, onMessage, onStatus, onStreamReset, send };
}

it("skips one backoff without losing the replay cursor or scheduling a second reader", async () => {
  const { list, send, client, onStatus } = harness();
  await send("id: 71\nevent: instance.changed\ndata: {}\n\n");
  list[0]!.port.close();
  await vi.advanceTimersByTimeAsync(0);
  expect(onStatus).toHaveBeenLastCalledWith("reconnecting", expect.objectContaining({ attempt: 1 }));
  client.retryNow();
  client.retryNow();
  await vi.advanceTimersByTimeAsync(2_000);
  expect(list).toHaveLength(2);
  expect(new Headers(list[1]!.req.headers).get("Last-Event-ID")).toBe("71");
  expect(list[0]!.req.signal?.aborted).toBe(true);
  client.stop();
  client.retryNow();
  await vi.advanceTimersByTimeAsync(120_000);
  expect(list[1]!.req.signal?.aborted).toBe(true);
  expect(vi.getTimerCount()).toBe(0);
  expect(list).toHaveLength(2);
});

it("recognizes pings and partial data, then retries a silent connection exactly once", async () => {
  const { client, send, list, onStatus, onMessage } = harness();
  await vi.advanceTimersByTimeAsync(53_000);
  await send(": ping\n\n");
  await vi.advanceTimersByTimeAsync(43_000);
  await send("id: 17\nevent: log.");
  await vi.advanceTimersByTimeAsync(59_999);
  expect(list[0]!.req.signal?.aborted).toBe(false);
  await vi.advanceTimersByTimeAsync(1);
  expect(list[0]!.req.signal?.aborted).toBe(true);
  expect(onStatus).toHaveBeenLastCalledWith("reconnecting", { attempt: 1, error: "60 秒未收到后台响应" });
  await vi.advanceTimersByTimeAsync(1_000);
  expect(list).toHaveLength(2);
  expect(new Headers(list[1]!.req.headers).has("Last-Event-ID")).toBe(false);
  expect(onMessage).not.toHaveBeenCalled();
  client.stop();
  expect(vi.getTimerCount()).toBe(0);
});

it("can resume after retries run out but ignores a late response from the previous reader", async () => {
  let finish!: (response: Response) => void;
  const requests = vi.fn().mockImplementationOnce(() => new Promise<Response>(resolve => { finish = resolve; }))
    .mockResolvedValueOnce(new Response(null, { status: 503 }))
    .mockResolvedValueOnce(new Response(new ReadableStream({ start(c) { c.enqueue(new TextEncoder().encode(": test\n\n")); } })));
  const { onMessage, onStatus, client } = harness({ fetchImpl: requests, maxAttempts: 1 });
  await vi.advanceTimersByTimeAsync(61_000);
  expect(onStatus).toHaveBeenLastCalledWith("closed", expect.objectContaining({ attempt: 2 }));
  client.retryNow();
  await vi.advanceTimersByTimeAsync(0);
  expect(onStatus).toHaveBeenLastCalledWith("connected", { attempt: 0 });
  finish(new Response("id: 999\ndata: {}\n\n", { headers: { "Content-Type": "text/event-stream" } }));
  await vi.advanceTimersByTimeAsync(2_000);
  expect(requests).toHaveBeenCalledTimes(3);
  expect(onMessage).not.toHaveBeenCalled();
  expect(client.currentLastEventId).toBeNull();
  client.stop();
});

it("accepts the reset envelope and zero cursor sent on a new empty buffer", async () => {
  const { send, list, client, onStreamReset } = harness();
  await send('id: 98\ndata: {}\n\nid: 0\nevent: stream.reset\ndata: {"seq":0,"data":{"firstSeq":1}}\n\n');
  expect(onStreamReset).toHaveBeenCalledWith(1, expect.any(String));
  list[0]!.port.close();
  await vi.advanceTimersByTimeAsync(1_000);
  expect(new Headers(list[1]!.req.headers).get("Last-Event-ID")).toBe("0");
  await send('id: 4\nevent: stream.reset\ndata: {"firstSeq":5}\n\n');
  expect(onStreamReset).toHaveBeenLastCalledWith(5, expect.any(String));
  client.stop();
});

it("does not treat an HTML login or proxy page as a connected stream", async () => {
  const { client, onStatus, onMessage } = harness({
    fetchImpl: async () => new Response("login", { headers: { "Content-Type": "text/html" } }),
  });
  await vi.advanceTimersByTimeAsync(0);
  expect(onStatus).toHaveBeenLastCalledWith("reconnecting", expect.objectContaining({ error: "后台没有返回实时数据流" }));
  expect(onMessage).not.toHaveBeenCalled();
  client.stop();
});

it("keeps the old epoch until the reset frame arrives, even with a break after headers", async () => {
  const old = "22333333-4545-4444-8000-555555555555";
  const fresh = "aa333333-4545-4444-8000-555555555555";
  const seen: [string | null, string | null][] = [];
  const { client, onStreamReset } = harness({
    fetchImpl: async (_url, req) => {
      const headers = new Headers(req?.headers);
      seen.push([headers.get("X-BlockIsle-Event-Epoch"), headers.get("Last-Event-ID")]);
      const body = ["id: 12\ndata: {}\n\n", "", 'id: 0\nevent: stream.reset\ndata: {"data":{"firstSeq":1}}\n\n', ":ok\n\n"];
      return new Response(body[seen.length - 1], { headers: { "Content-Type": "text/event-stream",
        "X-BlockIsle-Event-Epoch": seen.length === 1 ? old : fresh } });
    },
  });
  await vi.advanceTimersByTimeAsync(4_100);
  expect(seen).toEqual([[null, null], [old, "12"], [old, "12"], [fresh, "0"]]);
  expect(onStreamReset).toHaveBeenCalledOnce();
  client.stop();
});
