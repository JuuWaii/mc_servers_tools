import { createHash, webcrypto } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createDownloadBatch, DownloadError, type DownloadOptions, type DownloadProgress } from "./engine";

const signal = () => new AbortController().signal;
const one = { connections: 1, retryInterrupted: false } as const;
const bytes = (n: number) => Uint8Array.of(80, 75, 3, 4, n);
const mod = (n: number) => ({
  project: "Project" + n, version: "Version" + n, title: n + ".jar", client: "required" as const,
  size: 5, sha512: createHash("sha512").update(bytes(n)).digest("hex"),
});
const url = (n: number) => "https://cdn.modrinth.com/data/Project" + n + "/versions/Version" + n + "/" + n + ".jar";
const get = vi.fn<(url: string, init: RequestInit) => Promise<Response>>();
const calls = () => get.mock.calls.map(([address]) => address);
function reply(n: number, body: BodyInit, status = 200, headers?: HeadersInit) {
  return Object.defineProperties(new Response(body, { status, headers }), {
    url: { value: url(n) }, type: { value: "cors", configurable: true },
  });
}
const ok = (n: number, offset = 0) => offset
  ? reply(n, bytes(n).slice(offset), 206, { "content-range": "bytes " + offset + "-4/5" })
  : reply(n, bytes(n));
const busy = (n: number, status: number, after?: string) =>
  reply(n, "private response", status, after === undefined ? {} : { "Retry-After": after });
function cut(n: number) {
  let sent = false;
  return reply(n, new ReadableStream<Uint8Array>({
    pull(c) {
      if (sent) c.error(new TypeError("private interruption"));
      else { sent = true; c.enqueue(bytes(n).slice(0, 2)); }
    },
  }, { highWaterMark: 0 }));
}
function holdResponses() {
  const pending = new Map<string, (response: Response) => void>();
  get.mockImplementation(address => new Promise(resolve => pending.set(address, resolve)));
  return (n: number, response = ok(n)) => {
    const send = pending.get(url(n))!;
    pending.delete(url(n));
    send(response);
  };
}

beforeEach(() => {
  vi.stubGlobal("crypto", webcrypto);
  vi.stubGlobal("fetch", get);
});
afterEach(() => {
  get.mockReset();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("live player download lanes", () => {
  it("fills 1 → 4 immediately and drains to 1 including the outstanding SHA-512 check", async () => {
    const send = holdResponses();
    let finishHash!: (digest: ArrayBuffer) => void;
    vi.spyOn(webcrypto.subtle, "digest").mockImplementationOnce(() => new Promise(resolve => { finishHash = resolve; }));
    const batch = createDownloadBatch([1, 2, 3, 4, 5, 6].map(mod), one);
    expect(batch.setConnections(4)).toBe(false);
    const run = batch.run(signal());
    for (const n of [0, 3, 5, NaN, 1.5, "4", null, true, { connections: 4, retryInterrupted: true }]) {
      expect(batch.setConnections(n as DownloadOptions["connections"])).toBe(false);
    }
    expect(calls()).toEqual([url(1)]);
    send(1);
    await vi.waitFor(() => expect(finishHash).toBeTypeOf("function"));
    expect(batch.snapshot().items[0]?.status).toBe("verifying");
    expect(batch.setConnections(4)).toBe(true);
    expect(calls()).toEqual([1, 2, 3, 4].map(url));
    for (const n of [2, 4, 1] as const) expect(batch.setConnections(n)).toBe(true);
    send(4); send(3); send(2);
    await vi.waitFor(() => expect(batch.snapshot().verified).toBe(3));
    expect(get).toHaveBeenCalledTimes(4);
    finishHash(Uint8Array.from(Buffer.from(mod(1).sha512, "hex")).buffer);
    await vi.waitFor(() => expect(calls()).toEqual([1, 2, 3, 4, 5].map(url)));
    send(5);
    await vi.waitFor(() => expect(get).toHaveBeenCalledTimes(6));
    send(6);
    expect(await run).toMatchObject({ verified: 6, failed: 0, transferredBytes: 30 });
    expect(get.mock.calls.every(([, init]) => !init.signal?.aborted)).toBe(true);
    expect(batch.setConnections(2)).toBe(false);
    const saving = batch.savePieces(signal());
    expect(batch.setConnections(4)).toBe(false);
    expect(await saving).toHaveLength(6);
    const zip = batch.zip(signal());
    expect(batch.setConnections(4)).toBe(false);
    await zip;
    batch.dispose();
    expect(batch.setConnections(1)).toBe(false);
    expect(get).toHaveBeenCalledTimes(6);
  });

  it("joins late workers, keeps exclusivity and resets the lane count without enabling retries", async () => {
    const send = holdResponses();
    const batch = createDownloadBatch([1, 2, 3, 4].map(mod), one);
    const run = batch.run(signal());
    expect(batch.setConnections(4)).toBe(true);
    send(1);
    await vi.waitFor(() => expect(batch.snapshot().verified).toBe(1));
    await expect(createDownloadBatch([mod(5)]).run(signal())).rejects.toThrow(DownloadError);
    send(2, cut(2)); send(3, cut(3)); send(4);
    expect(await run).toMatchObject({ verified: 2, failed: 2, receivedBytes: 14 });
    const again = batch.run(signal());
    expect(calls().slice(4)).toEqual([url(2)]);
    send(2, ok(2, 2));
    await vi.waitFor(() => expect(get).toHaveBeenCalledTimes(6));
    send(3, ok(3, 2));
    expect(await again).toMatchObject({ verified: 4, transferredBytes: 20 });
    expect(get.mock.calls.slice(4).map(([, init]) => init.headers)).toEqual([{ Range: "bytes=2-" }, { Range: "bytes=2-" }]);
  });

  it("resizes from synchronous progress callbacks without recursion, overtaking or duplicate GETs", async () => {
    const ids = [1, 2, 3, 4, 5, 6];
    const batch = createDownloadBatch(ids.map(mod), one);
    get.mockImplementation(async address => ok(ids.find(n => url(n) === address)!));
    const adjustments: boolean[] = [];
    let nested = false, reporting = false;
    let reentry: Promise<unknown> | undefined;
    const result = await batch.run(signal(), p => {
      if (reporting) nested = true;
      reporting = true;
      if (!reentry) {
        reentry = batch.run(signal()).catch(error => error);
        adjustments.push(batch.setConnections(2), batch.setConnections(1));
      } else if (p.items[1]?.status === "downloading" && adjustments.length === 2) {
        adjustments.push(batch.setConnections(4));
      }
      reporting = false;
    });
    expect(await reentry).toBeInstanceOf(DownloadError);
    expect(adjustments).toEqual([true, true, true]);
    expect(nested).toBe(false);
    expect(result.verified).toBe(6);
    expect(calls()).toEqual(ids.map(url));
  });

  it("returns an unissued row to the cursor on a synchronous downshift", async () => {
    const send = holdResponses();
    const batch = createDownloadBatch([1, 2, 3].map(mod), one);
    const run = batch.run(signal(), p => {
      if (p.items[1]?.status === "downloading") batch.setConnections(1);
    });
    expect(batch.setConnections(4)).toBe(true);
    expect(calls()).toEqual([url(1)]);
    expect(batch.snapshot().items.map(item => item.status)).toEqual(["downloading", "queued", "queued"]);
    send(1);
    await vi.waitFor(() => expect(calls()).toEqual([url(1), url(2)]));
    send(2);
    await vi.waitFor(() => expect(get).toHaveBeenCalledTimes(3));
    send(3);
    expect((await run).verified).toBe(3);
    expect(calls()).toEqual([1, 2, 3].map(url));
  });

  it("aborts all newly admitted files and ignores a late 429 from the previous run", async () => {
    const send = holdResponses();
    const batch = createDownloadBatch([1, 2, 3, 4, 5].map(mod), one);
    const controller = new AbortController();
    const run = batch.run(controller.signal);
    expect(batch.setConnections(4)).toBe(true);
    controller.abort();
    expect(batch.setConnections(2)).toBe(false);
    await expect(run).rejects.toMatchObject({ name: "AbortError" });
    expect(get).toHaveBeenCalledTimes(4);
    expect(get.mock.calls.every(([, init]) => init.signal?.aborted)).toBe(true);
    expect(batch.snapshot().items.every(item => item.status === "queued")).toBe(true);
    const next = holdResponses();
    const again = batch.run(signal());
    send(2, busy(2, 429, "600"));
    send(1); send(3); send(4);
    expect(calls().slice(4)).toEqual([url(1)]);
    expect(batch.setConnections(4)).toBe(true);
    for (const n of [1, 2, 3, 4]) next(n);
    await vi.waitFor(() => expect(get).toHaveBeenCalledTimes(9));
    next(5);
    expect((await again).verified).toBe(5);
    expect(batch.snapshot()).not.toHaveProperty("sourceBusy");
  });

  it("limits simultaneous due retries after a downshift and never renews the four retries", async () => {
    vi.useFakeTimers();
    const ids = [1, 2, 3, 4, 5, 6];
    const batch = createDownloadBatch(ids.map(mod), { connections: 4, retryInterrupted: true });
    get.mockImplementation(async address => cut(ids.find(n => url(n) === address)!));
    const run = batch.run(signal());
    await vi.advanceTimersByTimeAsync(1999);
    expect(calls()).toEqual(ids.map(url));
    expect(batch.snapshot().items.filter(item => item.autoRetry === "waiting")).toHaveLength(4);
    const send = holdResponses();
    expect(batch.setConnections(1)).toBe(true);
    await vi.advanceTimersByTimeAsync(1);
    expect(calls().slice(6)).toEqual([url(1)]);
    expect(batch.setConnections(4)).toBe(true);
    expect(calls().slice(6)).toEqual([1, 2, 3, 4].map(url));
    expect(batch.setConnections(2)).toBe(true);
    for (const n of [4, 3, 2, 1]) send(n, ok(n, 2));
    const result = await run;
    expect(result).toMatchObject({ verified: 4, failed: 2, transferredBytes: 24 });
    expect(result.items.filter(item => item.autoRetry === "attempted")).toHaveLength(4);
    expect(get.mock.calls.slice(6).map(([, init]) => init.headers)).toEqual(Array(4).fill({ Range: "bytes=2-" }));
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each(["abort", "dispose", "throw"])("does not launch a queued upshift after %s inside progress", async mode => {
    const batch = createDownloadBatch([1, 2, 3, 4].map(mod), one);
    const controller = new AbortController();
    get.mockResolvedValueOnce(ok(1));
    const result = batch.run(controller.signal, p => {
      if (p.items[0]?.status !== "verifying") return;
      batch.setConnections(4);
      if (mode === "abort") controller.abort();
      else if (mode === "dispose") batch.dispose();
      else throw new Error("private");
    });
    await expect(result).rejects.toThrow(mode === "throw" ? /进度/ : /取消/);
    expect(batch.setConnections(4)).toBe(false);
    expect(get).toHaveBeenCalledOnce();
    expect(batch.snapshot().verified).toBe(0);
  });
});

describe("trusted source backpressure", () => {
  it.each([429, 503])("HTTP %i stops fresh requests, preserves offsets and resets only on manual run", async status => {
    vi.useFakeTimers();
    const batch = createDownloadBatch([1, 2, 3].map(mod), one);
    const restoring = batch.restore([1, 2].map(n => ({
      project: mod(n).project, bytes: bytes(n).slice(0, 2), tagHash: null,
    })), signal());
    expect(batch.setConnections(4)).toBe(false);
    await restoring;
    const now = Date.now();
    get.mockResolvedValueOnce(busy(1, status, "15"));
    const result = await batch.run(signal());
    expect(result).toMatchObject({ sourceBusy: status, retryAtMs: now + 15000, failed: 1, transferredBytes: 0 });
    expect(result.items.map(item => [item.status, item.bytes])).toEqual([["failed", 2], ["queued", 2], ["queued", 0]]);
    expect(batch.snapshot()).toEqual(result);
    expect(batch.setConnections(4)).toBe(false);
    expect((await batch.savePieces(signal())).map(piece => piece.blob.size)).toEqual([2, 2]);
    await vi.advanceTimersByTimeAsync(60000);
    expect(get).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);

    get.mockResolvedValueOnce(ok(1, 2)).mockResolvedValueOnce(ok(2, 2)).mockResolvedValueOnce(ok(3));
    const again = batch.run(signal());
    expect(batch.snapshot()).not.toHaveProperty("sourceBusy");
    expect(batch.snapshot()).not.toHaveProperty("retryAtMs");
    expect(await again).toMatchObject({ verified: 3, receivedBytes: 15, transferredBytes: 11 });
    expect(get.mock.calls.map(([, init]) => init.headers)).toEqual([
      { Range: "bytes=2-" }, { Range: "bytes=2-" }, { Range: "bytes=2-" }, undefined,
    ]);
  });

  it("keeps in-flight files, cancels backoff, bars new admissions and honors the latest credible deadline", async () => {
    vi.useFakeTimers();
    const send = holdResponses();
    const batch = createDownloadBatch([1, 2, 3, 4, 5, 6, 7].map(mod), { connections: 2, retryInterrupted: true });
    const history: DownloadProgress[] = [];
    const blocked: boolean[] = [];
    const run = batch.run(signal(), p => {
      history.push(p);
      if (p.sourceBusy) blocked.push(batch.setConnections(4));
    });
    send(1, cut(1));
    await vi.advanceTimersByTimeAsync(500);
    expect(batch.snapshot().items[0]?.autoRetry).toBe("waiting");
    expect(batch.setConnections(4)).toBe(true);
    expect(calls()).toEqual([1, 2, 3, 4, 5].map(url));
    const deadline = Math.floor(Date.now() / 1000) * 1000 + 45000;
    send(2, busy(2, 503, new Date(deadline).toUTCString()));
    await vi.advanceTimersByTimeAsync(0);
    expect(batch.snapshot()).toMatchObject({ sourceBusy: 503, retryAtMs: deadline });
    expect(get.mock.calls.slice(2).every(([, init]) => !init.signal?.aborted)).toBe(true);
    expect(batch.setConnections(1)).toBe(false);
    send(3, busy(3, 429, "10"));
    send(4, busy(4, 503, "private header"));
    await vi.advanceTimersByTimeAsync(3000);
    expect(get).toHaveBeenCalledTimes(5);
    send(5);
    const result = await run;
    expect(result).toMatchObject({ sourceBusy: 429, retryAtMs: deadline, failed: 4, verified: 1, transferredBytes: 7 });
    expect(result.items[0]).toMatchObject({ status: "failed", bytes: 2 });
    expect(result.items.every(item => !item.autoRetry)).toBe(true);
    expect(result.items.slice(5).map(item => item.status)).toEqual(["queued", "queued"]);
    expect(blocked.length).toBeGreaterThan(0);
    expect(blocked.every(value => !value)).toBe(true);
    expect(JSON.stringify(history)).not.toMatch(/private|https:/);
    expect(vi.getTimerCount()).toBe(0);
    expect(get).toHaveBeenCalledTimes(5);
  });

  it("stops admission even if an automatic Range gets the first 429", async () => {
    vi.useFakeTimers();
    const send = holdResponses();
    const batch = createDownloadBatch([1, 2, 3, 4, 5].map(mod), { connections: 1, retryInterrupted: true });
    const run = batch.run(signal());
    send(1, cut(1));
    await vi.advanceTimersByTimeAsync(2000);
    expect(calls()).toEqual([url(1), url(2)]);
    expect(batch.setConnections(2)).toBe(true);
    expect(calls()).toEqual([url(1), url(2), url(1)]);
    expect(get.mock.calls[2]?.[1].headers).toEqual({ Range: "bytes=2-" });
    send(1, busy(1, 429));
    await vi.advanceTimersByTimeAsync(0);
    send(2, cut(2));
    const result = await run;
    expect(result.sourceBusy).toBe(429);
    expect(result.items[0]).toMatchObject({ status: "failed", autoRetry: "attempted", bytes: 2 });
    expect(result.items[1]).toMatchObject({ status: "failed", bytes: 2 });
    expect(result.items.slice(2).every(item => item.status === "queued")).toBe(true);
    expect(get).toHaveBeenCalledTimes(3);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("never invents a date for hidden, invalid, combined, elapsed or overflowing Retry-After", async () => {
    for (const value of [undefined, "0", "-2", "0.2", "10, 60", "1e4", "Sun, 06 Nov 1994 08:49:37 GMT",
      "2028-01-01", "99999999999999999999", "1".repeat(100)]) {
      get.mockResolvedValueOnce(busy(1, 429, value));
      const result = await createDownloadBatch([mod(1), mod(2)], one).run(signal());
      expect(result.sourceBusy).toBe(429);
      expect(result).not.toHaveProperty("retryAtMs");
      expect(result.items[1]?.status).toBe("queued");
    }
    expect(calls().every(address => address === url(1))).toBe(true);
  });

  it("requires a matching, direct CORS 429 or 503 to close the queue", async () => {
    for (const response of [busy(2, 503, "5"), busy(1, 500, "6"), busy(1, 408, "3"),
      Object.defineProperty(busy(1, 429, "10"), "redirected", { value: true }),
      Object.defineProperty(busy(1, 503, "2"), "type", { value: "opaque" })]) {
      get.mockResolvedValueOnce(response).mockResolvedValueOnce(ok(2));
      const result = await createDownloadBatch([mod(1), mod(2)], one).run(signal());
      expect(result).toMatchObject({ failed: 1, verified: 1 });
      expect(result).not.toHaveProperty("sourceBusy");
      expect(result).not.toHaveProperty("retryAtMs");
    }
  });
});
