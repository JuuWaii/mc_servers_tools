import { createHash, webcrypto } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
// @ts-expect-error The production exporter has no TypeScript declarations.
import { clientArchive, storedArchive } from "../../../../backend/runtime/client-pack/archive.js";
import { readLocalFile } from "../client-pack/compare";
import { readPlayerManifest, type ExpectedMod } from "../client-pack/verify";
import {
  createDownloadBatch, DownloadError, MAX_BATCH_BYTES, modrinthVersionPage, type DownloadProgress,
} from "./engine";

const fresh = () => new AbortController().signal;
const hash = (data: Buffer, algorithm = "sha512") => createHash(algorithm).update(data).digest("hex");
const jar = (i: number) => Buffer.from([80, 75, 3, 4, 0, 255, 192, 0, i]);
function mod(i: number): ExpectedMod {
  return { project: "Project" + i, version: "Version" + i, title: "mod-" + i + ".jar", client: "required",
    sha512: hash(jar(i)), size: jar(i).length };
}
const url = (i: number) => "https://cdn.modrinth.com/data/Project" + i + "/versions/Version" + i + "/mod-" + i + ".jar";
const get = vi.fn<(input: string, init: RequestInit) => Promise<Response>>();
function reply(address: string, body: BodyInit | null, init: ResponseInit = {}) {
  const result = new Response(body, init);
  return Object.defineProperties(result, {
    url: { value: address, configurable: true }, type: { value: "cors", configurable: true },
  });
}
function interrupted(bytes: Uint8Array) {
  let sent = false;
  return new ReadableStream<Uint8Array>({
    pull(c) {
      if (sent) c.error(new TypeError("private/path?token=SECRET"));
      else { sent = true; c.enqueue(bytes); }
    },
  }, { highWaterMark: 0 });
}
const blobBytes = async (blob: Blob) => Buffer.from(await readLocalFile(blob, fresh()));
const expected = (...ids: number[]) => storedArchive(ids.map(i => ["mods/Project" + i + "-Version" + i + ".jar", jar(i)]));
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

describe("validated selection, fixed public requests and deterministic ZIP", () => {
  it("uses the export's decoded CDN leaf once and saves only the canonical mods path", async () => {
    const source = url(1).replace("mod-1.jar", "%E7%BE%A4%E5%B2%9B%20+%5B1%5D%20(4).jar");
    const row = {
      path: "mods/Project1-Version1.jar", hashes: { sha512: hash(jar(1)), sha1: hash(jar(1), "sha1") },
      env: { client: "optional", server: "required" }, fileSize: jar(1).length, downloads: [source],
    };
    const { archive } = clientArchive({ minecraft: "1.21.4", "fabric-loader": "0.16.14" }, [row]);
    const manifest = await readPlayerManifest(new File([Uint8Array.from(archive)], "client.mrpack"), fresh());
    const batch = createDownloadBatch(manifest.mods);
    const selected = manifest.mods[0]!;
    expect(selected.title).toBe("群岛 +[1] (4).jar");
    expect(modrinthVersionPage(selected)).toBe("https://modrinth.com/mod/Project1/version/Version1");
    expect(batch.snapshot().items[0]).toEqual({ mod: selected, status: "queued", bytes: 0 });
    selected.project = "Changed2";
    selected.title = "private.jar";
    selected.sha512 = hash(jar(2));
    expect(get).not.toHaveBeenCalled();
    get.mockImplementation(async address => reply(address, jar(1), { headers: { "content-length": "9" } }));
    const report = await batch.run(fresh());
    expect(report).toMatchObject({ receivedBytes: 9, totalBytes: 9, verified: 1, failed: 0 });
    expect(Object.keys(report.items[0]!).sort()).toEqual(["bytes", "mod", "status"]);
    expect(get).toHaveBeenCalledTimes(1);
    const [address, init] = get.mock.calls[0]!;
    expect(address).toBe(source.replace("+", "%2B"));
    expect(init).toEqual({ method: "GET", mode: "cors", credentials: "omit", referrer: "",
      referrerPolicy: "no-referrer", redirect: "error", cache: "no-store", signal: expect.any(AbortSignal) });
    const saved = await batch.zip(fresh());
    expect(saved.type).toBe("application/zip");
    expect(await blobBytes(saved)).toEqual(expected(1));
    await batch.run(fresh());
    expect(get).toHaveBeenCalledTimes(1);
  });

  it("rejects the whole batch before IO for bad IDs, unsafe names, duplicate identities, hashes or folded paths", () => {
    const a = mod(1), b = mod(2);
    const bad = [
      { project: "../abcde" }, { version: "abcd/123" }, { project: "ABC12345\n" }, { client: "other" },
      { title: "https://127.0.0.1/a.jar" }, { title: "a.jar?token=secret" }, { title: "x.jar#foo" },
      { title: "a%2fb.jar" }, { title: "a\\b.jar" }, { title: "x\n.jar" }, { title: "x\u202e.jar" },
      { title: ".a.jar" }, { title: "ab..c.jar" }, { title: "x.exe" }, { title: "a".repeat(201) + ".jar" },
      { title: "文".repeat(200) + ".jar" }, { url: "http://localhost:80" },
      { size: 1.5 }, { size: -1 }, { size: 0 }, { size: NaN }, { size: Infinity },
      { sha512: "a".repeat(127) }, { sha512: b.sha512.toUpperCase() }, { sha512: a.sha512 },
      { project: a.project }, { version: a.version },
      { project: a.project.toLowerCase(), version: a.version.toUpperCase() },
    ];
    for (const patch of bad) {
      expect(() => createDownloadBatch([a, { ...b, ...patch } as ExpectedMod])).toThrow(DownloadError);
    }
    expect(() => createDownloadBatch([])).toThrow(DownloadError);
    expect(() => createDownloadBatch(Array(513).fill(a))).toThrow(DownloadError);
    expect(() => modrinthVersionPage({ ...a, project: "bad/id" })).toThrow(DownloadError);
    expect(get).not.toHaveBeenCalled();
  });

  it("caps the aggregate and individual selection, with an ID-only version page for manual handling", () => {
    expect(MAX_BATCH_BYTES).toBe(134217728);
    const big = { ...mod(1), size: MAX_BATCH_BYTES };
    expect(createDownloadBatch([big]).snapshot().totalBytes).toBe(MAX_BATCH_BYTES);
    expect(() => createDownloadBatch([big, mod(2)])).toThrow(/128 MiB/);
    expect(() => createDownloadBatch([{ ...big, size: big.size + 1 }])).toThrow(/128 MiB/);
    expect(modrinthVersionPage(big)).toBe("https://modrinth.com/mod/Project1/version/Version1");
    expect(get).not.toHaveBeenCalled();
  });

  it("defers new GETs until one slot frees, keeps manifest order and retries only failures", async () => {
    const pending = new Map<string, ReadableStreamDefaultController<Uint8Array>>();
    let peak = 0;
    get.mockImplementation(async address => reply(address, new ReadableStream({
      start(controller) {
        pending.set(address, controller);
        peak = Math.max(peak, pending.size);
      },
    })));
    function finish(i: number, data = jar(i)) {
      const stream = pending.get(url(i))!;
      stream.enqueue(data.subarray(0, 2));
      stream.enqueue(data.subarray(2));
      stream.close();
      pending.delete(url(i));
    }
    const batch = createDownloadBatch([mod(1), mod(2), mod(3)]);
    const history: DownloadProgress[] = [];
    const running = batch.run(fresh(), p => history.push(p));
    expect(get.mock.calls.map(call => call[0])).toEqual([url(1), url(2)]);
    await expect(batch.run(fresh())).rejects.toThrow(DownloadError);
    await expect(createDownloadBatch([mod(4)]).run(fresh())).rejects.toThrow(DownloadError);
    await expect(batch.zip(fresh())).rejects.toThrow(DownloadError);
    finish(2);
    await vi.waitFor(() => expect(pending.has(url(3))).toBe(true));
    finish(3, jar(2));
    finish(1);
    const done = await running;
    expect(peak).toBe(2);
    expect(done).toMatchObject({ verified: 2, failed: 1, receivedBytes: 18, transferredBytes: 27, totalBytes: 27 });
    expect(done.items[2]).toMatchObject({ status: "failed", bytes: 0, error: expect.stringContaining("SHA-512") });
    expect(history.some(p => p.items[1]?.status === "verifying")).toBe(true);
    expect(history.every(p => p.receivedBytes <= p.totalBytes)).toBe(true);
    done.items.length = 0;
    expect(await blobBytes(await batch.zip(fresh()))).toEqual(expected(1, 2));
    const retry = batch.run(fresh());
    expect([...pending.keys()]).toEqual([url(3)]);
    finish(3);
    expect(await retry).toMatchObject({ verified: 3, failed: 0, receivedBytes: 27, transferredBytes: 36 });
    expect(get).toHaveBeenCalledTimes(4);
    expect(await blobBytes(await batch.zip(fresh()))).toEqual(expected(1, 2, 3));
  });
});

describe("manual same-batch continuation", () => {
  const tag = { etag: '"opaque-SECRET"' };
  const first = (bytes = jar(1).subarray(0, 3)) => reply(url(1), interrupted(bytes), { headers: tag });
  const range = { ...tag, "content-range": "bytes 3-8/9", "content-length": "6" };
  const tail = (patch: Record<string, string> = {}, body: BodyInit = jar(1).subarray(3)) =>
    reply(url(1), body, { status: 206, headers: { ...range, ...patch } });

  it("continues twice only on demand and hashes and CRCs the entire file without counting reused bytes", async () => {
    get.mockResolvedValueOnce(first())
      .mockResolvedValueOnce(reply(url(2), jar(2)))
      .mockResolvedValueOnce(tail({}, interrupted(jar(1).subarray(3, 6))))
      .mockResolvedValueOnce(tail({ "content-range": "bytes 6-8/9", "content-length": "3",
        "content-encoding": "identity" }, jar(1).subarray(6)));
    const batch = createDownloadBatch([mod(1), mod(2)]);
    const history: DownloadProgress[] = [];
    const run = () => batch.run(fresh(), p => history.push(p));
    expect(batch.snapshot().transferredBytes).toBe(0);
    const initial = await run();
    expect(initial).toMatchObject({ receivedBytes: 12, transferredBytes: 12, failed: 1, verified: 1 });
    expect(initial.items[0]).toMatchObject({ bytes: 3, status: "failed" });
    expect(initial.items[0]).not.toHaveProperty("resumedBytes");
    expect(await blobBytes(await batch.zip(fresh()))).toEqual(expected(2));
    expect(get).toHaveBeenCalledTimes(2);
    initial.items[0]!.bytes = 7;
    const again = await run();
    expect(again.items[0]).toMatchObject({ status: "failed", bytes: 6, resumedBytes: 3 });
    expect(again.transferredBytes).toBe(15);
    expect(await blobBytes(await batch.zip(fresh()))).toEqual(expected(2));
    expect(get).toHaveBeenCalledTimes(3);
    const done = await run();
    expect(done).toMatchObject({ receivedBytes: 18, transferredBytes: 18, verified: 2, failed: 0 });
    expect(done.items[0]).toEqual({ mod: mod(1), status: "verified", bytes: 9, resumedBytes: 6 });
    expect(await blobBytes(await batch.zip(fresh()))).toEqual(expected(1, 2));
    expect(await run()).toEqual(done);
    expect(get).toHaveBeenCalledTimes(4);
    for (const [index, offset] of [[2, 3], [3, 6]] as const) {
      expect(get.mock.calls[index]).toEqual([url(1), {
        ...get.mock.calls[0]![1], headers: { Range: "bytes=" + offset + "-" }, signal: expect.any(AbortSignal),
      }]);
    }
    expect(JSON.stringify(history)).not.toMatch(/SECRET|private|opaque|cdn\.modrinth|etag/);
    expect(history.every((p, i) => p.transferredBytes >= (history[i - 1]?.transferredBytes ?? 0))).toBe(true);
  });

  it("uses the same 200 response from zero when Range is ignored, even after a corrupt prefix", async () => {
    const batch = createDownloadBatch([mod(1)]);
    get.mockResolvedValueOnce(first(Buffer.from([0, 0, 0])))
      .mockResolvedValueOnce(reply(url(1), jar(1), { headers: { etag: '"new"', "content-length": "9" } }));
    await batch.run(fresh());
    const history: DownloadProgress[] = [];
    const result = await batch.run(fresh(), p => history.push(p));
    expect(get).toHaveBeenCalledTimes(2);
    expect(get.mock.calls[1]?.[1].headers).toEqual({ Range: "bytes=3-" });
    expect(history.some(p => p.items[0]?.restarted && !p.receivedBytes && p.transferredBytes === 3)).toBe(true);
    expect(result).toMatchObject({ receivedBytes: 9, transferredBytes: 12, verified: 1 });
    expect(result.items[0]).toEqual({ mod: mod(1), bytes: 9, status: "verified", restarted: true });
    expect(await blobBytes(await batch.zip(fresh()))).toEqual(expected(1));
  });

  it("a broken full restart replaces the old prefix, tag and CRC before another manual continuation", async () => {
    const batch = createDownloadBatch([mod(1)]);
    const etag = '"replacement"';
    get.mockResolvedValueOnce(first(Buffer.from([0, 0, 0])))
      .mockResolvedValueOnce(reply(url(1), interrupted(jar(1).subarray(0, 1)), { headers: { etag } }))
      .mockResolvedValueOnce(tail({ etag, "content-range": "bytes 1-8/9", "content-length": "8" }, jar(1).subarray(1)));
    await batch.run(fresh());
    const broken = await batch.run(fresh());
    expect(broken.items[0]).toMatchObject({ status: "failed", restarted: true, bytes: 1 });
    expect(broken.transferredBytes).toBe(4);
    const done = await batch.run(fresh());
    expect(get.mock.calls[2]?.[1].headers).toEqual({ Range: "bytes=1-" });
    expect(done.items[0]).toEqual({ mod: mod(1), bytes: 9, resumedBytes: 1, status: "verified" });
    expect(done.transferredBytes).toBe(12);
    expect(await blobBytes(await batch.zip(fresh()))).toEqual(expected(1));
  });

  it.each(["last chunk", "verifying"])("never keeps or exports a complete but unverified prefix paused at %s", async stage => {
    get.mockResolvedValueOnce(first()).mockResolvedValueOnce(tail()).mockResolvedValueOnce(reply(url(1), jar(1)));
    const batch = createDownloadBatch([mod(1)]);
    await batch.run(fresh());
    const controller = new AbortController();
    await expect(batch.run(controller.signal, progress => {
      const item = progress.items[0]!;
      if (item.bytes === 9 && item.status === (stage === "last chunk" ? "downloading" : "verifying")) controller.abort();
    })).rejects.toMatchObject({ name: "AbortError" });
    expect(batch.snapshot().items[0]).toEqual({ mod: mod(1), bytes: 0, status: "queued" });
    expect(batch.snapshot().transferredBytes).toBe(9);
    await expect(batch.zip(fresh())).rejects.toThrow(DownloadError);
    expect(get).toHaveBeenCalledTimes(2);
    expect(await batch.run(fresh())).toMatchObject({ verified: 1, receivedBytes: 9, transferredBytes: 18 });
    expect(get.mock.calls[2]?.[1].headers).toBeUndefined();
  });

  it("keeps the same prefix through temporary errors without automatic retries or spurious resume indicators", async () => {
    const batch = createDownloadBatch([mod(1)]);
    get.mockResolvedValueOnce(first())
      .mockRejectedValueOnce(new TypeError("SECRET"))
      .mockResolvedValueOnce(reply(url(1), "SECRET", { status: 429 }))
      .mockResolvedValueOnce(reply(url(1), "SECRET", { status: 503 }))
      .mockResolvedValueOnce(tail());
    for (let i = 1; i <= 4; i++) {
      const result = await batch.run(fresh());
      expect(result).toMatchObject({ failed: 1, receivedBytes: 3, transferredBytes: 3 });
      expect(result.items[0]).not.toHaveProperty("resumedBytes");
      expect(result.items[0]).not.toHaveProperty("restarted");
      expect(JSON.stringify(result)).not.toContain("SECRET");
      expect(get).toHaveBeenCalledTimes(i);
    }
    expect((await batch.run(fresh())).items[0]).toMatchObject({ status: "verified", resumedBytes: 3 });
    for (const [, init] of get.mock.calls.slice(1)) expect(init.headers).toEqual({ Range: "bytes=3-" });
  });

  it.each([
    ["missing range", () => reply(url(1), jar(1).subarray(3), { status: 206, headers: tag })],
    ...["bytes 2-8/9", "bytes 4-8/9", "bytes 3-7/9", "bytes 3-8/10", "bytes 3-8/*",
      "bytes 3-8/9, bytes 3-8/9", "bytes 03-8/9"].map(value => [value, () => tail({ "content-range": value })] as const),
    ["visible length", () => tail({ "content-length": "9" })],
    ["compressed range", () => tail({ "content-encoding": "gzip" })],
    ["multipart", () => tail({ "content-type": "multipart/byteranges; boundary=x" })],
    ["changed tag", () => tail({ etag: '"changed"' })],
    ["weak tag", () => tail({ etag: 'W/"opaque-SECRET"' })],
    ["missing tag", () => reply(url(1), jar(1).subarray(3), { status: 206, headers: { "content-range": "bytes 3-8/9" } })],
    ["wrong origin", () => reply("https://example.org/SECRET", jar(1).subarray(3), { status: 206, headers: range })],
    ["redirect", () => Object.defineProperty(tail(), "redirected", { value: true })],
    ["416", () => reply(url(1), "SECRET", { status: 416 })],
    ["partial 200", () => reply(url(1), jar(1), { headers: { "content-range": "bytes 0-8/9" } })],
    ["compressed 200", () => reply(url(1), jar(1), { headers: { "content-encoding": "br" } })],
    ["too long", () => tail({}, jar(1).subarray(2))],
    ["short EOF", () => tail({}, jar(1).subarray(4))],
    ["bad SHA-512", () => tail({}, jar(2).subarray(3))],
  ] as const)("discards an unusable splice (%s), then waits for manual full GET", async (_, respond) => {
    const batch = createDownloadBatch([mod(1)]);
    get.mockResolvedValueOnce(first()).mockImplementationOnce(async () => respond())
      .mockResolvedValueOnce(reply(url(1), jar(1)));
    await batch.run(fresh());
    const rejected = await batch.run(fresh());
    expect(rejected).toMatchObject({ receivedBytes: 0, verified: 0, failed: 1 });
    expect(rejected.items[0]).toEqual({ status: "failed", bytes: 0, mod: mod(1), error: expect.stringMatching(/从头下载/) });
    expect(JSON.stringify(rejected)).not.toMatch(/SECRET|private|https:/);
    await expect(batch.zip(fresh())).rejects.toThrow(DownloadError);
    expect(get).toHaveBeenCalledTimes(2);
    expect((await batch.run(fresh())).verified).toBe(1);
    expect(get.mock.calls[2]?.[1].headers).toBeUndefined();
    expect(await blobBytes(await batch.zip(fresh()))).toEqual(expected(1));
  });

  it("does not trust the retained bytes, splice a weak validator or share a prefix between batches", async () => {
    const batch = createDownloadBatch([mod(1)]);
    get.mockResolvedValueOnce(first(Buffer.from([1, 2, 3]))).mockResolvedValueOnce(tail())
      .mockResolvedValueOnce(reply(url(1), interrupted(jar(1).subarray(0, 3)), { headers: { etag: 'W/"weak"' } }))
      .mockResolvedValueOnce(first()).mockResolvedValueOnce(reply(url(1), jar(1)));
    await batch.run(fresh());
    expect((await batch.run(fresh())).items[0]).toMatchObject({ error: expect.stringContaining("SHA-512"), bytes: 0 });
    expect((await batch.run(fresh())).receivedBytes).toBe(0);
    expect((await batch.run(fresh())).receivedBytes).toBe(3);
    await expect(batch.zip(fresh())).rejects.toThrow(DownloadError);
    batch.dispose();
    expect(batch.snapshot().items).toHaveLength(0);
    expect(await createDownloadBatch([mod(1)]).run(fresh())).toMatchObject({ transferredBytes: 9, verified: 1 });
    expect(get.mock.calls.map(([, init]) => init.headers)).toEqual([undefined, { Range: "bytes=3-" }, undefined, undefined, undefined]);
  });
});

describe("bounded streaming and interruption", () => {
  it("rejects redirects, changed origins or paths, partial responses and dishonest lengths without reading error text", async () => {
    const secret = "private-file.jar?token=SECRET";
    const attempts = [
      () => Object.defineProperty(reply(url(1), jar(1)), "redirected", { value: true }),
      () => reply("https://127.0.0.1/" + secret, jar(1)),
      () => reply(url(2), jar(1)),
      () => Object.defineProperty(reply(url(1), jar(1)), "type", { value: "opaque" }),
      () => reply(url(1), jar(1), { status: 206 }),
      () => reply(url(1), jar(1), { headers: { "content-range": "bytes 0-8/9" } }),
      () => reply(url(1), secret, { status: 429 }),
      () => reply(url(1), secret, { status: 503 }),
      () => reply(url(1), secret, { status: 404 }),
      () => reply(url(1), null),
      ...["8", "10", "99999999999999999999", "09", "9.0", "9, 9"].map(length =>
        () => reply(url(1), jar(1), { headers: { "content-length": length } })),
      () => reply(url(1), jar(1).subarray(1)),
      () => reply(url(1), new ReadableStream({ start(c) { c.error(new Error(secret)); } })),
      () => { throw new TypeError(secret); },
    ];
    const batch = createDownloadBatch([mod(1)]);
    for (const respond of attempts) {
      get.mockImplementationOnce(async () => respond());
      const report = await batch.run(fresh());
      expect(report).toMatchObject({ verified: 0, failed: 1, receivedBytes: 0 });
      expect(report.items[0]?.error).toBeTruthy();
      expect(JSON.stringify(report)).not.toMatch(/SECRET|private-file|https:|127\.0\.0\.1/);
      await expect(batch.zip(fresh())).rejects.toThrow(DownloadError);
    }
    expect(get).toHaveBeenCalledTimes(attempts.length);
  });

  it("rejects an extra byte before EOF, cancels the stream and never computes a digest", async () => {
    const cancel = vi.fn();
    const digest = vi.spyOn(webcrypto.subtle, "digest");
    get.mockImplementationOnce(async address => reply(address, new ReadableStream({
      start(c) { c.enqueue(jar(1)); c.enqueue(new Uint8Array([1])); },
      cancel,
    })));
    const batch = createDownloadBatch([mod(1)]);
    const done = await batch.run(fresh());
    expect(cancel).toHaveBeenCalledOnce();
    expect(digest).not.toHaveBeenCalled();
    expect(done.items[0]?.error).toMatch(/大小/);
    expect(done.receivedBytes).toBe(0);
    await expect(batch.zip(fresh())).rejects.toThrow(DownloadError);
  });

  it("pauses both readers, keeping separate offsets and leaving queued requests untouched until continued", async () => {
    const cancel = vi.fn();
    get.mockImplementation(async address => {
      const i = address === url(1) ? 1 : 2;
      return reply(address, new ReadableStream({
        start(c) { c.enqueue(jar(i).subarray(0, i)); }, cancel,
      }));
    });
    const batch = createDownloadBatch([mod(1), mod(2), mod(3)]);
    const controller = new AbortController();
    const run = batch.run(controller.signal);
    await vi.waitFor(() => expect(batch.snapshot().receivedBytes).toBe(3));
    controller.abort(new Error("private/path"));
    await expect(run).rejects.toMatchObject({ name: "AbortError", message: "已取消。" });
    expect(get).toHaveBeenCalledTimes(2);
    expect(cancel).toHaveBeenCalledTimes(2);
    expect(get.mock.calls.every(([, init]) => init.signal?.aborted)).toBe(true);
    expect(batch.snapshot().items.every(item => item.status === "queued")).toBe(true);
    expect(batch.snapshot().items.map(item => item.bytes)).toEqual([1, 2, 0]);
    expect(batch.snapshot().transferredBytes).toBe(3);
    await expect(batch.zip(fresh())).rejects.toThrow(DownloadError);
    await expect(batch.run(controller.signal)).rejects.toMatchObject({ name: "AbortError" });
    expect(get).toHaveBeenCalledTimes(2);
    get.mockImplementation(async address => {
      if (address === url(3)) return reply(address, jar(3));
      const i = address === url(1) ? 1 : 2;
      return reply(address, jar(i).subarray(i), { status: 206, headers: { "content-range": "bytes " + i + "-8/9" } });
    });
    const result = await batch.run(fresh());
    expect(get.mock.calls.slice(2).map(([, init]) => init.headers)).toEqual([{ Range: "bytes=1-" }, { Range: "bytes=2-" }, undefined]);
    expect(result.items.map(item => item.resumedBytes)).toEqual([1, 2, undefined]);
    expect(result).toMatchObject({ receivedBytes: 27, transferredBytes: 27, verified: 3 });
    expect(await blobBytes(await batch.zip(fresh()))).toEqual(expected(1, 2, 3));
  });

  it("keeps only completed entries on abort, supports explicit retry and clears all data on dispose", async () => {
    get.mockImplementation(async address => address === url(1)
      ? reply(address, jar(1)) : reply(address, new ReadableStream()));
    const batch = createDownloadBatch([mod(1), mod(2)]);
    const controller = new AbortController();
    const run = batch.run(controller.signal, progress => {
      if (progress.verified === 1) controller.abort();
    });
    await expect(run).rejects.toMatchObject({ name: "AbortError" });
    expect(await blobBytes(await batch.zip(fresh()))).toEqual(expected(1));
    get.mockImplementationOnce(async address => reply(address, jar(2)));
    expect((await batch.run(fresh())).verified).toBe(2);
    expect(get.mock.calls.map(call => call[0])).toEqual([url(1), url(2), url(2)]);
    const cancelling = new AbortController();
    const saving = batch.zip(cancelling.signal);
    cancelling.abort();
    await expect(saving).rejects.toMatchObject({ name: "AbortError" });
    expect(await blobBytes(await batch.zip(fresh()))).toEqual(expected(1, 2));
    batch.dispose();
    batch.dispose();
    expect(batch.snapshot().items).toEqual([]);
    await expect(batch.zip(fresh())).rejects.toThrow(DownloadError);
    await expect(batch.run(fresh())).rejects.toThrow(DownloadError);
  });

  it("does not publish a digest that settles after the user has cleared the batch", async () => {
    let complete!: (value: ArrayBuffer) => void;
    vi.spyOn(webcrypto.subtle, "digest").mockImplementation(() => new Promise(resolve => { complete = resolve; }));
    get.mockImplementation(async address => reply(address, jar(1)));
    const batch = createDownloadBatch([mod(1)]);
    const history: DownloadProgress[] = [];
    const run = batch.run(fresh(), p => history.push(p));
    await vi.waitFor(() => expect(history.at(-1)?.items[0]?.status).toBe("verifying"));
    batch.dispose();
    await expect(run).rejects.toMatchObject({ name: "AbortError" });
    complete(Uint8Array.from(Buffer.from(mod(1).sha512, "hex")).buffer);
    await Promise.resolve();
    expect(history.some(p => p.verified)).toBe(false);
    expect(batch.snapshot().items).toEqual([]);
    await expect(batch.zip(fresh())).rejects.toThrow(DownloadError);
  });

  it("times out waiting for headers or data, keeps the live byte count and renews idle time only on progress", async () => {
    vi.useFakeTimers();
    const batch = createDownloadBatch([mod(1)]);
    get.mockImplementationOnce(() => new Promise(() => {}));
    const stalled = batch.run(fresh());
    await vi.advanceTimersByTimeAsync(30_001);
    expect((await stalled).items[0]?.error).toMatch(/超时/);
    expect(get.mock.calls[0]?.[1].signal?.aborted).toBe(true);
    let stream!: ReadableStreamDefaultController<Uint8Array>;
    get.mockImplementationOnce(async address => reply(address, new ReadableStream({ start(c) { stream = c; } })));
    const history: DownloadProgress[] = [];
    const retry = batch.run(fresh(), p => history.push(p));
    await vi.advanceTimersByTimeAsync(59_000);
    stream.enqueue(jar(1).subarray(0, 4));
    await vi.advanceTimersByTimeAsync(59_000);
    expect(history.at(-1)?.receivedBytes).toBe(4);
    expect(batch.snapshot().items[0]?.status).toBe("downloading");
    await vi.advanceTimersByTimeAsync(1001);
    expect((await retry).items[0]).toMatchObject({ error: expect.stringMatching(/超时/), status: "failed", bytes: 4 });
    expect(get).toHaveBeenCalledTimes(2);
    get.mockImplementationOnce(() => new Promise(() => {}));
    const stalledResume = batch.run(fresh());
    await vi.advanceTimersByTimeAsync(30_001);
    expect((await stalledResume).items[0]).toMatchObject({ status: "failed", bytes: 4 });
    expect(get.mock.calls[2]?.[1].headers).toEqual({ Range: "bytes=4-" });
    expect(batch.snapshot().transferredBytes).toBe(4);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("requires verification support before network access", async () => {
    vi.stubGlobal("crypto", {});
    await expect(createDownloadBatch([mod(1)]).run(fresh())).rejects.toThrow(DownloadError);
    expect(get).not.toHaveBeenCalled();
  });
});

describe("progress transfer between independent local download sessions", () => {
  for (const tag of [null, '"server-choice"']) it("rechecks complete files and a resumed suffix with tag " + tag, async () => {
    const headers = new Headers();
    if (tag) headers.set("etag", tag);
    const old = createDownloadBatch([mod(1), mod(2)]);
    get.mockResolvedValueOnce(reply(url(1), interrupted(jar(1).subarray(0, 4)), { headers }));
    get.mockResolvedValueOnce(reply(url(2), Uint8Array.from(jar(2))));
    expect(await old.run(fresh())).toMatchObject({ verified: 1, failed: 1 });
    const pieces = await old.savePieces(fresh());
    expect(pieces[0]?.tagHash).toBe(tag ? hash(Buffer.from(tag), "sha256") : null);
    expect(pieces[1]?.tagHash).toBeNull();
    old.dispose();
    const encoded = await Promise.all(pieces.map(async ({ project, blob, tagHash }) =>
      ({ project, tagHash, bytes: Uint8Array.from(await blobBytes(blob)) })));
    const next = createDownloadBatch([mod(1), mod(2)]);
    await next.restore(encoded, fresh());
    for (const row of encoded) row.bytes.fill(255);
    expect(next.snapshot()).toMatchObject({ transferredBytes: 0, receivedBytes: 13, verified: 1, failed: 0 });
    expect(await blobBytes(await next.zip(fresh()))).toEqual(expected(2));
    await expect(next.restore(encoded, fresh())).rejects.toThrow(DownloadError);
    expect(get).toHaveBeenCalledTimes(2);
    const again = await next.savePieces(fresh());
    expect(again[0]?.tagHash).toBe(pieces[0]?.tagHash);
    expect(await blobBytes(again[0]!.blob)).toEqual(jar(1).subarray(0, 4));
    headers.set("content-range", "bytes 4-8/9");
    get.mockResolvedValueOnce(reply(url(1), Uint8Array.from(jar(1).subarray(4)), { status: 206, headers }));
    const result = await next.run(fresh());
    expect(get).toHaveBeenCalledTimes(3);
    expect(get.mock.calls[2]?.[1].headers).toEqual({ Range: "bytes=4-" });
    expect(result).toMatchObject({ transferredBytes: 5, receivedBytes: 18, verified: 2 });
    expect(result.items[0]?.resumedBytes).toBe(4);
    expect(await blobBytes(await next.zip(fresh()))).toEqual(expected(1, 2));
    next.dispose();
  });

  it("rejects incomplete saves, wrong ordering and injected verified data atomically", async () => {
    const next = createDownloadBatch([mod(1), mod(2)]);
    const first = { project: "Project1", bytes: Uint8Array.from(jar(1)), tagHash: null };
    const second = { project: "Project2", bytes: Uint8Array.from(jar(2)), tagHash: null };
    for (const input of [[], [first, first], [second, first], [first, { ...second, bytes: first.bytes }],
      [{ ...first, bytes: new Uint8Array(0) }], [{ ...first, bytes: new Uint8Array(10) }],
      [{ ...first, tagHash: "0".repeat(64) }], [{ ...first, project: "Project0" }],
      [{ ...first, tagHash: '"invalid"', bytes: first.bytes.slice(0, 2) }]]) {
      await expect(next.restore(input, fresh())).rejects.toThrow(DownloadError);
      expect(next.snapshot().receivedBytes).toBe(0);
    }
    await expect(next.savePieces(fresh())).rejects.toThrow(DownloadError);
    await expect(next.zip(fresh())).rejects.toThrow(DownloadError);
    expect(get).not.toHaveBeenCalled();
    await next.restore([first, second], fresh());
    expect(await blobBytes(await next.zip(fresh()))).toEqual(expected(1, 2));
    next.dispose();
  });

  it("never splices mismatched validators or treats an unverified prefix as a complete file", async () => {
    const good = Uint8Array.from(jar(1));
    const tagHash = hash(Buffer.from('"issued"'), "sha256");
    for (const returned of [undefined, '"changed"', 'W/"issued"', '"issued"']) {
      const batch = createDownloadBatch([mod(1)]);
      await batch.restore([{ project: "Project1", bytes: good.slice(0, 4).fill(7), tagHash }], fresh());
      const headers = new Headers({ "content-range": "bytes 4-8/9" });
      if (returned) headers.set("etag", returned);
      get.mockResolvedValueOnce(reply(url(1), good.slice(4), { status: 206, headers }));
      const result = await batch.run(fresh());
      expect(result.items[0]?.error).toMatch(returned === '"issued"' ? /SHA-512/ : /范围/);
      expect(result.receivedBytes).toBe(0);
      await expect(batch.zip(fresh())).rejects.toThrow(DownloadError);
      batch.dispose();
    }
  });

  it("restarts on a full reply and aborts local work without a partial commit", async () => {
    const batch = createDownloadBatch([mod(1)]);
    const full = { project: "Project1", bytes: Uint8Array.from(jar(1)), tagHash: null };
    const abort = new AbortController();
    const restoring = batch.restore([full], abort.signal);
    await expect(batch.savePieces(fresh())).rejects.toThrow(DownloadError);
    abort.abort();
    await expect(restoring).rejects.toThrow();
    expect(batch.snapshot().verified).toBe(0);
    await batch.restore([{ ...full, bytes: full.bytes.slice(0, 4) }], fresh());
    get.mockResolvedValueOnce(reply(url(1), full.bytes));
    const result = await batch.run(fresh());
    expect(result.items[0]).toMatchObject({ restarted: true, bytes: 9, status: "verified" });
    expect(await blobBytes(await batch.zip(fresh()))).toEqual(expected(1));
    batch.dispose();
  });
});
