import { createHash, webcrypto } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readLocalFile } from "../client-pack/compare";
import { readCheckpoint, writeCheckpoint } from "./checkpoint";
import { createDownloadBatch, DownloadError, MIN_DUAL_BYTES, type DownloadOptions } from "./engine";

const fresh = () => new AbortController().signal;
const options = { connections: 2, retryInterrupted: false, dual: true } as const;
const sha = (bytes: Uint8Array) => createHash("sha512").update(bytes).digest("hex");
const total = MIN_DUAL_BYTES + 1;
const middle = Math.floor(total / 2);
const data = new Uint8Array(total).fill(3).fill(9, middle);
data.set([80, 75, 3, 4]);
const tag = '"same-version"';
const mod = { project: "Project1", version: "Version1", title: "test.jar", size: total,
  client: "required" as const, sha512: sha(data) };
const address = "https://cdn.modrinth.com/data/Project1/versions/Version1/test.jar";
const get = vi.fn<(url: string, init: RequestInit) => Promise<Response>>();
const ranges = () => get.mock.calls.map(([, init]) => new Headers(init.headers).get("Range"));
const range = (start: number, end: number) => "bytes=" + start + "-" + (end - 1);
const both = [range(0, middle), range(middle, total)];
function reply(body: BodyInit, status = 200, headers?: HeadersInit, url = address) {
  return Object.defineProperties(new Response(body, { status, headers }), {
    url: { value: url }, type: { value: "cors" },
  });
}
function piece(from: number, end: number, body: BodyInit = data.slice(from, end), extra: HeadersInit = {}) {
  return reply(body, 206, { "content-range": "bytes " + from + "-" + (end - 1) + "/" + total,
    "content-length": String(end - from), etag: tag, ...extra });
}
const left = () => piece(0, middle);
const right = () => piece(middle, total);
const batch = (config: DownloadOptions = options) => createDownloadBatch([mod], config);
const archive = async (b: ReturnType<typeof batch>) => sha(new Uint8Array(await readLocalFile(await b.zip(fresh()), fresh())));
function stream() {
  let controller!: ReadableStreamDefaultController<Uint8Array>;
  const cancel = vi.fn();
  const body = new ReadableStream<Uint8Array>({ start(c) { controller = c; }, cancel });
  return { controller, body, cancel };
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

describe("borrowing a spare player connection", () => {
  it("waits for validated headers, reads both halves concurrently, and creates the same ZIP in manifest order", async () => {
    const head = stream();
    let grant!: (r: Response) => void;
    get.mockImplementationOnce(() => new Promise(resolve => { grant = resolve; })).mockResolvedValueOnce(right());
    const pair = batch();
    const running = pair.run(fresh());
    expect(ranges()).toEqual(both.slice(0, 1));
    grant(piece(0, middle, head.body));
    await vi.waitFor(() => expect(pair.snapshot()).toMatchObject({ receivedBytes: total - middle, verified: 0, items: [{ tailBytes: total - middle }] }));
    expect(ranges()).toEqual(both);
    for (const [url, init] of get.mock.calls) {
      expect(url).toBe(address);
      expect(init).toMatchObject({ method: "GET", redirect: "error", credentials: "omit", referrer: "", mode: "cors" });
      expect(Object.keys(init.headers!)).toEqual(["Range"]);
    }
    head.controller.enqueue(data.slice(0, middle));
    head.controller.close();
    expect(await running).toMatchObject({ receivedBytes: total, transferredBytes: total, verified: 1, items: [{ dual: "parallel" }] });
    const solo = createDownloadBatch([mod]);
    get.mockResolvedValueOnce(reply(data));
    expect(await solo.run(fresh())).toMatchObject({ verified: 1 });
    expect(ranges().at(-1)).toBeNull();
    expect(pair.snapshot().items[0]?.tailBytes).toBeUndefined();
    expect(await archive(pair)).toBe(await archive(solo));
  });

  it("uses one GET when a server returns a complete file, or the user requests a single or full transfer", async () => {
    get.mockImplementation(async () => reply(data));
    expect(await batch().run(fresh())).toMatchObject({ verified: 1, items: [{ dual: "single" }] });
    expect(await batch({ ...options, connections: 1 }).run(fresh())).toMatchObject({ verified: 1 });
    expect(await batch().run(fresh(), undefined, undefined, "full")).toMatchObject({ verified: 1 });
    expect(ranges()).toEqual([both[0], null, null]);
  });

  it("leaves a connection for every waiting file and does not fragment smaller files", async () => {
    const small = { ...mod, project: "Project2", version: "Version2", size: 4, sha512: sha(data.slice(0, 4)) };
    get.mockImplementation(async url => reply(url === address ? data : data.slice(0, 4), 200, {}, url));
    const multi = createDownloadBatch([mod, small], options);
    expect(await multi.run(fresh())).toMatchObject({ verified: 2 });
    expect(ranges()).toEqual([null, null]);
  });

  it("drains the first segment before issuing the second after a downshift", async () => {
    const a = stream();
    get.mockResolvedValueOnce(piece(0, middle, a.body)).mockResolvedValueOnce(right());
    const b = batch();
    const running = b.run(fresh());
    expect(b.setConnections(1)).toBe(true);
    await vi.waitFor(() => expect(b.snapshot().items[0]?.dual).toBe("serial"));
    expect(get).toHaveBeenCalledTimes(1);
    a.controller.enqueue(data.slice(0, middle));
    a.controller.close();
    expect(await running).toMatchObject({ verified: 1 });
    expect(ranges()).toEqual(both);
  });

  it.each([false, true])("saves only continuous progress through pause, disk restore and single resume (first finished %s)", async done => {
    const a = stream(), b = stream(), signal = new AbortController();
    const end = done ? middle : 32768;
    const tail = 65536;
    get.mockResolvedValueOnce(piece(0, middle, a.body)).mockResolvedValueOnce(piece(middle, total, b.body));
    const first = batch();
    const run = first.run(signal.signal);
    a.controller.enqueue(data.slice(0, end));
    if (done) a.controller.close();
    b.controller.enqueue(data.slice(middle, middle + tail));
    await vi.waitFor(() => expect(first.snapshot().receivedBytes).toBe(end + tail));
    signal.abort();
    await expect(run).rejects.toMatchObject({ name: "AbortError" });
    expect(b.cancel).toHaveBeenCalledOnce();
    const count = done ? middle + tail : end;
    expect(first.snapshot()).toMatchObject({ receivedBytes: count, transferredBytes: end + tail });
    const versionId = "b".repeat(64);
    const pieces = await first.savePieces(fresh());
    expect(pieces[0]?.blob.size).toBe(count);
    const progress = await writeCheckpoint(versionId, [[mod]], 0, pieces, fresh());
    const restored = await readCheckpoint(new File([progress], "save.biresume"),
      { versionId, dependencies: { minecraft: "1.21.4" }, mods: [mod] }, fresh());
    const next = batch();
    await next.restore(restored.pieces, fresh());
    get.mockResolvedValueOnce(piece(count, total));
    expect(await next.run(fresh())).toMatchObject({ verified: 1, transferredBytes: total - count, items: [{ resumedBytes: count }] });
    expect(ranges()).toEqual([...both, "bytes=" + count + "-"]);
  });

  it.each(['W/"weak"', "", "malformed"])("rejects a weak or invisible first validator %s before using a second slot", async etag => {
    const r = left();
    if (etag) r.headers.set("etag", etag);
    else r.headers.delete("etag");
    get.mockResolvedValueOnce(r);
    expect(await batch().run(fresh())).toMatchObject({ failed: 1, receivedBytes: 0 });
    expect(get).toHaveBeenCalledOnce();
  });

  it.each([
    ["etag", '"other-revision"'], ["content-length", "8"], ["content-encoding", "gzip"],
    ["content-range", "bytes " + (middle - 1) + "-" + (total - 1) + "/" + total],
    ["content-type", "multipart/byteranges"],
  ])("refuses to join an inconsistent %s and cancels the first stream", async (name, value) => {
    const first = stream();
    const bad = right();
    bad.headers.set(name, value);
    get.mockResolvedValueOnce(piece(0, middle, first.body)).mockResolvedValueOnce(bad);
    const b = batch();
    expect(await b.run(fresh())).toMatchObject({ failed: 1, receivedBytes: 0 });
    expect(first.cancel).toHaveBeenCalledOnce();
    await expect(b.savePieces(fresh())).rejects.toThrow("还没有可保存的进度");
    await expect(b.zip(fresh())).rejects.toThrow(DownloadError);
  });

  it.each([429, 503])("closes admission and cancels retries on a %i while opening the second stream", async code => {
    const a = stream();
    get.mockResolvedValueOnce(piece(0, middle, a.body)).mockResolvedValueOnce(reply("private", code, { "retry-after": "30" }));
    const b = batch({ ...options, retryInterrupted: true });
    const result = await b.run(fresh());
    expect(result).toMatchObject({ failed: 1, sourceBusy: code });
    expect(result.retryAtMs).toBeGreaterThan(Date.now() + 20000);
    expect(get).toHaveBeenCalledTimes(2);
    expect(a.cancel).toHaveBeenCalledOnce();
  });

  it("requires the manifest SHA-512 even for a matching strong validator", async () => {
    const corrupt = data.slice(middle);
    corrupt[0] = 255;
    get.mockResolvedValueOnce(left()).mockResolvedValueOnce(piece(middle, total, corrupt));
    const b = batch();
    expect(await b.run(fresh())).toMatchObject({ failed: 1, receivedBytes: 0, items: [{ error: expect.stringContaining("SHA-512") }] });
    await expect(b.savePieces(fresh())).rejects.toThrow("还没有可保存的进度");
  });

  it("resumes an interrupted head once with a single validated suffix, without joining across a gap", async () => {
    vi.useFakeTimers();
    const head = stream();
    const count = 64000;
    head.controller.enqueue(data.slice(0, count));
    get.mockResolvedValueOnce(piece(0, middle, head.body)).mockResolvedValueOnce(right()).mockResolvedValueOnce(piece(count, total));
    const b = batch({ ...options, retryInterrupted: true });
    const run = b.run(fresh());
    await vi.advanceTimersByTimeAsync(300);
    expect(b.snapshot().receivedBytes).toBe(total - middle + count);
    head.controller.error(new Error("network error"));
    await vi.advanceTimersByTimeAsync(500);
    expect(b.snapshot()).toMatchObject({ receivedBytes: count, items: [{ autoRetry: "waiting" }] });
    await vi.advanceTimersByTimeAsync(2000);
    expect(await run).toMatchObject({ verified: 1, transferredBytes: total + (total - middle),
      items: [{ resumedBytes: count, autoRetry: "attempted" }] });
    expect(ranges()).toEqual([...both, "bytes=" + count + "-"]);
  });

  it("stops after a late 200 or a short or overlong 206 body instead of combining or starting more requests", async () => {
    for (const bad of [reply(data), piece(middle, total, data.slice(middle - 1)), piece(middle, total, data.slice(middle + 1))]) {
      get.mockResolvedValueOnce(left()).mockResolvedValueOnce(bad);
      const b = batch({ ...options, retryInterrupted: true });
      expect(await b.run(fresh())).toMatchObject({ failed: 1, receivedBytes: 0 });
      expect(get).toHaveBeenCalledTimes(2);
      await expect(b.zip(fresh())).rejects.toThrow(DownloadError);
      get.mockClear();
    }
  });

  it("uses at most four requests for three waiting files and applies a peer's Retry-After before opening a second lane", async () => {
    const extra = (n: number) => ({ ...mod, project: "Project" + n, version: "Version" + n,
      size: n, sha512: sha(data.slice(0, n)) });
    const b = createDownloadBatch([mod, extra(2), extra(3)], { ...options, connections: 4, retryInterrupted: true });
    let grant!: (res: Response) => void;
    get.mockImplementationOnce(() => new Promise(resolve => { grant = resolve; }));
    get.mockImplementationOnce(async url => reply("busy", 429, { "retry-after": "30" }, url));
    get.mockImplementationOnce(async url => reply(data.slice(0, 3), 200, {}, url));
    const run = b.run(fresh());
    expect(ranges()).toEqual([both[0], null, null]);
    await vi.waitFor(() => expect(b.snapshot().sourceBusy).toBe(429));
    grant(left());
    expect(await run).toMatchObject({ verified: 1, failed: 2, sourceBusy: 429 });
    expect(ranges()).toEqual([both[0], null, null]);
  });

  it("keeps both reads cancellable when the progress listener fails at the first parallel update", async () => {
    const slow = stream();
    get.mockResolvedValueOnce(piece(0, middle, slow.body)).mockImplementationOnce(() => new Promise(() => {}));
    const b = batch();
    await expect(b.run(fresh(), p => {
      if (p.items[0]?.dual === "parallel") throw new Error("stop");
    })).rejects.toThrow("无法更新下载进度");
    expect(get.mock.calls.map(([, init]) => init.signal?.aborted)).toEqual([true, true]);
    expect(slow.cancel).toHaveBeenCalledOnce();
    expect(b.snapshot().items[0]?.status).toBe("queued");
  });

  it.each(["response", "body"])("reports the %s deadline of a stalled peer while preserving the prefix", async stage => {
    vi.useFakeTimers();
    const head = stream(), tail = stream();
    head.controller.enqueue(data.slice(0, 1024));
    get.mockResolvedValueOnce(piece(0, middle, head.body));
    if (stage === "response") get.mockImplementationOnce(() => new Promise(() => {}));
    else get.mockResolvedValueOnce(piece(middle, total, tail.body));
    const b = batch(), run = b.run(fresh());
    await vi.advanceTimersByTimeAsync(1000);
    expect(b.snapshot().receivedBytes).toBe(1024);
    head.controller.enqueue(data.slice(1024, 2048));
    await vi.advanceTimersByTimeAsync(stage === "response" ? 29000 : 59000);
    expect(await run).toMatchObject({ failed: 1, receivedBytes: 2048, items: [{ timeout: stage }] });
    expect(head.cancel).toHaveBeenCalledOnce();
  });
});
