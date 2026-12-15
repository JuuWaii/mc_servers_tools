import { createHash, webcrypto } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
// @ts-expect-error The production exporter has no TypeScript declarations.
import { clientArchive, storedArchive } from "../../../../backend/runtime/client-pack/archive.js";
import { readLocalFile } from "../client-pack/compare";
import { readPlayerManifest, type ExpectedMod } from "../client-pack/verify";
import { readCheckpoint, writeCheckpoint } from "./checkpoint";
import {
  createDownloadBatch, DownloadError, MAX_BATCH_BYTES, modrinthVersionPage, willReorderDownloads,
  type DownloadOptions, type DownloadProgress,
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

describe("explicit local completion", () => {
  const local = (n: number, name = "private-" + n + ".jar") => new File([Uint8Array.from(jar(n))], name);
  const piece = (n: number, size = 3) => ({
    project: mod(n).project, bytes: Uint8Array.from(jar(n).subarray(0, size)), tagHash: null,
  });
  const serial = { connections: 1, retryInterrupted: false } as const;

  it("matches only selected hashes and sizes, snapshots the input and creates a canonical ZIP fully offline", async () => {
    vi.stubGlobal("fetch", undefined);
    const batch = createDownloadBatch([mod(1), mod(2)]);
    const other = new File(["x"], "mod-1.jar");
    const read = vi.fn().mockRejectedValue(new Error("should not be read"));
    Object.defineProperty(other, "arrayBuffer", { value: read });
    const files = [local(3, "mod-1.jar"), local(2, "../../private.JaR"), local(2), other, local(1, "重命名.jar")];
    const pending = batch.addLocal(files, fresh());
    files.length = 0;
    expect(await pending).toEqual({ added: 2, skipped: 3, bytes: 18 });
    expect(read).not.toHaveBeenCalled();
    expect(batch.snapshot()).toEqual({
      receivedBytes: 18, totalBytes: 18, transferredBytes: 0, verified: 2, failed: 0,
      items: [1, 2].map(n => ({ mod: mod(n), bytes: 9, status: "verified", local: true })),
    });
    expect(await batch.addLocal([local(1), local(2)], fresh())).toEqual({ added: 0, skipped: 2, bytes: 0 });
    expect(await blobBytes(await batch.zip(fresh()))).toEqual(expected(1, 2));
    await expect(batch.restore([piece(1)], fresh())).rejects.toThrow(DownloadError);
  });

  it("checks a private copy across blocks and stores the CRC of exactly those bytes", async () => {
    const content = Buffer.alloc(1024 ** 2 + 3, 0x3b);
    content[content.length - 1] = 0x3a;
    const selected = { ...mod(1), sha512: hash(content), size: content.length };
    const file = new File([Uint8Array.from(content)], "renamed.jar");
    const slices = vi.spyOn(file, "slice");
    const batch = createDownloadBatch([selected]);
    expect(await batch.addLocal([file], fresh())).toEqual({ added: 1, skipped: 0, bytes: content.length });
    expect(slices.mock.calls).toEqual([[0, 1024 ** 2], [1024 ** 2, content.length]]);
    const archive = storedArchive([["mods/Project1-Version1.jar", content]]);
    expect(hash(await blobBytes(await batch.zip(fresh())))).toBe(hash(archive));
    expect(get).not.toHaveBeenCalled();
  });

  it("keeps unmatched checkpoints and previously verified JARs through save, reopen and explicit Range", async () => {
    const mods = [mod(1), mod(2), mod(3)];
    const batch = createDownloadBatch(mods);
    await batch.restore([piece(1), piece(2, 9), piece(3)], fresh());
    const first = batch.snapshot();
    expect(await batch.addLocal([local(9), local(2)], fresh())).toEqual({ added: 0, skipped: 2, bytes: 0 });
    expect(batch.snapshot()).toEqual(first);
    expect(await batch.addLocal([local(1)], fresh())).toEqual({ added: 1, skipped: 0, bytes: 9 });
    expect(batch.snapshot().items.slice(1)).toEqual(first.items.slice(1));
    expect(await blobBytes(await batch.zip(fresh()))).toEqual(expected(1, 2));
    const versionId = "b".repeat(64);
    const progress = await writeCheckpoint(versionId, [mods], 0, await batch.savePieces(fresh()), fresh());
    const { pieces } = await readCheckpoint(new File([progress], "test.biresume"),
      { versionId, dependencies: { minecraft: "1.21.4" }, mods }, fresh());
    expect(pieces).toEqual([piece(1, 9), piece(2, 9), piece(3)]);
    const reopened = createDownloadBatch(mods);
    await reopened.restore(pieces, fresh());
    expect(reopened.snapshot().items[0]).toEqual({ mod: mod(1), status: "verified", bytes: 9 });
    expect(get).not.toHaveBeenCalled();
    get.mockResolvedValueOnce(reply(url(3), jar(3).subarray(3), { status: 206, headers: { "content-range": "bytes 3-8/9" } }));
    expect(await reopened.run(fresh())).toMatchObject({ transferredBytes: 6, verified: 3 });
    expect(get).toHaveBeenCalledOnce();
    expect(get.mock.calls[0]![1].headers).toEqual({ Range: "bytes=3-" });
    expect(await blobBytes(await reopened.zip(fresh()))).toEqual(expected(1, 2, 3));
  });

  it("replaces only the failed row, clearing retry/resume details without adding local bytes to traffic", async () => {
    vi.useFakeTimers();
    const batch = createDownloadBatch([mod(1)], { ...serial, retryInterrupted: true });
    get.mockResolvedValueOnce(reply(url(1), interrupted(jar(1).subarray(0, 3))))
      .mockResolvedValueOnce(reply(url(1), interrupted(jar(1).subarray(3, 5)),
        { status: 206, headers: { "content-range": "bytes 3-8/9" } }));
    const running = batch.run(fresh());
    await vi.advanceTimersByTimeAsync(2050);
    const failed = await running;
    expect(failed.items[0]).toMatchObject({ status: "failed", autoRetry: "attempted", resumedBytes: 3, bytes: 5 });
    vi.useRealTimers();
    await batch.addLocal([local(1)], fresh());
    expect(batch.snapshot().items[0]).toEqual({ mod: mod(1), bytes: 9, local: true, status: "verified" });
    expect(await batch.run(fresh())).toMatchObject({ verified: 1, transferredBytes: 5, receivedBytes: 9, failed: 0 });
    expect(get).toHaveBeenCalledTimes(2);
    expect(await blobBytes(await batch.zip(fresh()))).toEqual(expected(1));
  });

  it.each([429, 503])("preserves the %i deadline, including when all remaining files are supplied offline", async status => {
    const batch = createDownloadBatch([mod(1), mod(2), mod(3)], serial);
    get.mockResolvedValueOnce(reply(url(1), jar(1)))
      .mockResolvedValueOnce(reply(url(2), null, { status, headers: { "retry-after": "120" } }));
    const { retryAtMs } = await batch.run(fresh());
    expect(retryAtMs).toBeGreaterThan(Date.now());
    expect(await batch.addLocal([local(1), local(2)], fresh())).toEqual({ added: 1, skipped: 1, bytes: 9 });
    expect(batch.snapshot()).toMatchObject({ sourceBusy: status, retryAtMs, verified: 2, failed: 0, transferredBytes: 9 });
    expect(batch.snapshot().items[0]).not.toHaveProperty("local");
    await batch.addLocal([local(3)], fresh());
    expect(batch.snapshot()).not.toHaveProperty("sourceBusy");
    expect(batch.snapshot()).toMatchObject({ retryAtMs, verified: 3, transferredBytes: 9 });
    expect(await blobBytes(await batch.zip(fresh()))).toEqual(expected(1, 2, 3));
    expect(get).toHaveBeenCalledTimes(2);
  });

  it.each(["error", "short", "abort", "dispose"])("keeps staging private on a later read: %s", async mode => {
    const batch = createDownloadBatch([mod(1), mod(2), mod(3)]);
    await batch.restore([piece(1), piece(3, 9)], fresh());
    const before = batch.snapshot();
    const abort = new AbortController();
    let finish!: (b: ArrayBuffer) => void;
    const second = local(2);
    const wait = vi.fn(() => new Promise<ArrayBuffer>((resolve, reject) => {
      if (mode === "short") resolve(new ArrayBuffer(1));
      else if (mode === "error") reject(new Error("PRIVATE local path"));
      else finish = resolve;
    }));
    Object.defineProperty(second, "arrayBuffer", { value: wait });
    const pending = batch.addLocal([local(1), second], abort.signal);
    if (mode === "abort" || mode === "dispose") {
      await vi.waitFor(() => expect(wait).toHaveBeenCalledOnce());
      expect(batch.snapshot()).toEqual(before);
      if (mode === "abort") abort.abort("PRIVATE"); else batch.dispose();
      await expect(pending).rejects.toMatchObject({ name: "AbortError" });
      finish(Uint8Array.from(jar(2)).buffer);
    } else await expect(pending).rejects.toThrow(/^无法读取或校验所选 JAR/);
    if (mode === "dispose") expect(batch.snapshot().items).toEqual([]);
    else {
      expect(batch.snapshot()).toEqual(before);
      expect(await blobBytes(await batch.zip(fresh()))).toEqual(expected(3));
    }
    const next = createDownloadBatch([mod(2)]);
    expect((await next.addLocal([local(2)], fresh())).added).toBe(1);
    expect(get).not.toHaveBeenCalled();
  });

  it("shares the page permit with active downloads, releases on pause and blocks overlapping local work", async () => {
    const a = createDownloadBatch([mod(1)]), b = createDownloadBatch([mod(2)]);
    const cancel = new AbortController();
    get.mockResolvedValueOnce(reply(url(1), new ReadableStream({ start(c) { c.enqueue(jar(1).subarray(0, 3)); } })));
    const running = a.run(cancel.signal);
    await vi.waitFor(() => expect(a.snapshot().receivedBytes).toBe(3));
    await expect(a.addLocal([local(1)], fresh())).rejects.toThrow(DownloadError);
    await expect(b.addLocal([local(2)], fresh())).rejects.toThrow(DownloadError);
    cancel.abort();
    await expect(running).rejects.toMatchObject({ name: "AbortError" });
    const pending = a.addLocal([local(1)], fresh());
    expect(a.setConnections(4)).toBe(false);
    await expect(a.zip(fresh())).rejects.toThrow(DownloadError);
    await expect(a.savePieces(fresh())).rejects.toThrow(DownloadError);
    await expect(b.addLocal([local(2)], fresh())).rejects.toThrow(DownloadError);
    await expect(b.run(fresh())).rejects.toThrow(DownloadError);
    expect(await pending).toEqual({ added: 1, skipped: 0, bytes: 9 });
    expect(a.snapshot()).toMatchObject({ transferredBytes: 3, verified: 1, receivedBytes: 9 });
    expect(get).toHaveBeenCalledOnce();
  });

  it("rejects a bad selection without accepting earlier matches or consuming the fresh restore slot", async () => {
    const batch = createDownloadBatch([mod(1)]);
    const good = local(1);
    for (const bad of [[], Array(513).fill(good), [good, null], [good, new Blob()], [good, local(1, "x.jar.txt")]]) {
      await expect(batch.addLocal(bad as File[], fresh())).rejects.toThrow(DownloadError);
    }
    expect(batch.snapshot().verified).toBe(0);
    await batch.restore([piece(1)], fresh());
    expect(get).not.toHaveBeenCalled();
  });

  it("bounds count and candidate volume before any read and ignores unrelated sizes", async () => {
    const batch = createDownloadBatch([{ ...mod(1), size: MAX_BATCH_BYTES }]);
    const probe = vi.fn(() => { throw new Error("private path"); });
    const files = [1, 2, 3].map(i => Object.defineProperties(local(i), {
      size: { value: MAX_BATCH_BYTES }, slice: { value: probe },
    }));
    await expect(batch.addLocal(files, fresh())).rejects.toThrow(/256 MiB/);
    expect(probe).not.toHaveBeenCalled();
    expect(await batch.addLocal(Array(512).fill(local(1)), fresh())).toEqual({ added: 0, skipped: 512, bytes: 0 });
    await expect(batch.addLocal([files[0]!, files[1]!, files[0]!], fresh())).rejects.toThrow(/^无法读取/);
    expect(probe).toHaveBeenCalledOnce();
    expect(batch.snapshot().receivedBytes).toBe(0);
    expect(get).not.toHaveBeenCalled();
  });

  it("serializes verification, ignores late digest completion and releases the permit on abort", async () => {
    const a = createDownloadBatch([mod(1), mod(2)]);
    const cancel = new AbortController();
    let finish!: (value: ArrayBuffer) => void;
    const digest = vi.spyOn(webcrypto.subtle, "digest").mockImplementationOnce(() =>
      new Promise<ArrayBuffer>(resolve => { finish = resolve; }));
    const second = local(2);
    const read = vi.fn(() => Promise.resolve(Uint8Array.from(jar(2)).buffer));
    Object.defineProperty(second, "arrayBuffer", { value: read });
    const pending = a.addLocal([local(1), second], cancel.signal);
    await vi.waitFor(() => expect(digest).toHaveBeenCalledOnce());
    expect(read).not.toHaveBeenCalled();
    cancel.abort();
    await expect(pending).rejects.toMatchObject({ name: "AbortError" });
    finish(Uint8Array.from(Buffer.from(hash(jar(1)), "hex")).buffer);
    expect(await a.addLocal([second], fresh())).toEqual({ added: 1, skipped: 0, bytes: 9 });
    expect(read).toHaveBeenCalledOnce();
    expect(await blobBytes(await a.zip(fresh()))).toEqual(expected(2));
    expect(get).not.toHaveBeenCalled();
  });

  it("an explicit network run after partial local completion requests only missing projects", async () => {
    const batch = createDownloadBatch([mod(1), mod(2), mod(3)]);
    await batch.addLocal([local(3), local(1)], fresh());
    expect(get).not.toHaveBeenCalled();
    get.mockResolvedValueOnce(reply(url(2), jar(2)));
    const result = await batch.run(fresh());
    expect(get.mock.calls.map(([address]) => address)).toEqual([url(2)]);
    expect(result.items.map(item => item.local)).toEqual([true, undefined, true]);
    expect(result).toMatchObject({ receivedBytes: 27, transferredBytes: 9, verified: 3 });
    expect(await blobBytes(await batch.zip(fresh()))).toEqual(expected(1, 2, 3));
  });
});

describe("local completion from a previously saved mod ZIP", () => {
  const local = (n: number) => new File([Uint8Array.from(jar(n))], n + ".jar");
  const zip = (bytes: Buffer) => new File([Uint8Array.from(bytes)], "private-name.zip");
  const save = async (ids: number[], selected = ids) => {
    const old = createDownloadBatch(ids.map(mod));
    await old.addLocal(selected.map(local), fresh());
    return new File([await old.zip(fresh())], "已保存.ZiP");
  };

  it("reuses a real full ZIP against an updated manifest, reading only matching, missing bodies", async () => {
    const previous = await save([1, 2, 3, 4, 5, 6]);
    const mods = [mod(6), mod(2), { ...mod(3), version: "Version8" }, mod(4), mod(7),
      { ...mod(5), size: 11 }, { ...mod(1), title: "new-name.jar" }];
    const batch = createDownloadBatch(mods);
    await batch.addLocal([local(4)], fresh());
    const whole = vi.fn();
    Object.defineProperty(previous, "arrayBuffer", { value: whole });
    const reads = vi.spyOn(previous, "slice");
    const digest = vi.spyOn(webcrypto.subtle, "digest");
    const selected = [previous];
    const pending = batch.addLocal(selected, fresh());
    selected.length = 0;
    expect(await pending).toEqual({ archive: true, added: 3, skipped: 3, bytes: 27 });
    expect(whole).not.toHaveBeenCalled();
    expect(reads.mock.calls.filter(([from, to]) => to! - from! === 9)).toEqual([[56, 65], [121, 130], [381, 390]]);
    expect(digest).toHaveBeenCalledTimes(3);
    expect(batch.snapshot()).toMatchObject({ verified: 4, receivedBytes: 36, transferredBytes: 0 });
    expect(batch.snapshot().items.map(item => item.mod)).toEqual(mods);
    expect(await blobBytes(await batch.zip(fresh()))).toEqual(expected(6, 2, 4, 1));
    expect(await batch.addLocal([previous], fresh())).toEqual({ archive: true, added: 0, skipped: 6, bytes: 0 });
    expect(digest).toHaveBeenCalledTimes(3);
    expect(get).not.toHaveBeenCalled();
  });

  it("applies a partial ZIP after pause, keeps the unrelated prefix and round-trips through a checkpoint", async () => {
    const previous = await save([1, 2, 3], [1, 3]);
    const mods = [mod(3), mod(2), mod(1)];
    const batch = createDownloadBatch(mods);
    const controller = new AbortController();
    for (const n of [3, 2]) get.mockResolvedValueOnce(reply(url(n), new ReadableStream({
      start(c) { c.enqueue(jar(n).subarray(0, 3)); },
    })));
    const run = batch.run(controller.signal);
    await vi.waitFor(() => expect(batch.snapshot().receivedBytes).toBe(6));
    await expect(batch.addLocal([previous], fresh())).rejects.toThrow(DownloadError);
    controller.abort();
    await expect(run).rejects.toMatchObject({ name: "AbortError" });
    expect(await batch.addLocal([previous], fresh())).toEqual({ archive: true, added: 2, skipped: 0, bytes: 18 });
    expect(batch.snapshot()).toMatchObject({ transferredBytes: 6, receivedBytes: 21, verified: 2 });
    expect(batch.snapshot().items[0]).toEqual({ mod: mod(3), status: "verified", bytes: 9, local: true });
    const versionId = "b".repeat(64);
    const progress = await writeCheckpoint(versionId, [mods], 0, await batch.savePieces(fresh()), fresh());
    const { pieces } = await readCheckpoint(new File([progress], "test.biresume"),
      { versionId, dependencies: { minecraft: "1.21.4" }, mods }, fresh());
    expect(pieces.map(p => p.bytes.length)).toEqual([9, 3, 9]);
    const reopened = createDownloadBatch(mods);
    await reopened.restore(pieces, fresh());
    expect(await blobBytes(await reopened.zip(fresh()))).toEqual(expected(3, 1));
    expect(get).toHaveBeenCalledTimes(2);
  });

  it.each([429, 503])("retains the %i deadline and real traffic while filling files offline", async status => {
    const previous = await save([1, 2]);
    const batch = createDownloadBatch([1, 2, 3].map(mod), { connections: 1, retryInterrupted: false });
    get.mockResolvedValueOnce(reply(url(1), jar(1)))
      .mockResolvedValueOnce(reply(url(2), null, { status, headers: { "retry-after": "60" } }));
    const { retryAtMs } = await batch.run(fresh());
    expect(await batch.addLocal([previous], fresh())).toEqual({ archive: true, added: 1, skipped: 1, bytes: 9 });
    expect(batch.snapshot()).toMatchObject({ sourceBusy: status, retryAtMs, transferredBytes: 9, failed: 0 });
    expect(batch.snapshot().items[0]).not.toHaveProperty("local");
    await batch.addLocal([await save([3])], fresh());
    expect(batch.snapshot()).not.toHaveProperty("sourceBusy");
    expect(batch.snapshot()).toMatchObject({ retryAtMs, transferredBytes: 9, verified: 3 });
    expect(get).toHaveBeenCalledTimes(2);
  });

  it("requires the right SHA-512 even when both names, sizes and CRCs are valid", async () => {
    const batch = createDownloadBatch([mod(1), mod(2), mod(3)]);
    const swapped = storedArchive([["mods/Project1-Version1.jar", jar(2)], ["mods/Project2-Version2.jar", jar(1)],
      ["mods/Project3-Version3.jar", jar(3)]]);
    expect(await batch.addLocal([zip(swapped)], fresh())).toEqual({ archive: true, added: 1, skipped: 2, bytes: 9 });
    expect(await blobBytes(await batch.zip(fresh()))).toEqual(expected(3));
    expect(get).not.toHaveBeenCalled();
  });

  it.each(["CRC", "short read", "read error", "abort", "dispose"])("never commits an earlier match on a later %s", async failure => {
    const batch = createDownloadBatch([1, 2, 3].map(mod));
    await batch.restore([1, 3].map(n => ({
      project: mod(n).project, bytes: Uint8Array.from(jar(n).subarray(0, n === 1 ? 3 : 9)), tagHash: null,
    })), fresh());
    const before = batch.snapshot();
    const input = expected(1, 2);
    if (failure === "CRC") input[121] ^= 1;
    const previous = zip(input);
    const slice = previous.slice.bind(previous);
    const stop = new AbortController();
    let finish!: (bytes: ArrayBuffer) => void;
    vi.spyOn(previous, "slice").mockImplementation((start, end) => {
      const part = slice(start, end);
      if (start !== 121 || failure === "CRC") return part;
      return Object.defineProperty(part, "arrayBuffer", { value: async () => {
        if (failure === "short read") return new ArrayBuffer(8);
        if (failure === "read error") throw new Error("private-name.zip");
        return new Promise<ArrayBuffer>(resolve => { finish = resolve; });
      } });
    });
    const pending = batch.addLocal([previous], stop.signal);
    if (failure === "abort" || failure === "dispose") {
      await vi.waitFor(() => expect(finish).toBeTypeOf("function"));
      expect(batch.snapshot()).toEqual(before);
      await expect(createDownloadBatch([mod(1)]).run(fresh())).rejects.toThrow(DownloadError);
      if (failure === "abort") stop.abort("private"); else batch.dispose();
      await expect(pending).rejects.toMatchObject({ name: "AbortError" });
      finish(Uint8Array.from(jar(2)).buffer);
    } else await expect(pending).rejects.toThrow(/^模组 ZIP 中/);
    if (failure === "dispose") expect(batch.snapshot().items).toEqual([]);
    else {
      expect(batch.snapshot()).toEqual(before);
      expect(await blobBytes(await batch.zip(fresh()))).toEqual(expected(3));
      expect((await batch.savePieces(fresh())).map(p => p.blob.size)).toEqual([3, 9]);
    }
    expect(get).not.toHaveBeenCalled();
  });

  it("combines full and partial exports in one pass, keeping order and skipping previously matched copies", async () => {
    const first = await save([1, 2, 3], [2, 3]);
    const second = await save([3, 4, 1, 2, 5]);
    const last = await save([1, 4], [4]);
    const mods = [mod(4), mod(3), mod(1), { ...mod(2), version: "Version9" }, { ...mod(5), size: 10 }];
    const batch = createDownloadBatch(mods);
    await batch.addLocal([local(1)], fresh());
    const before = batch.snapshot();
    const selected = [first, second, last];
    const reads = selected.map(file => vi.spyOn(file, "slice"));
    const report = vi.fn((_index: number, _total: number) => {
      selected.length = 0;
      expect(batch.snapshot()).toEqual(before);
      expect(batch.prioritize(mod(2).project)).toBe(false);
    });
    expect(await batch.addLocal(selected, fresh(), report)).toEqual({
      archive: true, archives: 3, added: 2, skipped: 6, bytes: 18,
    });
    expect(report.mock.calls).toEqual([[1, 3], [2, 3], [3, 3]]);
    expect(reads.map(spy => spy.mock.calls.filter(([a, b]) => b! - a! === 9))).toEqual([
      [[121, 130]], [[121, 130]], [],
    ]);
    expect(batch.snapshot()).toMatchObject({ verified: 3, receivedBytes: 27, transferredBytes: 0 });
    expect(batch.snapshot().items.map(row => row.mod)).toEqual(mods);
    expect(await blobBytes(await batch.zip(fresh()))).toEqual(expected(4, 3, 1));
    expect(get).not.toHaveBeenCalled();
  });

  it("allows a later match after an earlier wrong SHA, and accepts eight distinct ZIPs with identical names", async () => {
    const mismatch = zip(storedArchive([["mods/Project1-Version1.jar", jar(9)]]));
    const batch = createDownloadBatch([mod(1), mod(2)]);
    const copies = Array.from({ length: 7 }, () => zip(expected(1, 2)));
    const report = vi.fn();
    const digest = vi.spyOn(webcrypto.subtle, "digest");
    expect(await batch.addLocal([mismatch, ...copies], fresh(), report)).toEqual({
      archive: true, archives: 8, added: 2, skipped: 13, bytes: 18,
    });
    expect(report.mock.calls).toEqual(Array.from({ length: 8 }, (_, i) => [i + 1, 8]));
    expect(digest).toHaveBeenCalledTimes(3);
    expect(await blobBytes(await batch.zip(fresh()))).toEqual(expected(1, 2));
    expect(get).not.toHaveBeenCalled();
  });

  it("keeps the original Range prefix and 429 delay while matching a different project from multiple ZIPs", async () => {
    const mods = [1, 2, 3, 4].map(mod);
    const batch = createDownloadBatch(mods, { connections: 1, retryInterrupted: false });
    get.mockResolvedValueOnce(reply(url(1), interrupted(jar(1).subarray(0, 3)), { headers: { etag: '"prefix"' } }))
      .mockResolvedValueOnce(reply(url(2), null, { status: 429, headers: { "retry-after": "120" } }));
    const before = await batch.run(fresh());
    expect(before).toMatchObject({ sourceBusy: 429, transferredBytes: 3, receivedBytes: 3 });
    const first = await batch.savePieces(fresh());
    expect(first[0]?.tagHash).toMatch(/^[0-9a-f]{64}$/);
    const summary = await batch.addLocal([zip(expected(2, 3)), zip(expected(2, 9))], fresh());
    expect(summary).toEqual({ archive: true, archives: 2, added: 2, skipped: 2, bytes: 18 });
    expect(batch.snapshot()).toMatchObject({
      sourceBusy: 429, retryAtMs: before.retryAtMs, verified: 2, transferredBytes: 3, receivedBytes: 21,
    });
    expect(batch.snapshot().items[0]).toEqual(before.items[0]);
    const pieces = await batch.savePieces(fresh());
    expect(pieces[0]?.tagHash).toBe(first[0]?.tagHash);
    expect(await blobBytes(pieces[0]!.blob)).toEqual(jar(1).subarray(0, 3));
    expect(await blobBytes(await batch.zip(fresh()))).toEqual(expected(2, 3));
    await batch.addLocal([zip(expected(4)), zip(expected(1))], fresh());
    expect(batch.snapshot()).not.toHaveProperty("sourceBusy");
    expect(batch.snapshot()).toMatchObject({ verified: 4, transferredBytes: 3, retryAtMs: before.retryAtMs });
    expect(await blobBytes(await batch.zip(fresh()))).toEqual(expected(1, 2, 3, 4));
    expect(get).toHaveBeenCalledTimes(2);
  });

  it.each(["directory", "CRC", "read", "cancel", "dispose", "callback"])(
    "rolls back every ZIP if the second archive fails during %s", async problem => {
      const batch = createDownloadBatch([1, 2, 3].map(mod));
      await batch.restore([1, 3].map(n => ({
        project: mod(n).project, bytes: Uint8Array.from(jar(n).subarray(0, n === 1 ? 3 : 9)), tagHash: null,
      })), fresh());
      const before = batch.snapshot();
      const stop = new AbortController();
      const last = expected(2);
      if (problem === "CRC") last[56] ^= 1;
      if (problem === "directory") last[0] ^= 1;
      const second = zip(last);
      const slice = second.slice.bind(second);
      const reads = vi.spyOn(second, "slice").mockImplementation((start, end) => {
        if (problem === "read" && start === 56) throw new Error("PRIVATE/secret.jar");
        return slice(start, end);
      });
      const report = vi.fn((index: number) => {
        if (index !== 2) return;
        if (problem === "cancel") stop.abort("PRIVATE");
        if (problem === "dispose") batch.dispose();
        if (problem === "callback") throw new DownloadError("PRIVATE/secret.zip");
      });
      // The directory of a later ZIP must still be validated if all JARs
      // were already satisfied by the earlier selection.
      const first = problem === "directory" ? zip(expected(1, 2)) : zip(expected(1));
      const pending = batch.addLocal([first, second, zip(expected(2))], stop.signal, report);
      if (problem === "cancel" || problem === "dispose") {
        await expect(pending).rejects.toMatchObject({ name: "AbortError", message: "已取消。" });
        expect(reads).not.toHaveBeenCalled();
      } else {
        await expect(pending).rejects.toThrow(DownloadError);
        await expect(pending).rejects.not.toThrow(/PRIVATE|secret|private-name/);
      }
      expect(report.mock.calls).toEqual([[1, 3], [2, 3]]);
      if (problem === "dispose") expect(batch.snapshot().items).toEqual([]);
      else {
        expect(batch.snapshot()).toEqual(before);
        expect((await batch.savePieces(fresh())).map(piece => piece.blob.size)).toEqual([3, 9]);
        expect(await blobBytes(await batch.zip(fresh()))).toEqual(expected(3));
      }
      expect(get).not.toHaveBeenCalled();
    });

  it("rejects mixed, repeated or excessive selections before reads and reports only for multiple ZIPs", async () => {
    const batch = createDownloadBatch([mod(1)]);
    const previous = zip(expected(1));
    const slice = vi.spyOn(previous, "slice");
    const report = vi.fn();
    for (const files of [[previous, local(1)], [local(1), previous], [previous, previous],
      [previous, ...Array.from({ length: 8 }, () => zip(expected(1)))], [previous, zip(expected(2)), local(2)]]) {
      await expect(batch.addLocal(files, fresh(), report)).rejects.toThrow(/单独选择/);
    }
    expect(slice).not.toHaveBeenCalled();
    expect(batch.snapshot().verified).toBe(0);
    expect(await batch.addLocal([local(1)], fresh(), report)).toEqual({ added: 1, skipped: 0, bytes: 9 });
    expect(await batch.addLocal([previous], fresh(), report)).toEqual({ archive: true, added: 0, skipped: 1, bytes: 0 });
    expect(report).not.toHaveBeenCalled();
    expect(get).not.toHaveBeenCalled();
  });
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

describe("player file order and manual priority", () => {
  const options: DownloadOptions = { connections: 2, retryInterrupted: false, largeFirst: true };
  const serial: DownloadOptions = { connections: 1, retryInterrupted: false };
  const project = (n: number) => "Project" + n;
  const ids = [1, 2, 3, 4, 5, 6];
  const bodies = [12, 28, 28, 15, 45, 60].map((size, i) => Buffer.alloc(size, i + 1));
  const body = (n: number) => bodies[n - 1]!;
  const mods = ids.map(n => ({ ...mod(n), size: body(n).length, sha512: hash(body(n)) }));
  const piece = (n: number, length: number) => ({
    project: mod(n).project, bytes: Uint8Array.from(body(n).subarray(0, length)), tagHash: null,
  });
  const archive = storedArchive(ids.map(n => ["mods/Project" + n + "-Version" + n + ".jar", body(n)]));
  const calls = () => get.mock.calls.map(([address]) => address);
  const serve = async (address: string, init: RequestInit) => {
    const data = body(ids.find(n => address === url(n))!);
    const start = Number(new Headers(init.headers).get("range")?.match(/^bytes=(\d+)-$/)?.[1] ?? 0);
    return start ? reply(address, data.subarray(start), { status: 206,
      headers: { "content-range": "bytes " + start + "-" + (data.length - 1) + "/" + data.length } })
      : reply(address, data);
  };

  it("moves only unassigned files, reports immediately and rejects re-entry without disturbing manifest order", async () => {
    const batch = createDownloadBatch(mods, serial);
    expect(batch.prioritize(project(5))).toBe(false);
    expect(batch.snapshot()).not.toHaveProperty("nextProject");
    await batch.addLocal([new File([Uint8Array.from(body(2))], "local.jar")], fresh());
    const history: DownloadProgress[] = [];
    const reentry: boolean[] = [];
    get.mockImplementation(serve);
    const run = batch.run(fresh(), view => {
      history.push(view);
      if (history.length <= 3) reentry.push(batch.prioritize(project(6)));
    });
    expect(history[0]?.nextProject).toBe(project(3));
    for (const value of [null, 5, "", " Project5", "project5", project(7), project(1), project(2), project(3)]) {
      expect(batch.prioritize(value as string)).toBe(false);
    }
    expect(history).toHaveLength(1);
    expect(batch.prioritize(project(5))).toBe(true);
    expect(history.at(-1)).toEqual(batch.snapshot());
    expect(batch.prioritize(project(5))).toBe(false);
    expect(batch.prioritize(project(4))).toBe(true);
    expect(history.map(view => view.nextProject)).toEqual([3, 5, 4].map(project));
    expect(reentry).toEqual([false, false, false]);
    expect(calls()).toEqual([url(1)]);
    expect(await run).not.toHaveProperty("nextProject");
    expect(calls()).toEqual([1, 4, 5, 3, 6].map(url));
    for (const view of history) {
      expect(view.items.map(item => item.mod)).toEqual(mods);
      if (view.nextProject) expect(view.items.find(item => item.mod.project === view.nextProject)?.status).toBe("queued");
    }
    expect(batch.prioritize(project(3))).toBe(false);
    expect(await blobBytes(await batch.zip(fresh()))).toEqual(archive);
  });

  it("promotes ahead of the large-first suffix across upshifts and downshifts without preemption", async () => {
    const batch = createDownloadBatch(mods, options);
    get.mockImplementation(serve);
    const run = batch.run(fresh());
    expect(batch.snapshot().nextProject).toBe(project(2));
    expect(batch.prioritize(project(1))).toBe(true);
    expect(calls()).toEqual([6, 5].map(url));
    expect(batch.setConnections(4)).toBe(true);
    expect(calls()).toEqual([6, 5, 1, 2].map(url));
    expect(batch.setConnections(1)).toBe(true);
    expect(batch.snapshot().nextProject).toBe(project(3));
    expect(batch.prioritize(project(4))).toBe(true);
    expect(batch.snapshot().nextProject).toBe(project(4));
    expect(get).toHaveBeenCalledTimes(4);
    expect(await run).toMatchObject({ verified: 6, transferredBytes: 188 });
    expect(calls()).toEqual([6, 5, 1, 2, 4, 3].map(url));
    expect(get.mock.calls.every(([, init]) => !init.signal?.aborted)).toBe(true);
    expect(await blobBytes(await batch.zip(fresh()))).toEqual(archive);
  });

  it("restores the next marker if a synchronous downshift returns a reserved row before GET", async () => {
    const batch = createDownloadBatch(mods, serial);
    get.mockImplementation(serve);
    let latest: DownloadProgress | undefined;
    const adjustments: boolean[] = [];
    const run = batch.run(fresh(), view => {
      latest = view;
      if (view.items[1]?.status === "downloading") adjustments.push(batch.setConnections(1));
      else if (adjustments.length === 1) adjustments.push(batch.setConnections(4));
    });
    batch.setConnections(4);
    expect(calls()).toEqual([url(1)]);
    expect(adjustments).toEqual([true, false]);
    expect(latest?.nextProject).toBe(project(2));
    expect(latest).toEqual(batch.snapshot());
    expect(batch.prioritize(project(4))).toBe(true);
    await run;
    expect(calls()).toEqual([1, 4, 2, 3, 5, 6].map(url));
  });

  it("forgets promotions on pause, keeps checkpoint order and resumes with a new queue", async () => {
    const batch = createDownloadBatch(mods, serial);
    await batch.restore([piece(2, 7), piece(4, 5)], fresh());
    const controller = new AbortController();
    get.mockImplementationOnce(() => new Promise(() => {})).mockImplementation(serve);
    const run = batch.run(controller.signal);
    expect(batch.prioritize(project(4))).toBe(true);
    controller.abort();
    expect(batch.snapshot()).not.toHaveProperty("nextProject");
    expect(batch.prioritize(project(5))).toBe(false);
    await expect(run).rejects.toMatchObject({ name: "AbortError" });
    expect(batch.prioritize(project(4))).toBe(false);
    const saving = batch.savePieces(fresh());
    expect(batch.prioritize(project(6))).toBe(false);
    expect((await saving).map(p => p.project)).toEqual([2, 4].map(project));
    expect(await batch.run(fresh())).toMatchObject({ verified: 6, transferredBytes: 176 });
    expect(calls()).toEqual([1, ...ids].map(url));
    expect(await blobBytes(await batch.zip(fresh()))).toEqual(archive);
  });

  it("rejects verifying rows, never changes a pending digest and drops the queue on disposal", async () => {
    const batch = createDownloadBatch(mods, serial);
    get.mockImplementation(serve);
    let finish!: (value: ArrayBuffer) => void;
    vi.spyOn(webcrypto.subtle, "digest").mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    const run = batch.run(fresh());
    await vi.waitFor(() => expect(finish).toBeTypeOf("function"));
    expect(batch.snapshot().items[0]?.status).toBe("verifying");
    expect(batch.prioritize(project(1))).toBe(false);
    expect(batch.prioritize(project(4))).toBe(true);
    batch.dispose();
    expect(batch.snapshot()).not.toHaveProperty("nextProject");
    expect(batch.prioritize(project(3))).toBe(false);
    finish(Uint8Array.from(Buffer.from(mods[0]!.sha512, "hex")).buffer);
    await expect(run).rejects.toMatchObject({ name: "AbortError" });
    expect(calls()).toEqual([url(1)]);
  });

  it("leaves failed files and waiting retries out of the queue and always admits due retries first", async () => {
    vi.useFakeTimers();
    const batch = createDownloadBatch(mods, { ...serial, retryInterrupted: true });
    const controller = new AbortController();
    get.mockResolvedValueOnce(reply(url(1), interrupted(body(1).subarray(0, 3))))
      .mockResolvedValueOnce(reply(url(2), null, { status: 404 }))
      .mockImplementation(() => new Promise(() => {}));
    const run = batch.run(controller.signal);
    try {
      await vi.advanceTimersByTimeAsync(1999);
      const view = batch.snapshot();
      expect(view.items[0]).toMatchObject({ status: "queued", autoRetry: "waiting" });
      expect(view.items[1]?.status).toBe("failed");
      expect(view.nextProject).toBe(project(4));
      expect(batch.prioritize(project(1))).toBe(false);
      expect(batch.prioritize(project(2))).toBe(false);
      expect(batch.prioritize(project(6))).toBe(true);
      await vi.advanceTimersByTimeAsync(1);
      expect(batch.setConnections(2)).toBe(true);
      expect(calls()).toEqual([1, 2, 3, 1].map(url));
      expect(get.mock.calls[3]![1].headers).toEqual({ Range: "bytes=3-" });
      expect(batch.snapshot().nextProject).toBe(project(6));
      expect(batch.setConnections(4)).toBe(true);
      expect(calls()).toEqual([1, 2, 3, 1, 6, 4].map(url));
      expect(batch.snapshot().nextProject).toBe(project(5));
    } finally {
      controller.abort();
      await expect(run).rejects.toMatchObject({ name: "AbortError" });
    }
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each([429, 503])("hides the next project and blocks changes on %i while a sibling is active", async status => {
    const batch = createDownloadBatch(mods);
    let release!: (response: Response) => void;
    get.mockResolvedValueOnce(reply(url(1), null, { status, headers: { "Retry-After": "20" } }))
      .mockImplementationOnce(() => new Promise(resolve => { release = resolve; }));
    const history: DownloadProgress[] = [];
    const run = batch.run(fresh(), view => history.push(view));
    expect(batch.prioritize(project(5))).toBe(true);
    await vi.waitFor(() => expect(batch.snapshot().sourceBusy).toBe(status));
    expect(batch.prioritize(project(6))).toBe(false);
    expect(history.at(-1)).not.toHaveProperty("nextProject");
    expect(batch.snapshot()).not.toHaveProperty("nextProject");
    release(reply(url(2), body(2)));
    expect(await run).toMatchObject({ sourceBusy: status, verified: 1, failed: 1 });
    expect(calls()).toEqual([1, 2].map(url));
  });

  it.each([2, 4] as const)("starts the largest tail first on %i lanes, retaining ties, views and ZIP order", async connections => {
    get.mockImplementation(serve);
    const config = { ...options, connections };
    const batch = createDownloadBatch(mods, config);
    expect(willReorderDownloads(batch.snapshot().items, config)).toBe(true);
    expect(get).not.toHaveBeenCalled();
    config.largeFirst = false;
    const views: DownloadProgress[] = [];
    const pending = batch.run(fresh(), p => views.push(p));
    const order = [6, 5, 2, 3, 4, 1].map(url);
    expect(calls()).toEqual(order.slice(0, connections));
    expect(await pending).toMatchObject({ verified: 6, transferredBytes: 188 });
    expect(calls()).toEqual(order);
    for (const view of views) expect(view.items.map(item => item.mod)).toEqual(mods);
    expect(willReorderDownloads(batch.snapshot().items, options)).toBe(false);
    expect(await blobBytes(await batch.zip(fresh()))).toEqual(archive);
  });

  it("requires an explicit own boolean, multiple initial lanes, a backlog and an actual inversion", async () => {
    get.mockImplementation(serve);
    const old = { connections: 2, retryInterrupted: false } as const;
    const inherited = Object.assign(Object.create({ get largeFirst() { throw new Error("inherited"); } }), old);
    for (const config of [undefined, old, inherited, { ...old, largeFirst: false }, { ...old, largeFirst: "true" },
      { ...options, extra: true }, { ...options, connections: 1 }]) {
      get.mockClear();
      const batch = createDownloadBatch(mods, config);
      expect(willReorderDownloads(batch.snapshot().items, config)).toBe(false);
      const pending = batch.run(fresh());
      expect(batch.setConnections(4)).toBe(true);
      expect((await pending).verified).toBe(6);
      expect(calls()).toEqual(ids.map(url));
    }
    const sorted = createDownloadBatch([6, 5, 2, 3, 4, 1].map(n => mods[n - 1]!));
    expect(willReorderDownloads(sorted.snapshot().items, options)).toBe(false);
    await sorted.restore([piece(6, 57)], fresh());
    expect(willReorderDownloads(sorted.snapshot().items, options)).toBe(true);
    expect(willReorderDownloads(sorted.snapshot().items, options, "full")).toBe(false);
  });

  it.each(["resume", "extended", "full", "no backlog"])("orders only missing files on %s, skipping local and verified entries", async scenario => {
    get.mockImplementation(serve);
    const batch = createDownloadBatch(mods);
    await batch.restore([piece(2, 28), piece(3, 5), piece(5, 36)], fresh());
    await batch.addLocal([new File([Uint8Array.from(body(6))], "renamed.jar")], fresh());
    const config: DownloadOptions = { ...options, connections: scenario === "no backlog" ? 4 : 2, extendedWait: scenario === "extended" };
    const full = scenario === "full";
    const mode = full ? "full" : "resume";
    const order = scenario === "no backlog" ? [1, 3, 4, 5] : full ? [5, 3, 4, 1] : [3, 4, 1, 5];
    expect(willReorderDownloads(batch.snapshot().items, config, mode)).toBe(scenario !== "no backlog");
    const result = await batch.run(fresh(), undefined, config, mode);
    expect(calls()).toEqual(order.map(url));
    expect(get.mock.calls.map(([, init]) => init.headers)).toEqual(order.map(n =>
      full ? undefined : n === 3 ? { Range: "bytes=5-" } : n === 5 ? { Range: "bytes=36-" } : undefined));
    expect(result).toMatchObject({ verified: 6, receivedBytes: 188, transferredBytes: full ? 100 : 59 });
    expect(result.items[5]?.local).toBe(true);
    expect(await blobBytes(await batch.zip(fresh()))).toEqual(archive);
  });

  it("keeps the queue through live resizing and saves an interrupted run in manifest order without the preference", async () => {
    const stop = new AbortController();
    const batch = createDownloadBatch(mods);
    const streams = new Map<string, ReadableStreamDefaultController<Uint8Array>>();
    get.mockImplementation(async address => reply(address, new ReadableStream({
      start(controller) { streams.set(address, controller); },
    })));
    const pending = batch.run(stop.signal, undefined, options);
    try {
      expect(calls()).toEqual([6, 5].map(url));
      expect(batch.setConnections(4)).toBe(true);
      expect(calls()).toEqual([6, 5, 2, 3].map(url));
      expect(batch.setConnections(1)).toBe(true);
      streams.get(url(6))!.enqueue(body(6).subarray(0, 55));
      for (const n of [5, 2, 3]) {
        streams.get(url(n))!.enqueue(body(n));
        streams.get(url(n))!.close();
      }
      await vi.waitFor(() => expect(batch.snapshot()).toMatchObject({ verified: 3, receivedBytes: 156 }));
      expect(get).toHaveBeenCalledTimes(4);
      expect(batch.setConnections(2)).toBe(true);
      expect(calls()).toEqual([6, 5, 2, 3, 4].map(url));
    } finally {
      stop.abort();
      await expect(pending).rejects.toMatchObject({ name: "AbortError" });
    }
    const versionId = "a".repeat(64);
    const saved = await writeCheckpoint(versionId, [mods], 0, await batch.savePieces(fresh()), fresh());
    const restored = await readCheckpoint(new File([saved], "order.biresume"),
      { versionId, dependencies: { minecraft: "1.21.4" }, mods }, fresh());
    expect(restored.pieces.map(p => p.project)).toEqual([2, 3, 5, 6].map(n => mod(n).project));
    const next = createDownloadBatch(restored.groups[0]!);
    await next.restore(restored.pieces, fresh());
    get.mockClear().mockImplementation(serve);
    expect(await next.run(fresh())).toMatchObject({ verified: 6, transferredBytes: 32 });
    expect(calls()).toEqual([1, 4, 6].map(url));
    expect(await blobBytes(await next.zip(fresh()))).toEqual(archive);
  });

  it("admits a due automatic Range before queued files and cancels all lanes without extra GETs", async () => {
    vi.useFakeTimers();
    const batch = createDownloadBatch(mods);
    const stop = new AbortController();
    get.mockResolvedValueOnce(reply(url(6), interrupted(body(6).subarray(0, 59))))
      .mockImplementation(() => new Promise(() => {}));
    const pending = batch.run(stop.signal, undefined, { ...options, retryInterrupted: true });
    try {
      await vi.advanceTimersByTimeAsync(2000);
      expect(calls()).toEqual([6, 5, 2].map(url));
      expect(batch.setConnections(4)).toBe(true);
      expect(calls()).toEqual([6, 5, 2, 6, 3].map(url));
      expect(get.mock.calls[3]![1].headers).toEqual({ Range: "bytes=59-" });
    } finally {
      stop.abort();
      await expect(pending).rejects.toMatchObject({ name: "AbortError" });
    }
    expect(vi.getTimerCount()).toBe(0);
    expect(get).toHaveBeenCalledTimes(5);
  });

  it.each([429, 503])("stops admission on %i and uses the next explicit run's original defaults", async status => {
    const batch = createDownloadBatch(mods);
    get.mockResolvedValueOnce(reply(url(6), null, { status, headers: { "Retry-After": "10" } })).mockImplementation(serve);
    const result = await batch.run(fresh(), undefined, { ...options, retryInterrupted: true });
    expect(result).toMatchObject({ sourceBusy: status, retryAtMs: expect.any(Number), verified: 1, failed: 1 });
    expect(calls()).toEqual([6, 5].map(url));
    expect(batch.setConnections(4)).toBe(false);
    expect(result.items.slice(0, 4).every(item => item.status === "queued")).toBe(true);
    get.mockClear();
    expect((await batch.run(fresh())).verified).toBe(6);
    expect(calls()).toEqual([1, 2, 3, 4, 6].map(url));
  });
});

describe("batch connection settings and opt-in body recovery", () => {
  const auto: DownloadOptions = { connections: 2, retryInterrupted: true };
  const tag = { etag: '"private-SECRET"' };
  const cut = (i: number) => reply(url(i), interrupted(jar(i).subarray(0, 3)), { headers: tag });
  const range = (start: number) => ({ ...tag, "content-range": "bytes " + start + "-8/9", "content-length": String(9 - start) });
  const tail = (i: number, start: number) =>
    reply(url(i), jar(i).subarray(start), { status: 206, headers: range(start) });

  it.each([1, 2, 4] as const)("never exceeds %i live file bodies, including the final wave", async connections => {
    const pending = new Map<string, ReadableStreamDefaultController<Uint8Array>>();
    let peak = 0;
    get.mockImplementation(async address => reply(address, new ReadableStream({
      start(controller) {
        pending.set(address, controller);
        peak = Math.max(peak, pending.size);
      },
    })));
    const ids = [1, 2, 3, 4, 5, 6, 7];
    const batch = createDownloadBatch(ids.map(mod), { connections, retryInterrupted: true });
    const run = batch.run(fresh());
    expect(get.mock.calls.map(([address]) => address)).toEqual(ids.slice(0, connections).map(url));
    for (const i of ids) {
      await vi.waitFor(() => expect(pending.has(url(i))).toBe(true), { interval: 5 });
      const stream = pending.get(url(i))!;
      pending.delete(url(i));
      stream.enqueue(jar(i));
      stream.close();
    }
    expect((await run).verified).toBe(ids.length);
    expect(peak).toBe(connections);
    expect(await blobBytes(await batch.zip(fresh()))).toEqual(expected(...ids));
  });

  it("invalid or incomplete settings opt in to neither more lanes nor extra GETs", async () => {
    get.mockImplementation(async address => reply(address, interrupted(jar(1).subarray(0, 3))));
    for (const invalid of [undefined, null, {}, { connections: 4 }, { retryInterrupted: true },
      { connections: 0, retryInterrupted: true }, { connections: 8, retryInterrupted: true },
      { connections: "4", retryInterrupted: true }, { connections: 4, retryInterrupted: 1 }]) {
      get.mockClear();
      const batch = createDownloadBatch([mod(1), mod(2), mod(3)], invalid as DownloadOptions);
      const run = batch.run(fresh());
      expect(get).toHaveBeenCalledTimes(2);
      expect((await run).failed).toBe(3);
      expect(get).toHaveBeenCalledTimes(3);
    }
  });

  it("snapshots a one-run override on restored pieces, then uses the original defaults again", async () => {
    vi.useFakeTimers();
    const defaults: DownloadOptions = { connections: 1, retryInterrupted: false };
    const batch = createDownloadBatch([1, 2, 3, 4, 5].map(mod), defaults);
    Object.assign(defaults, auto);
    await batch.restore([
      { project: mod(1).project, bytes: Uint8Array.from(jar(1).subarray(0, 2)), tagHash: hash(Buffer.from(tag.etag), "sha256") },
      { project: mod(5).project, bytes: Uint8Array.from(jar(5)), tagHash: null },
    ], fresh());
    get.mockResolvedValueOnce(reply(url(1), interrupted(jar(1).subarray(2, 4)), { status: 206, headers: range(2) }))
      .mockImplementation(async address => address === url(1) ? tail(1, 4)
        : reply(address, interrupted(jar(2).subarray(0, 3)), { headers: { etag: 'W/"unsafe"' } }));
    const options: DownloadOptions = { connections: 4, retryInterrupted: true };
    let waitForPrefix!: () => void;
    const waiting = new Promise<void>(resolve => { waitForPrefix = resolve; });
    const run = batch.run(fresh(), p => { if (p.items[0]?.autoRetry === "waiting") waitForPrefix(); }, options);
    options.retryInterrupted = false;
    expect(get).toHaveBeenCalledTimes(4);
    await waiting;
    expect(batch.snapshot().items[0]).toMatchObject({ status: "queued", bytes: 4, resumedBytes: 2, autoRetry: "waiting" });
    await vi.advanceTimersByTimeAsync(2000);
    const result = await run;
    expect(result.items[0]).toEqual({ mod: mod(1), status: "verified", bytes: 9, resumedBytes: 4, autoRetry: "attempted" });
    expect(result).toMatchObject({ receivedBytes: 18, transferredBytes: 16, verified: 2, failed: 3 });
    expect(get.mock.calls.filter(([address]) => address === url(1)).map(([, init]) => init.headers))
      .toEqual([{ Range: "bytes=2-" }, { Range: "bytes=4-" }]);
    get.mockClear().mockImplementation(async address => reply(address, interrupted(jar(2).subarray(0, 2))));
    const again = batch.run(fresh());
    expect(get).toHaveBeenCalledTimes(1);
    expect((await again).items.every(row => !row.autoRetry)).toBe(true);
    expect(get.mock.calls.map(([address]) => address)).toEqual([url(2), url(3), url(4)]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("releases the lane while waiting, admits four retries per run and never retries the same file twice", async () => {
    vi.useFakeTimers();
    const ids = [1, 2, 3, 4, 5, 6, 7];
    get.mockImplementation(async (address, init) => {
      const i = ids.find(n => address === url(n))!;
      return init.headers ? reply(address, interrupted(jar(i).subarray(3, 6)), { status: 206, headers: range(3) }) : cut(i);
    });
    const batch = createDownloadBatch(ids.map(mod), { ...auto, connections: 1 });
    const history: DownloadProgress[] = [];
    const run = batch.run(fresh(), p => history.push(p));
    await vi.advanceTimersByTimeAsync(1999);
    expect(get.mock.calls.map(([address]) => address)).toEqual(ids.map(url));
    const parked = batch.snapshot();
    expect(parked).toMatchObject({ receivedBytes: 21, transferredBytes: 21, verified: 0, failed: 3 });
    expect(parked.items.slice(0, 4).every(item => item.status === "queued" && item.autoRetry === "waiting")).toBe(true);
    expect(parked.items.slice(4).every(item => item.status === "failed" && !item.autoRetry)).toBe(true);
    await vi.advanceTimersByTimeAsync(1);
    const result = await run;
    expect(result).toMatchObject({ receivedBytes: 33, transferredBytes: 33, verified: 0, failed: 7 });
    expect(result.items.slice(0, 4).every(item => item.autoRetry === "attempted" && item.resumedBytes === 3)).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
    expect(get).toHaveBeenCalledTimes(11);
    expect(JSON.stringify(history)).not.toMatch(/private|SECRET|https:|etag/);
    expect(history.every((p, i) => p.transferredBytes >= (history[i - 1]?.transferredBytes ?? 0))).toBe(true);
    await expect(batch.zip(fresh())).rejects.toThrow(DownloadError);
    get.mockImplementation(async address => {
      const i = ids.find(n => address === url(n))!;
      return tail(i, i <= 4 ? 6 : 3);
    });
    expect(await batch.run(fresh())).toMatchObject({ transferredBytes: 63, verified: 7 });
    expect(get.mock.calls.slice(11).map(([, init]) => init.headers))
      .toEqual(ids.map(i => ({ Range: i <= 4 ? "bytes=6-" : "bytes=3-" })));
    expect(batch.snapshot().items.every(item => !item.autoRetry)).toBe(true);
    vi.useRealTimers();
    expect(await blobBytes(await batch.zip(fresh()))).toEqual(expected(...ids));
  });

  it.each([429, 503])("a trusted HTTP %i withdraws pending retries and bars later ones in this run", async status => {
    vi.useFakeTimers();
    let refuse!: () => void, interrupt!: () => void;
    get.mockResolvedValueOnce(cut(1)).mockImplementationOnce(async address => new Promise(resolve => {
      refuse = () => resolve(reply(address, "private SECRET", { status }));
    })).mockImplementationOnce(async address => reply(address, new ReadableStream({
      start(c) {
        c.enqueue(jar(3).subarray(0, 2));
        interrupt = () => c.error(new TypeError("SECRET"));
      },
    }), { headers: tag }));
    const batch = createDownloadBatch([mod(1), mod(2), mod(3)], auto);
    const run = batch.run(fresh());
    await vi.advanceTimersByTimeAsync(500);
    expect(batch.snapshot().items[0]?.autoRetry).toBe("waiting");
    expect(batch.snapshot().items[2]?.bytes).toBe(2);
    refuse();
    await vi.advanceTimersByTimeAsync(1);
    expect(batch.snapshot().items[0]).toMatchObject({ status: "failed", bytes: 3, error: expect.stringContaining("繁忙") });
    interrupt();
    const result = await run;
    expect(result.failed).toBe(3);
    expect(result.items.every(item => !item.autoRetry)).toBe(true);
    expect(JSON.stringify(result)).not.toContain("SECRET");
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(5000);
    expect(get).toHaveBeenCalledTimes(3);
    // A new manual run can opt in again. It must still resume at the
    // prefix kept through the refusal and skip files verified in this run.
    get.mockResolvedValueOnce(reply(url(1), interrupted(jar(1).subarray(3, 5)), { status: 206, headers: range(3) }))
      .mockResolvedValueOnce(reply(url(2), jar(2))).mockResolvedValueOnce(tail(3, 2)).mockResolvedValueOnce(tail(1, 5));
    const next = batch.run(fresh());
    await vi.advanceTimersByTimeAsync(2000);
    expect(await next).toMatchObject({ verified: 3, receivedBytes: 27, transferredBytes: 27 });
    expect(get.mock.calls.slice(3).map(([, init]) => init.headers))
      .toEqual([{ Range: "bytes=3-" }, undefined, { Range: "bytes=2-" }, { Range: "bytes=5-" }]);
  });

  it("never opens an extra lane for a due retry and cancels both waiting and in-flight work", async () => {
    vi.useFakeTimers();
    const streams = new Map<string, ReadableStreamDefaultController<Uint8Array>>();
    get.mockResolvedValueOnce(cut(1)).mockResolvedValueOnce(cut(2))
      .mockImplementation(async address => reply(address, new ReadableStream({
        start(c) {
          streams.set(address, c);
          if (address === url(1)) c.enqueue(jar(1).subarray(3, 5));
        },
      }), address === url(1) ? { status: 206, headers: range(3) } : {}));
    const batch = createDownloadBatch([1, 2, 3, 4].map(mod), auto);
    const controller = new AbortController();
    const run = batch.run(controller.signal);
    await vi.advanceTimersByTimeAsync(3000);
    expect(get).toHaveBeenCalledTimes(4);
    expect(batch.snapshot().items.map(item => item.autoRetry)).toEqual(["waiting", "waiting", undefined, undefined]);
    streams.get(url(3))!.error(new TypeError());
    await vi.advanceTimersByTimeAsync(0);
    expect(get).toHaveBeenCalledTimes(5);
    expect(batch.snapshot().items[0]).toMatchObject({ status: "downloading", autoRetry: "attempted", bytes: 5 });
    controller.abort();
    await expect(run).rejects.toMatchObject({ name: "AbortError" });
    expect(batch.snapshot().items[1]).toEqual({ mod: mod(2), bytes: 3, status: "queued" });
    expect(batch.snapshot()).toMatchObject({ receivedBytes: 8, transferredBytes: 8, verified: 0 });
    expect(get.mock.calls.slice(-2).every(([, init]) => init.signal?.aborted)).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
    await expect(batch.zip(fresh())).rejects.toThrow(DownloadError);
    const saved = await batch.savePieces(fresh());
    expect(saved.map(piece => piece.blob.size)).toEqual([5, 3]);
    get.mockResolvedValueOnce(tail(1, 5)).mockResolvedValueOnce(tail(2, 3))
      .mockResolvedValueOnce(reply(url(3), jar(3))).mockResolvedValueOnce(reply(url(4), jar(4)));
    const done = await batch.run(fresh(), undefined, { connections: 1, retryInterrupted: false });
    expect(done).toMatchObject({ verified: 4, receivedBytes: 36, transferredBytes: 36 });
    expect(done.items.every(item => !item.autoRetry)).toBe(true);
    expect(get.mock.calls.slice(5).map(([, init]) => init.headers))
      .toEqual([{ Range: "bytes=5-" }, { Range: "bytes=3-" }, undefined, undefined]);
  });

  it.each(["abort", "dispose", "callback"])("clears the delay immediately on %s, with no late request", async mode => {
    vi.useFakeTimers();
    get.mockResolvedValueOnce(cut(1));
    const batch = createDownloadBatch([mod(1)], auto);
    const controller = new AbortController();
    const stopped = expect(batch.run(controller.signal, progress => {
      if (progress.items[0]?.autoRetry !== "waiting") return;
      if (mode === "abort") controller.abort();
      else if (mode === "dispose") batch.dispose();
      else throw new Error("private");
    })).rejects.toThrow(mode === "callback" ? /进度/ : /取消/);
    await stopped;
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(3000);
    expect(get).toHaveBeenCalledTimes(1);
    expect(batch.snapshot().items).toEqual(mode === "dispose" ? [] : [{ mod: mod(1), bytes: 3, status: "queued" }]);
  });

  it("retries a body idle timeout after two seconds, using only the fixed URL and Range", async () => {
    vi.useFakeTimers();
    get.mockResolvedValueOnce(reply(url(1), new ReadableStream({
      start(controller) { controller.enqueue(jar(1).subarray(0, 3)); },
    }), { headers: tag })).mockResolvedValueOnce(tail(1, 3));
    const batch = createDownloadBatch([mod(1)], auto);
    const history: DownloadProgress[] = [];
    const run = batch.run(fresh(), p => history.push(p));
    await vi.advanceTimersByTimeAsync(61_999);
    expect(get).toHaveBeenCalledTimes(1);
    expect(batch.snapshot().items[0]).toMatchObject({ status: "queued", bytes: 3, autoRetry: "waiting" });
    await vi.advanceTimersByTimeAsync(1);
    const result = await run;
    expect(result).toMatchObject({ transferredBytes: 9, receivedBytes: 9, verified: 1, failed: 0 });
    expect(result.items[0]).toEqual({ mod: mod(1), bytes: 9, status: "verified", resumedBytes: 3, autoRetry: "attempted" });
    expect(history.some(p => p.items[0]?.status === "verifying" && p.items[0]?.autoRetry === "attempted")).toBe(true);
    expect(JSON.stringify(history)).not.toMatch(/SECRET|private|https:|etag/);
    expect(get.mock.calls[1]).toEqual([url(1), { method: "GET", mode: "cors", credentials: "omit",
      referrer: "", referrerPolicy: "no-referrer", redirect: "error", cache: "no-store",
      signal: expect.any(AbortSignal), headers: { Range: "bytes=3-" } }]);
    expect(vi.getTimerCount()).toBe(0);
    vi.useRealTimers();
    expect(await blobBytes(await batch.zip(fresh()))).toEqual(expected(1));
  });

  it("an automatic Range still requires the validator, exact offsets and final digest, or a clean full 200", async () => {
    vi.useFakeTimers();
    const suffix = jar(1).subarray(3);
    for (const response of [
      reply(url(1), suffix, { status: 206, headers: { ...range(3), etag: '"changed"' } }),
      reply(url(1), suffix, { status: 206, headers: range(4) }),
      reply(url(1), jar(2).subarray(3), { status: 206, headers: range(3) }),
      reply(url(1), jar(1), { headers: { etag: '"new"' } }),
    ]) {
      get.mockClear().mockResolvedValueOnce(cut(1)).mockResolvedValueOnce(response);
      const batch = createDownloadBatch([mod(1)], auto);
      const run = batch.run(fresh());
      await vi.advanceTimersByTimeAsync(2000);
      const result = await run;
      expect(get).toHaveBeenCalledTimes(2);
      expect(result.items[0]?.autoRetry).toBe("attempted");
      if (response.status === 200) {
        expect(result).toMatchObject({ transferredBytes: 12, receivedBytes: 9, verified: 1 });
        expect(result.items[0]?.restarted).toBe(true);
        vi.useRealTimers();
        expect(await blobBytes(await batch.zip(fresh()))).toEqual(expected(1));
      } else {
        expect(result).toMatchObject({ receivedBytes: 0, failed: 1 });
        await expect(batch.zip(fresh())).rejects.toThrow(DownloadError);
      }
    }
  });

  it("never retries headers, CORS, refusals or invalid/empty bodies, even with a restored prefix", async () => {
    vi.useFakeTimers();
    const empty = new ReadableStream<Uint8Array>({ start(c) { c.error(new TypeError("SECRET")); } });
    const suffix = jar(1).subarray(3);
    const headerTimeout = () => new Promise<Response>(() => {});
    const attempts: (() => Promise<Response>)[] = [
      async () => { throw new TypeError("CORS SECRET"); },
      headerTimeout,
      async () => Object.defineProperty(tail(1, 3), "type", { value: "opaque" }),
      ...[408, 416, 429, 500, 502, 503].map(status => async () => reply(url(1), "SECRET", { status })),
      async () => reply(url(1), empty, { status: 206, headers: range(3) }),
      async () => reply(url(1), interrupted(suffix), { status: 206, headers: range(2) }),
      async () => reply(url(1), interrupted(suffix), { status: 206, headers: { ...range(3), etag: '"changed"' } }),
      async () => reply(url(1), interrupted(suffix), { headers: { etag: 'W/"weak"' } }),
      async () => reply(url(1), suffix.subarray(1), { status: 206, headers: range(3) }),
      async () => reply(url(1), jar(2), { headers: tag }),
    ];
    for (const respond of attempts) {
      const batch = createDownloadBatch([mod(1)], auto);
      await batch.restore([{ project: mod(1).project, bytes: Uint8Array.from(jar(1).subarray(0, 3)),
        tagHash: hash(Buffer.from(tag.etag), "sha256") }], fresh());
      get.mockClear().mockImplementationOnce(respond);
      const run = batch.run(fresh());
      await vi.advanceTimersByTimeAsync(respond === headerTimeout ? 32_001 : 2001);
      const result = await run;
      expect(result.failed).toBe(1);
      expect(result.items[0]).not.toHaveProperty("autoRetry");
      expect(JSON.stringify(result)).not.toMatch(/SECRET|https:|etag/);
      expect(get).toHaveBeenCalledTimes(1);
      expect(vi.getTimerCount()).toBe(0);
    }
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
    expect(history[0]?.items[0]).toEqual({ mod: mod(1), status: "downloading", bytes: 3 });
    expect(history.every(p => p.receivedBytes > 0 && !p.items[0]?.fullRestarted)).toBe(true);
    expect(history.some(p => p.items[0]?.restarted && p.receivedBytes === 9 && p.transferredBytes === 12)).toBe(true);
    expect(result).toMatchObject({ receivedBytes: 9, transferredBytes: 12, verified: 1 });
    expect(result.items[0]).toEqual({ mod: mod(1), bytes: 9, status: "verified", restarted: true });
    expect(await blobBytes(await batch.zip(fresh()))).toEqual(expected(1));
  });

  it.each(["pause", "timeout", "disconnect"])("keeps the original tag, bytes and CRC on %s before an ignored Range's first byte", async stage => {
    const batch = createDownloadBatch([mod(1)]);
    let stream!: ReadableStreamDefaultController<Uint8Array>;
    get.mockResolvedValueOnce(first()).mockResolvedValueOnce(reply(url(1), new ReadableStream({
      start(c) { stream = c; },
    }), { headers: { etag: '"different"', "content-length": "9" } })).mockResolvedValueOnce(tail());
    await batch.run(fresh());
    vi.useFakeTimers();
    const stop = new AbortController();
    const run = batch.run(stop.signal, undefined, { connections: 1, retryInterrupted: true, extendedWait: true });
    await vi.advanceTimersByTimeAsync(119_999);
    expect(batch.snapshot().items[0]).toEqual({ mod: mod(1), status: "downloading", bytes: 3 });
    if (stage === "pause") {
      stop.abort();
      await expect(run).rejects.toMatchObject({ name: "AbortError" });
    } else {
      if (stage === "disconnect") stream.error(new TypeError("SECRET"));
      else await vi.advanceTimersByTimeAsync(1);
      expect((await run).failed).toBe(1);
    }
    const item = batch.snapshot().items[0]!;
    expect(item.timeout).toBe(stage === "timeout" ? "body" : undefined);
    expect(item.bytes).toBe(3);
    expect(item).not.toHaveProperty("restarted");
    expect(item).not.toHaveProperty("fullRestarted");
    expect(get).toHaveBeenCalledTimes(2);
    expect(vi.getTimerCount()).toBe(0);
    vi.useRealTimers();
    const [saved] = await batch.savePieces(fresh());
    expect(saved?.tagHash).toBe(hash(Buffer.from(tag.etag), "sha256"));
    expect(await blobBytes(saved!.blob)).toEqual(jar(1).subarray(0, 3));
    const done = await batch.run(fresh());
    expect(done.items[0]).toEqual({ mod: mod(1), status: "verified", bytes: 9, resumedBytes: 3 });
    expect(done.transferredBytes).toBe(9);
    expect(get.mock.calls.slice(1).map(([, init]) => init.headers)).toEqual([{ Range: "bytes=3-" }, { Range: "bytes=3-" }]);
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

describe("explicit one-run full GET", () => {
  const options = { connections: 1, retryInterrupted: true } as const;
  const oldTag = '"old-SECRET"';
  const oldPrefix = {
    project: mod(1).project, bytes: Uint8Array.from(jar(1).subarray(0, 4)),
    tagHash: hash(Buffer.from(oldTag), "sha256"),
  };
  const headers = { "content-length": "9", etag: '"new"' };
  const suffix = (start: number, etag: string) => reply(url(1), jar(1).subarray(start), {
    status: 206, headers: { etag, "content-range": "bytes " + start + "-8/9", "content-length": String(9 - start) },
  });

  it("overwrites a bad prefix with one private GET, counts actual traffic and skips verified and local files", async () => {
    const batch = createDownloadBatch([1, 2, 3].map(mod));
    await batch.addLocal([new File([Uint8Array.from(jar(2))], "renamed.jar")], fresh());
    const replacement = new ReadableStream<Uint8Array>({
      start(c) {
        c.enqueue(jar(1).subarray(0, 6)); // Longer than the original missing suffix.
        c.enqueue(jar(1).subarray(6));
        c.close();
      },
    });
    get.mockResolvedValueOnce(reply(url(1), interrupted(Uint8Array.of(1, 2, 3, 4)), { headers: { etag: oldTag } }))
      .mockResolvedValueOnce(reply(url(3), jar(3)))
      .mockResolvedValueOnce(reply(url(1), replacement, { headers }));
    expect(await batch.run(fresh())).toMatchObject({ transferredBytes: 13, receivedBytes: 22, verified: 2 });
    const history: DownloadProgress[] = [];
    const done = await batch.run(fresh(), p => history.push(p), options, "full");
    expect(done).toMatchObject({ verified: 3, receivedBytes: 27, transferredBytes: 22 });
    expect(done.items[0]).toEqual({ mod: mod(1), status: "verified", bytes: 9, fullRestarted: true });
    expect(done.items[1]?.local).toBe(true);
    expect(history[0]?.items[0]).toEqual({ mod: mod(1), status: "downloading", bytes: 4 });
    expect(history.some(p => p.items[0]?.fullRestarted && p.receivedBytes === 24 && p.transferredBytes === 19)).toBe(true);
    expect(history.every(p => p.receivedBytes >= 22 && !p.items[0]?.restarted)).toBe(true);
    expect(JSON.stringify(history)).not.toMatch(/SECRET|cdn\.modrinth|renamed/);
    expect(await batch.run(fresh(), undefined, undefined, "full")).toEqual(done);
    expect(get).toHaveBeenCalledTimes(3);
    expect(get.mock.calls[2]).toEqual([url(1), {
      method: "GET", mode: "cors", credentials: "omit", referrer: "", referrerPolicy: "no-referrer",
      redirect: "error", cache: "no-store", signal: expect.any(AbortSignal),
    }]);
    expect(await blobBytes(await batch.zip(fresh()))).toEqual(expected(1, 2, 3));
  });

  it("retains the old bytes, tag and CRC until a valid first write even on a plausible 206 or an invalid 200", async () => {
    const batch = createDownloadBatch([mod(1)], options);
    await batch.restore([oldPrefix], fresh());
    const redirected = reply(url(1), jar(1));
    Object.defineProperty(redirected, "redirected", { value: true });
    const refused = [
      suffix(4, oldTag), redirected, reply(url(2), jar(1)), reply(url(1), null, { status: 403 }),
      reply(url(1), jar(1), { headers: { "content-length": "8" } }),
      reply(url(1), jar(1), { headers: { "content-range": "bytes 0-8/9" } }),
      reply(url(1), jar(1), { headers: { "content-encoding": "gzip" } }),
      reply(url(1), jar(1), { headers: { "content-type": "multipart/byteranges" } }),
      reply(url(1), new ReadableStream({ start(c) { c.close(); } }), { headers }),
      reply(url(1), new Uint8Array(10), { headers }),
    ];
    for (const response of refused) {
      get.mockResolvedValueOnce(response);
      const result = await batch.run(fresh(), undefined, undefined, "full");
      expect(result.items[0]).toEqual({ mod: mod(1), bytes: 4, status: "failed", error: expect.any(String) });
      expect(result.items[0]?.error).not.toMatch(/丢弃|SECRET/);
    }
    expect(get).toHaveBeenCalledTimes(refused.length);
    expect(get.mock.calls.every(([, init]) => !init.headers)).toBe(true);
    expect(batch.snapshot().transferredBytes).toBe(10);
    const [saved] = await batch.savePieces(fresh());
    expect(saved?.tagHash).toBe(oldPrefix.tagHash);
    expect(await blobBytes(saved!.blob)).toEqual(Buffer.from(oldPrefix.bytes));
    get.mockResolvedValueOnce(suffix(4, oldTag));
    expect(await batch.run(fresh(), undefined, undefined, "resume")).toMatchObject({ verified: 1, transferredBytes: 15 });
    expect(get.mock.calls.at(-1)?.[1].headers).toEqual({ Range: "bytes=4-" });
    expect(await blobBytes(await batch.zip(fresh()))).toEqual(expected(1));
  });

  it.each(["headers", "body", "pause"])("keeps progress when %s interrupts before the first replacement byte", async stage => {
    vi.useFakeTimers();
    const batch = createDownloadBatch([mod(1)], options);
    await batch.restore([oldPrefix], fresh());
    const controller = new AbortController();
    if (stage === "headers") get.mockImplementationOnce(() => new Promise(() => {}));
    else get.mockResolvedValueOnce(reply(url(1), new ReadableStream(), { headers }));
    const run = batch.run(controller.signal, undefined, undefined, "full");
    if (stage === "pause") {
      await vi.advanceTimersByTimeAsync(10);
      controller.abort();
      await expect(run).rejects.toMatchObject({ name: "AbortError" });
    } else {
      await vi.advanceTimersByTimeAsync(65_000);
      expect((await run).items[0]?.error).toMatch(stage === "headers" ? /等待下载源响应超时/ : /接收文件超时/);
    }
    expect(get).toHaveBeenCalledOnce();
    expect(get.mock.calls[0]?.[1].signal?.aborted).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
    expect(batch.snapshot()).toMatchObject({ receivedBytes: 4, transferredBytes: 0 });
    expect(batch.snapshot().items[0]?.timeout).toBe(stage === "pause" ? undefined : stage === "headers" ? "response" : "body");
    expect(batch.snapshot().items[0]).not.toHaveProperty("fullRestarted");
    expect((await batch.savePieces(fresh()))[0]?.tagHash).toBe(oldPrefix.tagHash);
  });

  it.each(["pause", "disconnect"])("commits only the new prefix on %s and returns to Range on the next manual run", async stage => {
    const batch = createDownloadBatch([mod(1)], options);
    await batch.restore([oldPrefix], fresh());
    get.mockResolvedValueOnce(reply(url(1), interrupted(jar(1).subarray(0, 2)), { headers }));
    const controller = new AbortController();
    const run = batch.run(controller.signal, p => {
      if (stage === "pause" && p.items[0]?.fullRestarted) controller.abort();
    }, undefined, "full");
    if (stage === "pause") await expect(run).rejects.toMatchObject({ name: "AbortError" });
    else await run;
    expect(batch.snapshot().items[0]).toEqual({
      mod: mod(1), bytes: 2, fullRestarted: true,
      ...(stage === "pause" ? { status: "queued" } : { status: "failed", error: expect.any(String) }),
    });
    expect(get).toHaveBeenCalledOnce();
    expect(get.mock.calls[0]?.[1].headers).toBeUndefined();
    const [saved] = await batch.savePieces(fresh());
    expect(saved?.tagHash).toBe(hash(Buffer.from(headers.etag), "sha256"));
    expect(await blobBytes(saved!.blob)).toEqual(jar(1).subarray(0, 2));
    await expect(batch.zip(fresh())).rejects.toThrow(DownloadError);
    get.mockResolvedValueOnce(suffix(2, headers.etag));
    const done = await batch.run(fresh());
    expect(get.mock.calls[1]?.[1].headers).toEqual({ Range: "bytes=2-" });
    expect(done.items[0]).toEqual({ mod: mod(1), status: "verified", bytes: 9, resumedBytes: 2 });
    expect(done.transferredBytes).toBe(9);
    expect(await blobBytes(await batch.zip(fresh()))).toEqual(expected(1));
  });

  it.each([429, 503])("honors HTTP %i without opening another request or losing a checkpoint", async status => {
    vi.useFakeTimers();
    const batch = createDownloadBatch([mod(1), mod(2)], options);
    await batch.restore([oldPrefix], fresh());
    get.mockResolvedValueOnce(reply(url(1), null, { status, headers: { "retry-after": "20" } }));
    const result = await batch.run(fresh(), undefined, undefined, "full");
    expect(result).toMatchObject({ sourceBusy: status, retryAtMs: Date.now() + 20_000, transferredBytes: 0 });
    expect(result.items.map(item => [item.status, item.bytes])).toEqual([["failed", 4], ["queued", 0]]);
    expect((await batch.savePieces(fresh()))[0]?.tagHash).toBe(oldPrefix.tagHash);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(get).toHaveBeenCalledOnce();
  });

  it("discards a complete wrong digest and never retries even a fresh interrupted file in full mode", async () => {
    const batch = createDownloadBatch([mod(1), mod(2)], options);
    await batch.restore([oldPrefix], fresh());
    get.mockResolvedValueOnce(reply(url(1), jar(2), { headers }))
      .mockResolvedValueOnce(reply(url(2), interrupted(jar(2).subarray(0, 1))));
    const result = await batch.run(fresh(), undefined, undefined, "full");
    expect(result).toMatchObject({ failed: 2, verified: 0, transferredBytes: 10, receivedBytes: 1 });
    expect(result.items[0]).toMatchObject({ bytes: 0, error: expect.stringMatching(/SHA-512/) });
    expect(result.items[1]).toEqual({ mod: mod(2), status: "failed", bytes: 1, error: expect.any(String) });
    expect(get.mock.calls.map(([, init]) => init.headers)).toEqual([undefined, undefined]);
    expect((await batch.savePieces(fresh())).map(piece => piece.project)).toEqual([mod(2).project]);
    await expect(batch.zip(fresh())).rejects.toThrow(DownloadError);
  });
});

describe("one-run extended network wait", () => {
  const patient: DownloadOptions = { connections: 1, retryInterrupted: false, extendedWait: true };
  const silence = () => new Promise<Response>(() => {});

  it("continues an 800 KiB prefix after a normal timeout, late 206 headers and a slow body", async () => {
    vi.useFakeTimers();
    const offset = 800 * 1024;
    const content = Buffer.concat([Buffer.alloc(offset, 0x31), jar(1)]);
    const batch = createDownloadBatch([{ ...mod(1), size: content.length, sha512: hash(content) }]);
    const tag = { etag: '"same"' };
    let headers!: (response: Response) => void;
    let body!: ReadableStreamDefaultController<Uint8Array>;
    get.mockResolvedValueOnce(reply(url(1), interrupted(content.subarray(0, offset)), { headers: tag }))
      .mockImplementationOnce(silence)
      .mockImplementationOnce(() => new Promise(resolve => { headers = resolve; }));
    expect((await batch.run(fresh())).receivedBytes).toBe(offset);
    const ordinary = batch.run(fresh());
    await vi.advanceTimersByTimeAsync(30_000);
    expect((await ordinary).items[0]).toMatchObject({ bytes: offset, timeout: "response" });
    const patientRun = batch.run(fresh(), undefined, patient);
    await vi.advanceTimersByTimeAsync(42_000);
    headers(reply(url(1), new ReadableStream({ start(c) { body = c; } }), {
      status: 206, headers: { ...tag, "content-length": "9",
        "content-range": "bytes " + offset + "-" + (content.length - 1) + "/" + content.length },
    }));
    await vi.advanceTimersByTimeAsync(78_000);
    expect(batch.snapshot().items[0]).toMatchObject({ status: "downloading", bytes: offset });
    body.enqueue(content.subarray(offset));
    body.close();
    const done = await patientRun;
    expect(done).toMatchObject({ verified: 1, transferredBytes: content.length, receivedBytes: content.length });
    expect(done.items[0]?.resumedBytes).toBe(offset);
    expect(done.items[0]).not.toHaveProperty("timeout");
    expect(get.mock.calls.map(([, init]) => init.headers)).toEqual([undefined, { Range: "bytes=819200-" }, { Range: "bytes=819200-" }]);
    vi.useRealTimers();
    const archive = storedArchive([["mods/Project1-Version1.jar", content]]);
    expect(hash(await blobBytes(await batch.zip(fresh())))).toBe(hash(archive));
  });

  it.each(["run", "creation"])("snapshots a single 90-second response wait at %s and returns to 30 seconds", async stage => {
    vi.useFakeTimers();
    const options = { ...patient };
    const batch = createDownloadBatch([mod(1)], stage === "creation" ? options : undefined);
    await batch.restore([{ project: mod(1).project, bytes: Uint8Array.from(jar(1).subarray(0, 3)), tagHash: null }], fresh());
    get.mockImplementation(silence);
    const run = batch.run(fresh(), undefined, stage === "run" ? options : undefined);
    options.extendedWait = false;
    await vi.advanceTimersByTimeAsync(89_999);
    expect(batch.snapshot().items[0]).toEqual({ mod: mod(1), status: "downloading", bytes: 3 });
    await vi.advanceTimersByTimeAsync(1);
    expect((await run).items[0]).toMatchObject({ timeout: "response", bytes: 3, error: expect.stringMatching(/续传.*90 秒/) });
    const retry = batch.run(fresh());
    expect(batch.snapshot().items[0]).not.toHaveProperty("timeout");
    await vi.advanceTimersByTimeAsync(29_999);
    expect(batch.snapshot().items[0]?.status).toBe("downloading");
    await vi.advanceTimersByTimeAsync(1);
    expect((await retry).items[0]).toMatchObject({ timeout: "response", bytes: 3, error: expect.stringMatching(/续传.*30 秒/) });
    expect(get.mock.calls.map(([, init]) => init.headers)).toEqual([{ Range: "bytes=3-" }, { Range: "bytes=3-" }]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("renews the 120-second idle deadline on data and labels only the timed-out file", async () => {
    vi.useFakeTimers();
    const batch = createDownloadBatch([1, 2, 3, 4].map(mod));
    let stream!: ReadableStreamDefaultController<Uint8Array>;
    get.mockResolvedValueOnce(reply(url(1), new ReadableStream({ start(c) { stream = c; } })))
      .mockImplementationOnce(silence)
      .mockResolvedValueOnce(reply(url(3), null, { status: 408 }))
      .mockRejectedValueOnce(new DOMException("SECRET", "TimeoutError"));
    const run = batch.run(fresh(), undefined, { ...patient, connections: 4 });
    expect(get).toHaveBeenCalledTimes(4);
    await vi.advanceTimersByTimeAsync(119_999);
    expect(batch.snapshot().items.map(row => row.timeout)).toEqual([undefined, "response", undefined, undefined]);
    stream.enqueue(jar(1).subarray(0, 4));
    await vi.advanceTimersByTimeAsync(119_999);
    expect(batch.snapshot().items[0]).toEqual({ mod: mod(1), status: "downloading", bytes: 4 });
    await vi.advanceTimersByTimeAsync(1);
    const done = await run;
    expect(done.items.map(row => row.timeout)).toEqual(["body", "response", undefined, undefined]);
    expect(done.items[0]?.error).toMatch(/120 秒/);
    expect(done).toMatchObject({ transferredBytes: 4, receivedBytes: 4, failed: 4 });
    expect(JSON.stringify(done)).not.toContain("SECRET");
    expect(vi.getTimerCount()).toBe(0);
    vi.useRealTimers();
    await batch.addLocal([new File([Uint8Array.from(jar(1))], "local.jar")], fresh());
    expect(batch.snapshot().items[0]).toEqual({ mod: mod(1), status: "verified", bytes: 9, local: true });
    expect(batch.snapshot().items[1]?.timeout).toBe("response");
    expect(get).toHaveBeenCalledTimes(4);
  });

  it("does not expose the body timeout while an authorized auto-retry waits or runs", async () => {
    vi.useFakeTimers();
    const batch = createDownloadBatch([mod(1)]);
    get.mockResolvedValueOnce(reply(url(1), new ReadableStream({
      start(c) { c.enqueue(jar(1).subarray(0, 3)); },
    }))).mockImplementationOnce(silence);
    const history: DownloadProgress[] = [];
    const run = batch.run(fresh(), p => history.push(p), { ...patient, retryInterrupted: true });
    await vi.advanceTimersByTimeAsync(121_999);
    expect(batch.snapshot().items[0]).toEqual({ mod: mod(1), status: "queued", bytes: 3, autoRetry: "waiting" });
    expect(get).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(90_000);
    expect(batch.snapshot().items[0]?.status).toBe("downloading");
    expect(history.every(p => !p.items[0]?.timeout)).toBe(true);
    await vi.advanceTimersByTimeAsync(1);
    expect((await run).items[0]).toMatchObject({ status: "failed", bytes: 3, timeout: "response", autoRetry: "attempted" });
    expect(get.mock.calls.map(([, init]) => init.headers)).toEqual([undefined, { Range: "bytes=3-" }]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("keeps both local digest deadlines at 60 seconds without reporting a network timeout", async () => {
    vi.useFakeTimers();
    vi.spyOn(webcrypto.subtle, "digest").mockImplementation(() => new Promise(() => {}));
    const batch = createDownloadBatch([mod(1), mod(2)]);
    await batch.restore([{ project: mod(1).project, bytes: Uint8Array.of(80), tagHash: "0".repeat(64) }], fresh());
    get.mockResolvedValueOnce(reply(url(1), jar(1).subarray(1), {
      status: 206, headers: { "content-range": "bytes 1-8/9", etag: '"tag"' },
    })).mockResolvedValueOnce(reply(url(2), jar(2)));
    const run = batch.run(fresh(), undefined, { ...patient, connections: 2, retryInterrupted: true });
    await vi.advanceTimersByTimeAsync(59_999);
    expect(batch.snapshot().items.map(row => row.status)).toEqual(["downloading", "verifying"]);
    await vi.advanceTimersByTimeAsync(1);
    const done = await run;
    expect(done.failed).toBe(2);
    expect(done.items.every(row => !row.timeout && row.error?.includes("校验超时"))).toBe(true);
    expect(get).toHaveBeenCalledTimes(2);
    await expect(batch.zip(fresh())).rejects.toThrow(DownloadError);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("rejects truthy non-booleans and inherited wait flags", async () => {
    vi.useFakeTimers();
    get.mockImplementation(silence);
    for (const options of [{ ...patient, extendedWait: "true" }, { ...patient, extendedWait: 1 },
      { ...patient, extendedWait: false }, { ...patient, extra: true },
      Object.assign(Object.create({ extendedWait: true }), { connections: 1, retryInterrupted: false })]) {
      const run = createDownloadBatch([mod(1)]).run(fresh(), undefined, options);
      await vi.advanceTimersByTimeAsync(30_000);
      expect((await run).items[0]).toMatchObject({ timeout: "response", error: expect.stringMatching(/30 秒/) });
    }
    expect(get).toHaveBeenCalledTimes(5);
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
    expect((await stalled).items[0]?.error).toMatch(/等待下载源响应超时.*30 秒/);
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
    expect((await retry).items[0]).toMatchObject({
      error: expect.stringMatching(/接收文件超时.*60 秒/), timeout: "body", status: "failed", bytes: 4,
    });
    expect(get).toHaveBeenCalledTimes(2);
    get.mockImplementationOnce(() => new Promise(() => {}));
    const stalledResume = batch.run(fresh());
    await vi.advanceTimersByTimeAsync(30_001);
    expect((await stalledResume).items[0]).toMatchObject({ status: "failed", bytes: 4, error: expect.stringMatching(/等待续传响应超时.*30 秒/) });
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
