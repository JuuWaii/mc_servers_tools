import { createHash, webcrypto } from "node:crypto";
import { crc32 } from "node:zlib";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
// @ts-expect-error Production exporter is JavaScript without type declarations.
import { clientArchive } from "../../../../backend/runtime/client-pack/archive.js";
import { checkPlayerMods, readPlayerManifest, type PlayerManifest } from "./verify";

const deps = { minecraft: "1.21.4", "fabric-loader": "0.16.14" };
const sha = (data: string, algorithm = "sha512") => createHash(algorithm).update(data).digest("hex");
const jar = (data: string, name = "one.jar") => new File([data], name);
const signal = () => new AbortController().signal;
const row = (data: string, n = 1, client = "required") => ({
  path: `mods/p000000${n}-v000000${n}.jar`,
  hashes: { sha1: sha(data, "sha1"), sha512: sha(data) },
  env: { client, server: "optional" },
  downloads: [`https://cdn.modrinth.com/data/p000000${n}/versions/v000000${n}/%E7%BE%A4%E5%B2%9B%20+${n}.jar`],
  fileSize: Buffer.byteLength(data),
});
const local = (data: Buffer, name = "private.mrpack") => new File([Uint8Array.from(data)], name);
const read = (rows = [row("one")]) => readPlayerManifest(local(clientArchive(deps, rows).archive), signal());
const check = (plan: PlayerManifest, files: File[]) => checkPlayerMods(plan, files, signal(), vi.fn());
const blocked = (name: string, size: number) => {
  const file = jar("", name);
  const read = vi.fn(async () => { throw new Error("private/path/secret.jar"); });
  Object.defineProperties(file, { size: { value: size }, arrayBuffer: { value: read } });
  return { file, read };
};

describe("hints from an earlier pack", () => {
  it("keeps all hints separate from current matches, even if identical basenames are selected twice", async () => {
    const current = await read([row("ABC"), row("same", 2)]);
    const prior = await read([row("old"), row("same", 2), row("removed", 3)]);
    const files = [jar("ABC"), jar("old"), jar("xyz"), jar("same"), jar("removed"), jar("removed", "copy.jar")];
    const readCount = vi.spyOn(webcrypto.subtle, "digest");
    const raw = await checkPlayerMods(current, files, signal(), vi.fn(), prior);
    expect(readCount).toHaveBeenCalledTimes(6);
    const { previous, ...result } = raw;
    expect(result).toEqual(await check(current, files));
    expect(previous?.files).toEqual([
      { index: 0, project: "p0000001", version: "v0000001", conflict: true },
      { index: 2, project: "p0000003", version: "v0000003" },
      { index: 3, project: "p0000003", version: "v0000003" },
    ]);
    expect(result.extras).toEqual(["one.jar", "one.jar", "one.jar", "copy.jar"]);
    readCount.mockRestore();
  });

  it("ignores unrelated sizes and handles unreadable files needed only for the previous comparison", async () => {
    const current = await read();
    const prior = await read([row("before", 2)]);
    const bad = blocked("unreadable.jar", 6), other = blocked("irrelevant.jar", 100);
    const result = await checkPlayerMods(current, [bad.file, other.file], signal(), vi.fn(), prior);
    expect(result.previous).toEqual({ files: [], skipped: 1 });
    expect(result.extras).toEqual(["unreadable.jar", "irrelevant.jar"]);
    expect(result.unreadable).toEqual([]);
    expect(other.read).not.toHaveBeenCalled();
    expect(JSON.stringify(result)).not.toMatch(/private|secret/);
  });

  it("applies the same memory limit to old-only candidates, before IO", async () => {
    const previous = await read([row("old", 2)]);
    const large = blocked("large.jar", 128 * 1024 ** 2 + 1);
    previous.mods[0]!.size = large.file.size;
    await expect(checkPlayerMods(await read([]), [large.file], signal(), vi.fn(), previous)).rejects.toThrow(/128 MiB/);
    expect(large.read).not.toHaveBeenCalled();
  });
});

beforeEach(() => {
  vi.stubGlobal("crypto", webcrypto);
  vi.stubGlobal("fetch", vi.fn());
});
afterEach(() => {
  expect(fetch).not.toHaveBeenCalled();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("local player manifest", () => {
  it("keeps only validated public metadata, including the decoded CDN leaf", async () => {
    const files = [row("模组", 1, "optional")];
    expect(await read(files)).toEqual({
      versionId: clientArchive(deps, files).versionId, dependencies: deps,
      mods: [{ project: "p0000001", version: "v0000001", title: "群岛 +1.jar", size: 6,
        client: "optional", sha512: sha("模组") }],
    });
  });

  it("requires the original .mrpack, validates CRC and recomputes the content ID even with a corrected CRC", async () => {
    const data: Buffer = clientArchive(deps, [row("one")]).archive;
    await expect(readPlayerManifest(local(data, "private.zip"), signal())).rejects.toThrow(/mrpack/);
    const damaged = Buffer.from(data);
    const start = 30 + "modrinth.index.json".length;
    const central = data.length - 22 - 46 - "modrinth.index.json".length;
    damaged[damaged.indexOf('"fileSize":3') + 11] = 52;
    const digest = vi.spyOn(webcrypto.subtle, "digest");
    await expect(readPlayerManifest(local(damaged), signal())).rejects.toThrow(/校验/);
    expect(digest).not.toHaveBeenCalled();
    damaged.writeUInt32LE(crc32(damaged.subarray(start, central)), 14);
    damaged.writeUInt32LE(damaged.readUInt32LE(14), central + 16);
    await expect(readPlayerManifest(local(damaged), signal())).rejects.toThrow(/校验/);
    expect(digest).toHaveBeenCalledOnce();
    await expect(readPlayerManifest(local(data.subarray(1)), signal())).rejects.toThrow(/方屿/);
    const tooLarge = blocked("large.mrpack", 4 * 1024 ** 2 + 1);
    await expect(readPlayerManifest(tooLarge.file, signal())).rejects.toThrow(/4 MiB/);
    expect(tooLarge.read).not.toHaveBeenCalled();
  });

  it("rejects ambiguous digests and unsafe CDN paths even with valid archive checksums", async () => {
    for (const second of [row("one", 2), { ...row("one", 2), fileSize: 5 }]) {
      await expect(read([row("one"), second])).rejects.toThrow(/无法唯一核对/);
    }
    await expect(read([row("one"), row("two")])).rejects.toThrow(/校验/);
    const one = row("one");
    for (const leaf of ["..%2Fsecret.jar", "x%5Cy.jar", "a%0A.jar", "a.jar?secret", "%ef%bb%bf.jar"]) {
      const url = one.downloads[0]!.replace(/[^/]+$/, leaf);
      await expect(read([{ ...one, downloads: [url] }])).rejects.toThrow(/校验/);
    }
    const plan = await read();
    await expect(check({ ...plan, mods: [...plan.mods, ...plan.mods] }, [])).rejects.toThrow(/无法唯一核对/);
  });

  it("keeps I/O details private, honors cancellation and requires a usable digest API", async () => {
    const controller = new AbortController();
    const input = blocked("private.mrpack", 1200);
    controller.abort("private");
    await expect(readPlayerManifest(input.file, controller.signal)).rejects.toMatchObject({ name: "AbortError" });
    expect(input.read).not.toHaveBeenCalled();
    await expect(readPlayerManifest(input.file, signal())).rejects.toThrow(/^客户端包未通过[^/]*。$/);
    vi.stubGlobal("crypto", {});
    await expect(read()).rejects.toThrow(/HTTPS/);
  });
});

describe("local file matching", () => {
  it("matches size and SHA-512, preserves duplicate copies and optional rows, never reads unrelated sizes or paths", async () => {
    const plan = await read([row("one"), row("two", 2, "optional"), row("absent", 3)]);
    const skip = blocked("extra.jar", 4);
    const renamed = jar("one", "renamed.JAR");
    const path = vi.fn(() => { throw new Error("private"); });
    Object.defineProperties(renamed, { webkitRelativePath: { get: path }, path: { get: path } });
    const progress = vi.fn();
    const files = [renamed, jar("one", "renamed.JAR"), jar("bad", "群岛 +1.jar"),
      jar("two", "C:\\private\\a\u202e\u0000b.jar"), skip.file, jar("bad", "/private/c\n.jar")];
    const result = await checkPlayerMods(plan, files, signal(), progress);
    expect(result).toEqual({
      matches: [
        { mod: plan.mods[0], files: ["renamed.JAR", "renamed.JAR"] },
        { mod: plan.mods[1], files: ["ab.jar"] },
        { mod: plan.mods[2], files: [] },
      ],
      extras: ["群岛 +1.jar", "extra.jar", "c.jar"], unreadable: [],
    });
    expect(progress.mock.calls).toEqual(files.map((_, i) => [i + 1, files.length]));
    expect(path).not.toHaveBeenCalled();
    expect(skip.read).not.toHaveBeenCalled();
  });

  it("does not match a digest to a different declared size even if that size is in the index", async () => {
    const plan = await read([{ ...row("one"), fileSize: 8 }, row("two", 2)]);
    expect(await check(plan, [jar("one")])).toMatchObject({
      matches: [{ files: [] }, { files: [] }], extras: ["one.jar"], unreadable: [],
    });
  });

  it("distinguishes a confirmed empty directory, optional absence and a pack with no mods", async () => {
    const plan = await read([row("one", 1, "optional"), row("two", 2)]);
    const progress = vi.fn();
    expect(await checkPlayerMods(plan, [], signal(), progress)).toEqual({
      matches: plan.mods.map(mod => ({ mod, files: [] })), extras: [], unreadable: [],
    });
    expect(progress).toHaveBeenCalledWith(0, 0);
    const { file, read: readBytes } = blocked("other.jar", 10);
    expect(await check(await read([]), [file])).toEqual({ matches: [], extras: ["other.jar"], unreadable: [] });
    expect(readBytes).not.toHaveBeenCalled();
  });

  it("reports read, short buffer and digest failures separately from extras and keeps going", async () => {
    const plan = await read();
    const short = jar("one", "short.jar");
    Object.defineProperty(short, "arrayBuffer", { value: async () => new ArrayBuffer(1) });
    vi.spyOn(webcrypto.subtle, "digest").mockRejectedValueOnce(new Error("private/path"));
    const result = await check(plan, [blocked("broken.jar", 3).file, short, jar("one", "hash.jar"), jar("one")]);
    expect(result).toEqual({ matches: [{ mod: plan.mods[0], files: ["one.jar"] }], extras: [],
      unreadable: ["broken.jar", "short.jar", "hash.jar"] });
  });

  it("preflights JAR selection and working set bounds before reading even the first file", async () => {
    const plan = await read();
    const first = blocked("one.jar", 3);
    await expect(check(plan, [first.file, jar("bad", "private.jar.disabled")])).rejects.toThrow(/只选择/);
    await expect(check(plan, Array(1025).fill(first.file))).rejects.toThrow(/1024/);
    expect(first.read).not.toHaveBeenCalled();
    const max = 128 * 1024 ** 2;
    for (const [size, count, reason] of [[max + 1, 1, /128 MiB/], [max, 33, /4 GiB/]] as const) {
      const large = blocked("large.jar", size);
      await expect(check(await read([{ ...row("one"), fileSize: size }]), Array(count).fill(large.file))).rejects.toThrow(reason);
      expect(large.read).not.toHaveBeenCalled();
    }
  });

  it.each(["before", "read", "hash", "progress"])("aborts at %s without starting a second file or exposing the reason", async stage => {
    const plan = await read();
    const controller = new AbortController();
    const first = jar("one");
    const second = blocked("second.jar", 3);
    let started!: () => void;
    const pending = new Promise<ArrayBuffer>(() => {});
    const waiting = new Promise<void>(resolve => { started = resolve; });
    const firstRead = vi.fn(async () => {
      if (stage === "read") { started(); return pending; }
      return new TextEncoder().encode("one").buffer;
    });
    Object.defineProperty(first, "arrayBuffer", { value: firstRead });
    if (stage === "hash") vi.spyOn(webcrypto.subtle, "digest").mockImplementation(() => { started(); return pending; });
    const abort = () => controller.abort("private/path");
    if (stage === "before") abort();
    const progress = vi.fn(abort);
    const result = checkPlayerMods(plan, [first, second.file], controller.signal, progress);
    if (stage === "read" || stage === "hash") {
      await waiting;
      expect(second.read).not.toHaveBeenCalled();
      abort();
    }
    await expect(result).rejects.toMatchObject({ name: "AbortError", message: expect.not.stringContaining("private") });
    expect(firstRead).toHaveBeenCalledTimes(stage === "before" ? 0 : 1);
    expect(progress).toHaveBeenCalledTimes(stage === "progress" ? 1 : 0);
    expect(second.read).not.toHaveBeenCalled();
  });
});
