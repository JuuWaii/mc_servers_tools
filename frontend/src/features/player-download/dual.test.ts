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

  it.each([false, true])("saves both ranges through pause, disk restore and repair (first finished %s)", async done => {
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
    const count = end + tail;
    expect(first.snapshot()).toMatchObject({ receivedBytes: count, transferredBytes: end + tail });
    const versionId = "b".repeat(64);
    const pieces = await first.savePieces(fresh());
    expect(pieces[0]?.blob.size).toBe(count);
    const progress = await writeCheckpoint(versionId, [[mod]], 0, pieces, fresh());
    const restored = await readCheckpoint(new File([progress], "save.biresume"),
      { versionId, dependencies: { minecraft: "1.21.4" }, mods: [mod] }, fresh());
    const next = batch();
    await next.restore(restored.pieces, fresh());
    expect(restored.pieces[0]!.tailBytes).toBe(done ? undefined : tail);
    if (!done) get.mockResolvedValueOnce(piece(end, middle));
    get.mockResolvedValueOnce(piece(middle + tail, total));
    expect(await next.run(fresh())).toMatchObject({ verified: 1, transferredBytes: total - count, items: [{ resumedBytes: count }] });
    expect(ranges()).toEqual([...both, ...(done ? [] : [range(end, middle)]), "bytes=" + (middle + tail) + "-"]);
    const solo = batch({ ...options, dual: false });
    get.mockResolvedValueOnce(reply(data));
    expect(await solo.run(fresh())).toMatchObject({ verified: 1 });
    expect(await archive(next)).toBe(await archive(solo));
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

  it.each(["first", "second", "weak", "changed", "ignored"])(
    "switches only on a manual retry after rejecting %s range metadata", async reason => {
      const b = batch({ ...options, retryInterrupted: true });
      const refused = () => reply("", 416);
      if (reason === "first") get.mockResolvedValueOnce(refused());
      else if (reason === "weak") get.mockResolvedValueOnce(piece(0, middle, data.slice(0, middle), { etag: 'W/"cache"' }));
      else {
        get.mockResolvedValueOnce(left()).mockResolvedValueOnce(reason === "second" ? refused()
          : reason === "ignored" ? reply(data) : piece(middle, total, data.slice(middle), { etag: '"new"' }));
      }
      const calls = reason === "first" || reason === "weak" ? [both[0]] : both;
      expect(await b.run(fresh())).toMatchObject({ failed: 1, receivedBytes: 0,
        items: [{ singleOnly: true, error: expect.stringContaining("单路从头下载") }] });
      expect(ranges()).toEqual(calls);
      await expect(b.savePieces(fresh())).rejects.toThrow("还没有可保存的进度");
      get.mockResolvedValueOnce(reply(data));
      expect(await b.run(fresh())).toMatchObject({ verified: 1, receivedBytes: total });
      expect(ranges()).toEqual([...calls, null]);
      get.mockResolvedValueOnce(left()).mockResolvedValueOnce(right());
      expect(await batch().run(fresh())).toMatchObject({ verified: 1, items: [{ dual: "parallel" }] });
      expect(ranges()).toEqual([...calls, null, ...both]);
    });

  it("keeps full-file verification and the per-file choice even when a single retry is corrupt", async () => {
    const b = batch();
    get.mockResolvedValueOnce(reply("", 416));
    await b.run(fresh());
    const bad = data.slice();
    bad[10] = 255;
    get.mockResolvedValueOnce(reply(bad));
    expect(await b.run(fresh())).toMatchObject({ failed: 1, receivedBytes: 0,
      items: [{ singleOnly: true, error: expect.stringContaining("SHA-512") }] });
    await expect(b.zip(fresh())).rejects.toThrow(DownloadError);
    get.mockResolvedValueOnce(reply(data));
    expect(await b.run(fresh())).toMatchObject({ verified: 1 });
    expect(ranges()).toEqual([both[0], null, null]);
  });

  it.each([429, 503])("closes admission and cancels retries on a %i while opening the second stream", async code => {
    const a = stream();
    get.mockResolvedValueOnce(piece(0, middle, a.body)).mockResolvedValueOnce(reply("private", code, { "retry-after": "30" }));
    const b = batch({ ...options, retryInterrupted: true });
    const result = await b.run(fresh());
    expect(result).toMatchObject({ failed: 1, sourceBusy: code });
    expect(result.retryAtMs).toBeGreaterThan(Date.now() + 20000);
    expect(result.items[0]?.singleOnly).toBeUndefined();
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

  it("requests only the missing head bytes when the second half is complete", async () => {
    vi.useFakeTimers();
    const head = stream();
    const count = 64000;
    head.controller.enqueue(data.slice(0, count));
    get.mockResolvedValueOnce(piece(0, middle, head.body)).mockResolvedValueOnce(right()).mockResolvedValueOnce(piece(count, middle));
    const b = batch({ ...options, retryInterrupted: true });
    const run = b.run(fresh());
    await vi.advanceTimersByTimeAsync(300);
    expect(b.snapshot().receivedBytes).toBe(total - middle + count);
    head.controller.error(new Error("network error"));
    await vi.advanceTimersByTimeAsync(500);
    expect(b.snapshot()).toMatchObject({ receivedBytes: count + total - middle, items: [{ autoRetry: "waiting" }] });
    await vi.advanceTimersByTimeAsync(2000);
    expect(await run).toMatchObject({ verified: 1, transferredBytes: total,
      items: [{ resumedBytes: count + total - middle, autoRetry: "attempted" }] });
    expect(ranges()).toEqual([...both, range(count, middle)]);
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

describe("repairing a saved split transfer", () => {
  const start = 8179;
  const count = 1271;
  const offset = middle + count;
  const tagHash = createHash("sha256").update(tag).digest("hex");
  async function opened(head = start, tail = count, original = data) {
    const bytes = new Uint8Array(head + tail);
    bytes.set(original.subarray(0, head));
    bytes.set(original.subarray(middle, middle + tail), head);
    const b = batch({ ...options, dual: false, connections: 1 });
    await b.restore([{ project: mod.project, tagHash, bytes, tailBytes: tail }], fresh());
    return b;
  }

  it.each([0, start])("repairs both missing intervals at once after restoring %i front bytes", async head => {
    const b = await opened(head);
    const gap = stream();
    get.mockResolvedValueOnce(piece(head, middle, gap.body)).mockResolvedValueOnce(piece(offset, total));
    const run = b.run(fresh(), undefined, options);
    await vi.waitFor(() => expect(b.snapshot()).toMatchObject({
      receivedBytes: head + total - middle, transferredBytes: total - offset,
      items: [{ dual: "parallel", resumedBytes: head + count, tailBytes: total - middle }],
    }));
    expect(ranges()).toEqual([range(head, middle), "bytes=" + offset + "-"]);
    for (const [, init] of get.mock.calls) expect(Object.keys(init.headers!)).toEqual(["Range"]);
    gap.controller.enqueue(data.slice(head, middle));
    gap.controller.close();
    expect(await run).toMatchObject({ verified: 1, receivedBytes: total, transferredBytes: total - head - count });
    const solo = batch({ ...options, dual: false });
    get.mockResolvedValueOnce(reply(data));
    await solo.run(fresh());
    expect(await archive(b)).toBe(await archive(solo));
  });

  it("keeps exactly two growing runs through a second pause, disk round trip and dual continuation", async () => {
    const b = await opened();
    const a = stream(), z = stream(), pause = new AbortController();
    get.mockResolvedValueOnce(piece(start, middle, a.body)).mockResolvedValueOnce(piece(offset, total, z.body));
    const run = b.run(pause.signal, undefined, options);
    a.controller.enqueue(data.slice(start, start + 111));
    z.controller.enqueue(data.slice(offset, offset + 233));
    const saved = start + count + 344;
    await vi.waitFor(() => expect(b.snapshot()).toMatchObject({
      receivedBytes: saved, transferredBytes: 344, items: [{ tailBytes: count + 233 }],
    }));
    pause.abort();
    await expect(run).rejects.toMatchObject({ name: "AbortError" });
    expect(a.cancel).toHaveBeenCalledOnce();
    expect(z.cancel).toHaveBeenCalledOnce();
    const pieces = await b.savePieces(fresh());
    expect(pieces[0]).toMatchObject({ tagHash, tailBytes: count + 233 });
    const blob = await writeCheckpoint("1".repeat(64), [[mod]], 0, pieces, fresh());
    const check = await readCheckpoint(new File([blob], "again.biresume"),
      { versionId: "1".repeat(64), dependencies: { minecraft: "1.21.4" }, mods: [mod] }, fresh());
    const next = batch();
    await next.restore(check.pieces, fresh());
    get.mockResolvedValueOnce(piece(start + 111, middle)).mockResolvedValueOnce(piece(offset + 233, total));
    expect(await next.run(fresh())).toMatchObject({
      verified: 1, transferredBytes: total - saved, items: [{ dual: "parallel", resumedBytes: saved }],
    });
    expect(ranges()).toEqual([range(start, middle), "bytes=" + offset + "-",
      range(start + 111, middle), "bytes=" + (offset + 233) + "-"]);
  });

  it.each(["gap", "suffix"])("discards the split and offers a single-stream retry for a changed %s ETag", async which => {
    const b = await opened();
    const changed = { etag: '"changed"' };
    if (which === "gap") get.mockResolvedValueOnce(piece(start, middle, undefined, changed));
    else get.mockResolvedValueOnce(piece(start, middle)).mockResolvedValueOnce(piece(offset, total, undefined, changed));
    expect(await b.run(fresh(), undefined, options)).toMatchObject({
      receivedBytes: 0, failed: 1, items: [{ singleOnly: true, dual: "rejected" }],
    });
    expect(get).toHaveBeenCalledTimes(which === "gap" ? 1 : 2);
    await expect(b.savePieces(fresh())).rejects.toThrow(DownloadError);
    get.mockResolvedValueOnce(reply(data));
    expect(await b.run(fresh(), undefined, options)).toMatchObject({ verified: 1 });
    expect(ranges().at(-1)).toBeNull();
  });

  it("only accepts a full 200 before the split is re-opened, never as its parallel suffix", async () => {
    const first = await opened();
    get.mockResolvedValueOnce(reply(data));
    expect(await first.run(fresh(), undefined, options)).toMatchObject({
      verified: 1, transferredBytes: total, items: [{ dual: "single", restarted: true }],
    });
    expect(get).toHaveBeenCalledOnce();
    const second = await opened(), gap = stream();
    get.mockResolvedValueOnce(piece(start, middle, gap.body)).mockResolvedValueOnce(reply(data));
    expect(await second.run(fresh(), undefined, options)).toMatchObject({
      receivedBytes: 0, failed: 1, items: [{ singleOnly: true, dual: "rejected" }],
    });
    expect(gap.cancel).toHaveBeenCalledOnce();
    await expect(second.zip(fresh())).rejects.toThrow(DownloadError);
    expect(ranges()).toEqual([range(start, middle), range(start, middle), "bytes=" + offset + "-"]);
  });

  it("rechecks the connection cap before admitting the second missing range", async () => {
    const b = await opened(), gap = stream();
    let respond!: (r: Response) => void;
    get.mockImplementationOnce(() => new Promise(resolve => { respond = resolve; })).mockResolvedValueOnce(piece(offset, total));
    const run = b.run(fresh(), undefined, options);
    expect(b.setConnections(1)).toBe(true);
    respond(piece(start, middle, gap.body));
    await vi.waitFor(() => expect(b.snapshot().items[0]?.dual).toBe("serial"));
    expect(get).toHaveBeenCalledOnce();
    gap.controller.enqueue(data.slice(start, middle));
    gap.controller.close();
    expect(await run).toMatchObject({ verified: 1, items: [{ dual: "serial" }] });
    expect(ranges()).toEqual([range(start, middle), "bytes=" + offset + "-"]);
  });

  it("does not retry when only pre-existing bytes survived an interrupted dual continuation", async () => {
    const b = await opened(), a = stream(), z = stream();
    get.mockResolvedValueOnce(piece(start, middle, a.body)).mockResolvedValueOnce(piece(offset, total, z.body));
    const run = b.run(fresh(), undefined, { ...options, retryInterrupted: true });
    await vi.waitFor(() => expect(get).toHaveBeenCalledTimes(2));
    a.controller.error(new Error("offline"));
    const result = await run;
    expect(result).toMatchObject({ failed: 1, receivedBytes: start + count, transferredBytes: 0 });
    expect(result.items[0]?.autoRetry).toBeUndefined();
    expect((await b.savePieces(fresh()))[0]).toMatchObject({ tailBytes: count, tagHash });
    expect(get).toHaveBeenCalledTimes(2);
  });

  it("retains the checkpoint when the second lane is rate limited and never grants itself a retry", async () => {
    const b = await opened(), gap = stream();
    get.mockResolvedValueOnce(piece(start, middle, gap.body)).mockResolvedValueOnce(reply("", 429));
    expect(await b.run(fresh(), undefined, { ...options, retryInterrupted: true })).toMatchObject({
      failed: 1, sourceBusy: 429, receivedBytes: start + count, items: [{ tailBytes: count }],
    });
    expect(gap.cancel).toHaveBeenCalledOnce();
    expect(get).toHaveBeenCalledTimes(2);
    expect((await b.savePieces(fresh()))[0]).toMatchObject({ tailBytes: count, tagHash });
  });

  it("requests only the hole if the suffix already completed, and checks the whole-file digest", async () => {
    const done = await opened(start, total - middle);
    get.mockResolvedValueOnce(piece(start, middle));
    expect(await done.run(fresh(), undefined, options)).toMatchObject({ verified: 1, transferredBytes: middle - start });
    expect(ranges()).toEqual([range(start, middle)]);
    const fake = data.slice();
    fake[middle] = 17;
    const bad = await opened(start, count, fake);
    get.mockResolvedValueOnce(piece(start, middle)).mockResolvedValueOnce(piece(offset, total));
    expect(await bad.run(fresh(), undefined, options)).toMatchObject({
      verified: 0, failed: 1, receivedBytes: 0, items: [{ error: expect.stringContaining("SHA-512") }],
    });
    await expect(bad.zip(fresh())).rejects.toThrow(DownloadError);
  });

  it("supports a saved tail with no leading data, requests exactly the hole, and returns to v1", async () => {
    const b = await opened(0, total - middle);
    get.mockResolvedValueOnce(left());
    expect(await b.run(fresh())).toMatchObject({ verified: 1, transferredBytes: middle, items: [{ resumedBytes: total - middle }] });
    expect(ranges()).toEqual([range(0, middle)]);
    const saved = await b.savePieces(fresh());
    expect(saved[0]?.tailBytes).toBeUndefined();
    expect(saved[0]?.tagHash).toBeNull();
    const checkpoint = await writeCheckpoint("1".repeat(64), [[mod]], 0, saved, fresh());
    const header = new DataView(await readLocalFile(checkpoint.slice(0, 16), fresh()));
    expect(header.getUint16(8, true)).toBe(1);
  });

  it("retains disjoint bytes across another pause and collapses them before suffix recovery", async () => {
    const a = await opened();
    const part = stream(), stop = new AbortController(), advanced = 718;
    get.mockResolvedValueOnce(piece(start, middle, part.body));
    const run = a.run(stop.signal);
    part.controller.enqueue(data.slice(start, start + advanced));
    await vi.waitFor(() => expect(a.snapshot().receivedBytes).toBe(start + count + advanced));
    stop.abort();
    await expect(run).rejects.toMatchObject({ name: "AbortError" });
    const [saved] = await a.savePieces(fresh());
    expect(saved?.tailBytes).toBe(count);
    const b = batch();
    await b.restore([{ project: mod.project, tagHash: saved!.tagHash, tailBytes: saved!.tailBytes,
      bytes: new Uint8Array(await readLocalFile(saved!.blob, fresh())) }], fresh());
    const pending = stream(), again = new AbortController();
    get.mockResolvedValueOnce(piece(start + advanced, middle)).mockResolvedValueOnce(piece(offset, total, pending.body));
    const second = b.run(again.signal);
    await vi.waitFor(() => expect(get).toHaveBeenCalledTimes(3));
    again.abort();
    await expect(second).rejects.toMatchObject({ name: "AbortError" });
    expect(b.snapshot().receivedBytes).toBe(offset);
    const [joined] = await b.savePieces(fresh());
    expect(joined?.tailBytes).toBeUndefined();
    expect(joined?.blob.size).toBe(offset);
    expect(sha(new Uint8Array(await readLocalFile(joined!.blob, fresh())))).toBe(sha(data.subarray(0, offset)));
    get.mockResolvedValueOnce(piece(offset, total));
    expect(await b.run(fresh())).toMatchObject({ verified: 1, items: [{ resumedBytes: offset }] });
    expect(ranges()).toEqual([range(start, middle), range(start + advanced, middle), "bytes=" + offset + "-", "bytes=" + offset + "-"]);
  });

  it.each([true, false])("allows only a complete 200 replacement when the source ignores Range (first request %s)", async first => {
    const b = await opened();
    if (!first) get.mockResolvedValueOnce(piece(start, middle));
    get.mockResolvedValueOnce(reply(data));
    const done = await b.run(fresh());
    expect(done).toMatchObject({ receivedBytes: total, verified: 1, items: [{ restarted: true }] });
    expect(done.items[0]?.resumedBytes).toBeUndefined();
    expect(done.items[0]?.tailBytes).toBeUndefined();
    expect(get).toHaveBeenCalledTimes(first ? 1 : 2);
  });

  it("an explicit full restart never requests a gap and only replaces the saved runs after receiving data", async () => {
    const b = await opened();
    get.mockResolvedValueOnce(reply("unavailable", 503));
    expect(await b.run(fresh(), undefined, options, "full")).toMatchObject({ receivedBytes: start + count, sourceBusy: 503 });
    expect((await b.savePieces(fresh()))[0]?.tailBytes).toBe(count);
    get.mockResolvedValueOnce(reply(data));
    expect(await b.run(fresh(), undefined, options, "full")).toMatchObject({ verified: 1, items: [{ fullRestarted: true }] });
    expect(ranges()).toEqual([null, null]);
  });

  it.each([true, false])("rejects an ETag change while filling the hole or its suffix (first request %s)", async first => {
    const b = await opened();
    if (!first) get.mockResolvedValueOnce(piece(start, middle));
    const response = first ? piece(start, middle) : piece(offset, total);
    response.headers.set("etag", '"different"');
    get.mockResolvedValueOnce(response);
    expect(await b.run(fresh())).toMatchObject({ receivedBytes: 0, failed: 1 });
    await expect(b.savePieces(fresh())).rejects.toThrow(DownloadError);
    await expect(b.zip(fresh())).rejects.toThrow(DownloadError);
  });

  it("rejects an oversize or unbounded response to the hole without overwriting the stored tail", async () => {
    for (const response of [piece(start, total), piece(start, middle, data.slice(start, middle + 1))]) {
      const b = await opened();
      get.mockResolvedValueOnce(response);
      expect(await b.run(fresh())).toMatchObject({ receivedBytes: 0, failed: 1 });
      await expect(b.zip(fresh())).rejects.toThrow(DownloadError);
    }
    expect(ranges()).toEqual([range(start, middle), range(start, middle)]);
  });

  it("does not fetch a suffix after another file receives 429 while the gap is being filled", async () => {
    const b = createDownloadBatch([mod, { ...mod, project: "Project2", version: "Version2", size: 4, sha512: sha(data.slice(0, 4)) }], options);
    const saved = await (await opened()).savePieces(fresh());
    await b.restore([{ project: mod.project, bytes: new Uint8Array(await readLocalFile(saved[0]!.blob, fresh())), tagHash, tailBytes: count }], fresh());
    const pending = stream();
    get.mockResolvedValueOnce(piece(start, middle, pending.body));
    get.mockImplementationOnce(async url => reply("busy", 429, { "retry-after": "30" }, url));
    const run = b.run(fresh());
    await vi.waitFor(() => expect(b.snapshot().sourceBusy).toBe(429));
    pending.controller.enqueue(data.slice(start, middle));
    pending.controller.close();
    expect(await run).toMatchObject({ sourceBusy: 429, receivedBytes: offset, failed: 2 });
    expect(ranges()).toEqual([range(start, middle), null]);
    const [joined] = await b.savePieces(fresh());
    expect(joined?.tailBytes).toBeUndefined();
    expect(joined?.blob.size).toBe(offset);
  });

  it("verifies the full SHA-512 after repair even when locally rebuilt piece hashes look valid", async () => {
    const fake = data.slice();
    fake[middle] = 17;
    const b = await opened(start, count, fake);
    get.mockResolvedValueOnce(piece(start, middle)).mockResolvedValueOnce(piece(offset, total));
    expect(await b.run(fresh())).toMatchObject({ failed: 1, verified: 0, items: [{ error: expect.stringContaining("SHA-512") }] });
    await expect(b.zip(fresh())).rejects.toThrow(DownloadError);
  });
});
