import { createHash, webcrypto } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
// @ts-expect-error The production exporter has no TypeScript declarations.
import { storedArchive } from "../../../../backend/runtime/client-pack/archive.js";
import { readLocalFile } from "../client-pack/compare";
import type { ExpectedMod } from "../client-pack/verify";
import { readCheckpoint, writeCheckpoint } from "./checkpoint";
import { MAX_BATCH_BYTES } from "./engine";
import { createSequence, type Sequence } from "./sequence";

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
  vi.stubGlobal("isSecureContext", true);
  vi.stubGlobal("fetch", get);
});
afterEach(() => {
  get.mockReset();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const version = "a".repeat(64);
const defaults = { connections: 1, retryInterrupted: false } as const;
const groups = () => [[mod(1)], [mod(2), mod(3)], [mod(4)]];
const ok = (id: number) => reply(url(id), Uint8Array.from(jar(id)));
function downloads() {
  get.mockImplementation(async address => ok(Number(address.slice(-5, -4))));
}
function picker() {
  const write = vi.fn(async (_: Blob) => {});
  const close = vi.fn(async () => {});
  const abort = vi.fn(async () => {});
  const createWritable = vi.fn(async () => ({ write, close, abort }));
  const getFile = vi.fn(async () => ({ size: 0, lastModified: 7 }));
  const prompt = vi.fn(async () => ({ name: "test.zip", createWritable, getFile }));
  vi.stubGlobal("showSaveFilePicker", prompt);
  return { write, close, abort, createWritable, getFile, prompt,
    result: () => blobBytes(new Blob(write.mock.calls.map(([value]) => value))) };
}
function browser() {
  const save = vi.fn((_blob: Blob) => "blob:output");
  vi.stubGlobal("URL", class extends URL {
    static override createObjectURL(file: Blob) { return save(file); }
    static override revokeObjectURL() {}
  });
  const names: string[] = [];
  vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function (this: HTMLAnchorElement) {
    names.push(this.download);
  });
  return { names, save };
}
const localFile = (i: number) => new File([Uint8Array.from(jar(i))], "local-" + i + ".jar");
const existing = (...ids: number[]) => new Map(ids.map(id => ["Project" + id, localFile(id)]));

describe("continuous assembly with pre-checked local copies", () => {
  it.each(["resume", "keep"] as const)("pauses after writing and honors %s without duplicating the first batch", async action => {
    downloads();
    const file = picker();
    const run = createSequence(groups(), version, "file", defaults);
    const unsubscribe = run.subscribe(() => {
      if (run.snapshot().canPauseWrite) run.pause();
    });
    const pending = run.start();
    await wait(run);
    unsubscribe();
    expect(run.snapshot()).toMatchObject({ index: 0, verified: 1, received: mod(1).size });
    expect(get.mock.calls.map(([link]) => link)).toEqual([url(1)]);
    expect(file.close).not.toHaveBeenCalled();
    expect(run.choose(action)).toBe(true);
    await pending;
    expect(run.snapshot().status).toBe("saved");
    expect(await file.result()).toEqual(action === "keep" ? expected(1) : expected(1, 2, 3, 4));
    expect(file.close).toHaveBeenCalledOnce();
  });

  it("locally verifies mixed groups, including renamed files, and freezes the original network scope", async () => {
    downloads();
    const file = picker();
    const selected = existing(1, 2, 4, 5);
    const run = createSequence(groups(), version, "file", defaults, selected);
    selected.clear();
    selected.set("Project3", localFile(3));
    expect(run.localPlanned).toBe(3);
    expect(run.networkBytes).toBe(mod(3).size);
    await run.start();
    expect(run.snapshot()).toMatchObject({ status: "saved", verified: 4, localCount: 3,
      localBytes: 3 * mod(1).size, transferred: mod(3).size, received: mod(1).size * 4 });
    expect(get.mock.calls.map(([link]) => link)).toEqual([url(3)]);
    expect(await file.result()).toEqual(expected(1, 2, 3, 4));
  });

  it("creates one offline ZIP even when the browser cannot fetch, without persisting local file names", async () => {
    const out = browser();
    const run = createSequence(groups(), version, "browser", defaults, existing(1, 2, 3, 4));
    expect(run.networkBytes).toBe(0);
    await run.start();
    expect(run.snapshot()).toMatchObject({ status: "download", transferred: 0, localCount: 4 });
    expect(out.save).not.toHaveBeenCalled();
    expect(run.download()).toBe(true);
    expect(await blobBytes(out.save.mock.calls[0]![0])).toEqual(expected(1, 2, 3, 4));
    expect(get).not.toHaveBeenCalled();
    expect(JSON.stringify(run.snapshot())).not.toContain("local-");
  });

  it("never substitutes a changed local file or fetches its replacement, even if it matches another project", async () => {
    const file = picker();
    const selected = existing(1, 2, 4);
    selected.set("Project2", localFile(3));
    const run = createSequence(groups(), version, "file", defaults, selected);
    const pending = run.start();
    await wait(run);
    expect(run.snapshot()).toMatchObject({ index: 1, recheck: true, verified: 1, localCount: 1 });
    expect(run.snapshot().current?.items.map(v => v.status)).toEqual(["queued", "queued"]);
    expect(run.choose("keep")).toBe(true);
    await pending;
    expect(get).not.toHaveBeenCalled();
    expect(await file.result()).toEqual(expected(1));
    expect(run.snapshot()).toMatchObject({ status: "saved", verified: 1, count: 4 });
  });

  it("honors a pause during the local read before allowing any missing downloads", async () => {
    downloads();
    const file = picker();
    const run = createSequence(groups(), version, "file", defaults, existing(1, 2));
    const unsubscribe = run.subscribe(() => {
      if (run.snapshot().status === "checking" && run.snapshot().index === 1) run.pause();
    });
    const pending = run.start();
    await wait(run);
    unsubscribe();
    expect(run.snapshot()).toMatchObject({ recheck: true, localCount: 1 });
    expect(get).not.toHaveBeenCalled();
    expect(run.choose("resume")).toBe(true);
    await pending;
    expect(get.mock.calls.map(([link]) => link)).toEqual([url(3), url(4)]);
    expect(await file.result()).toEqual(expected(1, 2, 3, 4));
  });

  it("re-reads only the files that still need checking and never exposes private error details", async () => {
    const file = picker();
    const selected = existing(1, 2, 3, 4);
    const read = vi.fn().mockRejectedValueOnce(new Error("PRIVATE-STORAGE"))
      .mockResolvedValue(Uint8Array.from(jar(3)).buffer);
    Object.defineProperty(selected.get("Project3")!, "arrayBuffer", { value: read });
    const run = createSequence(groups(), version, "file", defaults, selected);
    const pending = run.start();
    await wait(run);
    expect(JSON.stringify(run.snapshot())).not.toContain("PRIVATE");
    expect(run.choose("resume")).toBe(true);
    await pending;
    expect(read).toHaveBeenCalledTimes(2);
    expect(run.snapshot()).toMatchObject({ status: "saved", localCount: 4 });
    expect(get).not.toHaveBeenCalled();
    expect(await file.result()).toEqual(expected(1, 2, 3, 4));
  });

  it("rejects stale sizes and non-JAR matches before prompting or contacting a CDN", () => {
    const file = picker();
    for (const invalid of [new File(["x"], "one.jar"), new File([Uint8Array.from(jar(1))], "one.zip")]) {
      expect(() => createSequence(groups(), version, "file", defaults, new Map([["Project1", invalid]])))
        .toThrow(/重新核对/);
    }
    expect(get).not.toHaveBeenCalled();
    expect(file.prompt).not.toHaveBeenCalled();
  });
});

describe("saving current progress without committing an open ZIP", () => {
  const split = () => [[mod(1)], [{ ...mod(2), size: 8 * 1024 ** 2 }], [mod(3)]];
  const interrupt = () => get.mockResolvedValueOnce(ok(1))
    .mockResolvedValueOnce(reply(url(2), interrupted(jar(2).subarray(0, 3)), { headers: { ETag: '"private-entity"' } }));

  it("reopens exactly the current sparse plan, locks competing choices and never auto-starts a request", async () => {
    const out = picker(), items = split();
    interrupt();
    const run = createSequence(items, version, "file", defaults);
    expect(await run.checkpoint()).toBeUndefined();
    const pending = run.start();
    await wait(run);
    const save = run.checkpoint();
    expect(run.choose("keep")).toBe(false);
    expect(run.choose("resume")).toBe(false);
    expect(await run.checkpoint()).toBeUndefined();
    const progress = (await save)!;
    expect(progress.name).toMatch(/-batch-2\.biresume$/);
    const bytes = await blobBytes(progress.blob);
    expect(bytes.includes(Buffer.from("private-entity"))).toBe(false);
    expect(bytes.readUInt16LE(8)).toBe(3);
    const opened = await readCheckpoint(new File([progress.blob], progress.name), {
      versionId: version, mods: items.flat(), dependencies: {},
    }, fresh());
    expect(opened.groups).toEqual(items);
    expect(opened.index).toBe(1);
    expect(opened.pieces).toEqual([{ project: "Project2", bytes: Uint8Array.from(jar(2).subarray(0, 3)),
      tagHash: hash(Buffer.from('"private-entity"'), "sha256") }]);
    expect(out.close).not.toHaveBeenCalled();
    expect(run.choose("keep")).toBe(true);
    await pending;
    expect(await run.checkpoint()).toBeUndefined();
    expect(await out.result()).toEqual(expected(1));
    expect(get).toHaveBeenCalledTimes(2);
  });

  it("leaves the staged archive available if this grouping cannot be encoded", async () => {
    const out = picker();
    interrupt();
    const run = createSequence(groups(), version, "file", defaults);
    const done = run.start();
    await wait(run);
    await expect(run.checkpoint()).rejects.toMatchObject({ code: "FORMAT" });
    expect(run.choose("keep")).toBe(true);
    await done;
    expect(await out.result()).toEqual(expected(1));
  });

  it("aborts a pending checkpoint along with its writer when leaving", async () => {
    const out = picker();
    interrupt();
    const run = createSequence(split(), version, "file", defaults);
    const done = run.start();
    await wait(run);
    const inFlight = run.checkpoint();
    run.cancel();
    await expect(inFlight).rejects.toMatchObject({ name: "AbortError" });
    await done;
    expect(run.snapshot().status).toBe("cancelled");
    expect(out.abort).toHaveBeenCalledOnce();
    expect(out.close).not.toHaveBeenCalled();
    expect(get).toHaveBeenCalledTimes(2);
  });
});

describe("rejoining a prior archive to a saved batch", () => {
  async function seed() {
    const items = [[mod(1)], [{ ...mod(2), size: 8 * 1024 ** 2 }], [mod(3)]];
    const blob = await writeCheckpoint(version, items, 1, [{
      project: "Project2", blob: new Blob([Uint8Array.of(1, 2, 3)]), tagHash: null,
    }], fresh());
    const file = new File([blob], "part.biresume");
    const { seal } = await readCheckpoint(file, { versionId: version, dependencies: {}, mods: items.flat() }, fresh());
    return { items, point: { file, seal, received: 3, index: 1 } };
  }

  it("refuses an incomplete or widened local set before asking for a filename or a CDN", async () => {
    const out = picker();
    const { items, point } = await seed();
    for (const copies of [undefined, existing(3), existing(1, 3)]) {
      expect(() => createSequence(items, version, "file", defaults, copies, point)).toThrow(/此前各批/);
    }
    const plan = createSequence(items, version, "file", defaults, existing(1), point);
    expect(plan.networkBytes).toBe(items[1]![0]!.size + mod(3).size - 3);
    expect(out.prompt).not.toHaveBeenCalled();
    expect(get).not.toHaveBeenCalled();
  });

  it.each(["moved", "changed", "count", "truncated", "corrupt"] as const)(
    "won't silently re-download a %s checkpoint", async change => {
      const { items, point } = await seed();
      const out = picker();
      if (change === "moved") items.pop();
      if (change === "changed") point.seal = "0".repeat(64);
      if (change === "count") point.received++;
      if (change === "truncated") point.file = new File([point.file.slice(0, -1)], "cut.biresume");
      if (change === "corrupt") point.file = new File([point.file.slice(0, -1), "x"], "bad.biresume");
      const run = createSequence(items, version, "file", defaults, existing(1), point);
      await run.start();
      expect(run.snapshot().status).toBe("failed");
      expect(out.abort).toHaveBeenCalledOnce();
      expect(out.close).not.toHaveBeenCalled();
      expect(get).not.toHaveBeenCalled();
    },
  );

  it("cancels during local restoration without issuing a GET or committing the temporary file", async () => {
    const { items, point } = await seed();
    const out = picker();
    const run = createSequence(items, version, "file", defaults, existing(1), point);
    run.subscribe(() => { if (run.snapshot().status === "restoring") run.cancel(); });
    await run.start();
    expect(run.snapshot().status).toBe("cancelled");
    expect(out.abort).toHaveBeenCalledOnce();
    expect(get).not.toHaveBeenCalled();
  });
});

const wait = (run: Sequence) => vi.waitFor(() => expect(run.snapshot().status).toBe("paused"));

describe("连续下载到一个 ZIP", () => {
  it("does not contact a CDN or prompt until the user starts, and preserves the exact selection", async () => {
    const out = picker();
    const input = groups();
    const job = createSequence(input, version, "file", defaults);
    input[0]![0]!.title = "changed.jar";
    input.splice(1);
    downloads();
    expect(out.prompt).not.toHaveBeenCalled();
    expect(get).not.toHaveBeenCalled();
    const done = job.start();
    expect(out.prompt).toHaveBeenCalledOnce();
    expect(get).not.toHaveBeenCalled();
    await job.start();
    await done;
    expect(job.snapshot()).toMatchObject({ status: "saved", index: 2, groups: 3, count: 4, total: 36, transferred: 36, received: 36, verified: 4 });
    expect(out.write).toHaveBeenCalledTimes(5);
    expect(out.getFile).toHaveBeenCalledTimes(2);
    expect(out.close).toHaveBeenCalledOnce();
    expect(out.abort).not.toHaveBeenCalled();
    expect(get.mock.calls.map(([address]) => address)).toEqual([1, 2, 3, 4].map(url));
    expect(await out.result()).toEqual(expected(1, 2, 3, 4));
    expect(job.download()).toBe(false);
  });

  it("rejects bad or excessive selections before opening a file", () => {
    const out = picker();
    const large = (id: number) => ({ ...mod(id), size: MAX_BATCH_BYTES });
    expect(() => createSequence([[mod(1)], [mod(1)]], version, "browser", defaults)).toThrow(/重复/);
    expect(() => createSequence([[mod(1)], []], version, "file", defaults)).toThrow(/每一批/);
    expect(() => createSequence([Array(3), [mod(2)]], version, "browser", defaults)).toThrow(/无效/);
    expect(() => createSequence([[mod(1)]], version, "file", defaults)).toThrow(/至少两批/);
    expect(() => createSequence([[mod(1)], [large(2)]], version, "browser", defaults)).toThrow(/普通下载最多/);
    expect(() => createSequence([[mod(1), large(2)], [mod(3)]], version, "file", defaults)).toThrow(/单批/);
    expect(() => createSequence(Array.from({ length: 9 }, (_, i) => [large(i)]), version, "file", defaults)).toThrow(/1 GiB/);
    expect(() => createSequence(groups(), "../path", "file", defaults)).toThrow();
    expect(get).not.toHaveBeenCalled();
    expect(out.prompt).not.toHaveBeenCalled();
  });

  it.each(["cancel", "nonempty", "denied"])("does not fetch or force a browser fallback on %s", async reason => {
    const out = picker(), link = browser();
    if (reason === "cancel") out.prompt.mockRejectedValueOnce(new DOMException("cancel", "AbortError"));
    if (reason === "nonempty") out.getFile.mockResolvedValueOnce({ size: 2, lastModified: 10 });
    if (reason === "denied") out.createWritable.mockRejectedValueOnce(new Error("/private/path"));
    const job = createSequence(groups(), version, "file", defaults);
    await job.start();
    expect(job.snapshot().status).toBe(reason === "cancel" ? "cancelled" : "failed");
    expect(job.snapshot().problem ?? "").not.toContain("private");
    expect(get).not.toHaveBeenCalled();
    expect(out.write).not.toHaveBeenCalled();
    expect(job.download()).toBe(false);
    expect(link.names).toEqual([]);
  });

  it("finishes writing the previous group before starting another, including during cancellation", async () => {
    const out = picker();
    let release!: () => void;
    out.write.mockImplementationOnce(() => new Promise<void>(f => { release = f; }));
    downloads();
    const job = createSequence(groups(), version, "file", defaults);
    const work = job.start();
    await vi.waitFor(() => expect(out.write).toHaveBeenCalledOnce());
    expect(get).toHaveBeenCalledTimes(1);
    job.cancel();
    release();
    await work;
    expect(job.snapshot().status).toBe("cancelled");
    expect(get).toHaveBeenCalledTimes(1);
    expect(out.abort).toHaveBeenCalledOnce();
    expect(out.close).not.toHaveBeenCalled();
  });

  it("offers a single browser ZIP only on a separate save action, including a second save", async () => {
    const out = picker(), link = browser();
    downloads();
    const job = createSequence(groups(), version, "browser", defaults);
    await job.start();
    expect(job.snapshot().status).toBe("download");
    expect(link.save).not.toHaveBeenCalled();
    expect(out.prompt).not.toHaveBeenCalled();
    expect(job.download()).toBe(true);
    expect(job.download()).toBe(true);
    expect(link.save).toHaveBeenCalledTimes(2);
    expect(await blobBytes(link.save.mock.calls[0]![0])).toEqual(expected(1, 2, 3, 4));
    job.dispose();
    expect(job.download()).toBe(false);
    expect(get).toHaveBeenCalledTimes(4);
  });

  it("resumes the failed file at its verified boundary without re-fetching a finished batch", async () => {
    const out = picker();
    get.mockResolvedValueOnce(ok(1)).mockResolvedValueOnce(reply(url(2), interrupted(jar(2).subarray(0, 3))))
      .mockResolvedValueOnce(reply(url(2), jar(2).subarray(3), { status: 206, headers: { "content-range": "bytes 3-8/9" } }))
      .mockResolvedValueOnce(ok(3));
    const job = createSequence([[mod(1)], [mod(2)], [mod(3)]], version, "file", defaults);
    const done = job.start();
    await wait(job);
    expect(job.snapshot()).toMatchObject({ verified: 1, received: 12, index: 1, transferred: 12 });
    expect(job.choose("resume")).toBe(true);
    expect(job.choose("resume")).toBe(false);
    await done;
    expect(job.snapshot()).toMatchObject({ status: "saved", received: 27, transferred: 27 });
    expect(get.mock.calls.map(([address]) => address)).toEqual([1, 2, 2, 3].map(url));
    expect(new Headers(get.mock.calls[2]![1].headers).get("Range")).toBe("bytes=3-");
    expect(await out.result()).toEqual(expected(1, 2, 3));
  });

  it("handles a pause during an active request and an explicit retry with a fresh body", async () => {
    const out = picker();
    get.mockResolvedValueOnce(ok(1)).mockImplementationOnce(() => new Promise<Response>(() => {}))
      .mockResolvedValueOnce(ok(2));
    const run = createSequence([[mod(1)], [mod(2)]], version, "file", defaults);
    const done = run.start();
    await vi.waitFor(() => expect(get).toHaveBeenCalledTimes(2));
    expect(run.setConnections(2)).toBe(true);
    run.pause();
    await wait(run);
    expect(out.close).not.toHaveBeenCalled();
    expect(run.snapshot().verified).toBe(1);
    expect(run.choose("full")).toBe(true);
    await done;
    expect(new Headers(get.mock.calls[2]![1].headers).has("Range")).toBe(false);
    expect(await out.result()).toEqual(expected(1, 2));
  });

  it.each([429, 503])("honors %i across groups and lets the player save only verified records", async status => {
    const out = picker();
    get.mockResolvedValueOnce(ok(1)).mockResolvedValueOnce(ok(2))
      .mockResolvedValueOnce(reply(url(3), null, { status, headers: { "Retry-After": "120" } }));
    const run = createSequence(groups(), version, "file", defaults);
    const done = run.start();
    await wait(run);
    expect(run.snapshot()).toMatchObject({ status: "paused", index: 1, verified: 2, current: { sourceBusy: status } });
    expect(run.choose("resume")).toBe(false);
    expect(run.choose("full")).toBe(false);
    expect(run.choose("keep")).toBe(true);
    await done;
    expect(run.snapshot()).toMatchObject({ status: "saved", verified: 2, received: 18, count: 4 });
    expect(get).toHaveBeenCalledTimes(3);
    expect(await out.result()).toEqual(expected(1, 2));
  });

  it("discards an inactive staging file on page exit without starting a later batch", async () => {
    const out = picker();
    get.mockResolvedValueOnce(ok(1)).mockResolvedValueOnce(reply(url(2), Uint8Array.from(jar(1))));
    const run = createSequence([[mod(1)], [mod(2)], [mod(3)]], version, "file", defaults);
    const done = run.start();
    await wait(run);
    expect(run.snapshot().current?.failed).toBe(1);
    run.dispose();
    await done;
    expect(run.choose("resume")).toBe(false);
    expect(get).toHaveBeenCalledTimes(2);
    expect(out.close).not.toHaveBeenCalled();
    expect(out.abort).toHaveBeenCalledOnce();
  });

  it("does not publish corrupt entries or allow a zero-file ZIP", async () => {
    const link = browser();
    get.mockResolvedValueOnce(reply(url(1), Uint8Array.from(jar(2))));
    const run = createSequence(groups(), version, "browser", defaults);
    const done = run.start();
    await wait(run);
    expect(run.choose("keep")).toBe(false);
    expect(run.download()).toBe(false);
    run.cancel();
    await done;
    expect(link.save).not.toHaveBeenCalled();
    expect(run.snapshot().status).toBe("cancelled");
  });

  it.each(["disk", "changed", "close"])("aborts staging on %s and offers only the current verified batch", async reason => {
    const out = picker(), link = browser();
    downloads();
    if (reason === "disk") out.write.mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(new DOMException("private", "QuotaExceededError"));
    if (reason === "changed") out.getFile.mockResolvedValueOnce({ size: 0, lastModified: 1 });
    if (reason === "close") out.close.mockRejectedValueOnce(new Error("private"));
    const run = createSequence(groups(), version, "file", defaults);
    await run.start();
    const disk = reason === "disk";
    expect(run.snapshot()).toMatchObject({ status: "failed", rescue: disk ? 2 : 1 });
    expect(run.snapshot().problem).not.toContain("private");
    expect(out.abort).toHaveBeenCalledOnce();
    expect(out.close).toHaveBeenCalledTimes(reason === "close" ? 1 : 0);
    expect(link.save).not.toHaveBeenCalled();
    expect(run.download()).toBe(true);
    expect(await blobBytes(link.save.mock.calls[0]![0])).toEqual(disk ? expected(2, 3) : expected(4));
    expect(get).toHaveBeenCalledTimes(disk ? 3 : 4);
  });

  it("shares the four automatic retries across all batches in the same action", { timeout: 16000 }, async () => {
    const retry = { ...defaults, retryInterrupted: true };
    for (let i = 1; i <= 5; i++) {
      get.mockResolvedValueOnce(reply(url(i), interrupted(jar(i).subarray(0, 3))));
      if (i < 5) get.mockResolvedValueOnce(reply(url(i), jar(i).subarray(3), {
        status: 206, headers: { "content-range": "bytes 3-8/9" },
      }));
    }
    const job = createSequence([1, 2, 3, 4, 5].map(i => [mod(i)]), version, "browser", retry);
    const done = job.start();
    await vi.waitFor(() => expect(job.snapshot().status).toBe("paused"), { timeout: 13000 });
    expect(job.snapshot()).toMatchObject({ verified: 4, index: 4 });
    expect(get).toHaveBeenCalledTimes(9);
    job.cancel();
    await done;
  });
});
