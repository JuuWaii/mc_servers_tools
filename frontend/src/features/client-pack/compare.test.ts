import { createHash, webcrypto } from "node:crypto";
import { crc32 } from "node:zlib";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
// @ts-expect-error The production backend is JavaScript without TS declarations.
import { clientArchive } from "../../../../backend/runtime/client-pack/archive.js";
import type { ClientPlan } from "../../api/client-pack";
import { comparePlayerPack, type PackFile } from "./compare";

const fabric = { minecraft: "1.21.4", "fabric-loader": "0.16.14" };
type Dependencies = Record<string, string>;
type Mod = ClientPlan["mods"][number] & { project: string; size: number; sha512: string };
type Plan = Omit<ClientPlan, "mods"> & { mods: Mod[] };
const id = (prefix: string, n: number) => prefix + String(n).padStart(7, "0");
const digest = (key: string, n: number) => createHash(key).update(String(n)).digest("hex");

function file(n: number, client: PackFile["client"] = "required", release = n, size = n + 100) {
  const project = id("p", n), version = id("v", release);
  return {
    path: "mods/" + project + "-" + version + ".jar",
    hashes: { sha1: digest("sha1", release), sha512: digest("sha512", release) },
    env: { client, server: "optional" },
    downloads: ["https://cdn.modrinth.com/data/" + project + "/versions/" + version + "/private%20file+%5Bmod%5D.jar"],
    fileSize: size,
  };
}
type Entry = ReturnType<typeof file>;

function archive(files: unknown[], dependencies: Dependencies = fabric): Buffer {
  return clientArchive(dependencies, files).archive;
}

function plan(files: Entry[], dependencies: Dependencies = fabric): Plan {
  const mods = files.map(row => {
    const project = row.path.slice(5, 13), version = row.path.slice(14, 22);
    return { project, version, title: "公开标题 " + project, client: row.env.client,
      size: row.fileSize, sha512: row.hashes.sha512 };
  });
  return {
    ready: true, configuredOnly: false, imported: false, dependencies, mods, excluded: 0,
    versionId: clientArchive(dependencies, files).versionId,
    downloadBytes: files.reduce((sum, row) => sum + row.fileSize, 0),
  };
}

const local = (data: Buffer) => new File([Uint8Array.from(data)], "PRIVATE-instance-user.mrpack");
const compare = (data: Buffer, current: ClientPlan = plan([])) =>
  comparePlayerPack(local(data), current, new AbortController().signal);
const start = 30 + "modrinth.index.json".length;
const center = (data: Buffer) => data.length - 22 - 46 - "modrinth.index.json".length;

// Keep all enclosing ZIP sizes, offsets and CRCs valid when attacking the
// index itself. clientArchive supplies the original headers.
function rewrite(data: Buffer, change: (text: string) => string | Buffer) {
  const body = Buffer.from(change(data.toString("utf8", start, center(data))));
  const changed = Buffer.concat([data.subarray(0, start), body, data.subarray(center(data))]);
  const central = center(changed);
  changed.writeUInt32LE(crc32(body), 14);
  changed.writeUInt32LE(body.length, 18);
  changed.writeUInt32LE(body.length, 22);
  changed.copy(changed, central + 6, 4, 30);
  changed.writeUInt32LE(central, changed.length - 6);
  return changed;
}

beforeEach(() => { vi.stubGlobal("crypto", webcrypto); });
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); });

describe("player pack changes", () => {
  it("uses the real archive, reports public changes by project, and keeps private inputs local", async () => {
    const fetch = vi.fn();
    vi.stubGlobal("fetch", fetch);
    const old = archive([file(1), file(2), file(3), file(4), file(6)]);
    const replacement = file(6);
    replacement.hashes = { sha1: digest("sha1", 100), sha512: digest("sha512", 100) };
    const current = plan([file(1), file(2, "optional"), file(3, "optional", 8, 300), file(5), replacement]);
    const diff = await compare(old, current);
    expect(diff).toMatchObject({
      identical: false, before: fabric, after: fabric, unchanged: 1, downloadBytes: 511,
      previousVersionId: clientArchive(fabric, [file(1), file(2), file(3), file(4), file(6)]).versionId,
      currentVersionId: current.versionId,
    });
    expect(diff.changes.map(row => [row.project, row.kind])).toEqual([
      ["p0000002", "requirement"], ["p0000003", "updated"], ["p0000004", "removed"],
      ["p0000005", "added"], ["p0000006", "updated"],
    ]);
    expect(diff.changes[0]).toEqual({
      project: "p0000002", title: "公开标题 p0000002", kind: "requirement",
      before: { version: "v0000002", client: "required", size: 102 },
      after: { version: "v0000002", client: "optional", size: 102 },
    });
    expect(diff.changes[2]).toEqual({ project: "p0000004", title: "p0000004", kind: "removed",
      before: { version: "v0000004", client: "required", size: 104 } });
    expect(diff.changes[3]).not.toHaveProperty("before");
    expect(JSON.stringify(diff)).not.toMatch(/private|instance|\.jar|https|sha512|path/i);
    expect(fetch).not.toHaveBeenCalled();
  });

  it("reads a browser-style ArrayBuffer without consulting the local filename or returning a download URL", async () => {
    const entry = file(1);
    entry.downloads[0] = entry.downloads[0]!.replace("private", encodeURIComponent("方屿"));
    const data = archive([entry]);
    const input = local(data);
    Object.defineProperties(input, {
      name: { get: () => { throw new Error("local name must not be read"); } },
      arrayBuffer: { value: async () => Uint8Array.from(data).buffer },
    });
    const result = await comparePlayerPack(input, plan([]), new AbortController().signal);
    expect(result.changes).toEqual([{ project: "p0000001", title: "p0000001", kind: "removed",
      before: { client: "required", version: "v0000001", size: 101 } }]);
    expect(result.downloadBytes).toBe(0);
  });

  it("ignores file order and server-only flags, and distinguishes dependency-only changes", async () => {
    const row = file(2, "optional");
    const old = archive([row, file(1)]);
    const same = plan([file(1), { ...row, env: { ...row.env, server: "unsupported" } }]);
    const result = await compare(old, same);
    expect(result.previousVersionId).not.toBe(result.currentVersionId);
    expect(result).toMatchObject({ identical: true, changes: [], unchanged: 2, downloadBytes: 0 });
    const next = { minecraft: "26.3", neoforge: "26.3.0.109" };
    const diff = await compare(archive([], { minecraft: "1.21.4" }), plan([], next));
    expect(diff).toMatchObject({ identical: false, changes: [], before: { minecraft: "1.21.4" },
      after: next, unchanged: 0, downloadBytes: 0 });
  });

  it.each<Dependencies>([{ minecraft: "26.3" }, { minecraft: "26.3", forge: "66.1.8" },
    { minecraft: "26.3", neoforge: "26.3.0.109" }, fabric])("accepts generated dependencies %j", async deps => {
    expect((await compare(archive([], deps), plan([], deps))).identical).toBe(true);
  });

  it("accepts 512 entries and the exact per-file limit, rejects the next entry", async () => {
    const files = Array.from({ length: 512 }, (_, n) => file(n));
    files[0]!.fileSize = 512 * 1024 * 1024;
    expect(await compare(archive(files), plan(files))).toMatchObject({ identical: true, unchanged: 512 });
    files.push(file(512));
    await expect(compare(archive(files))).rejects.toThrow(/方屿/);
    await expect(compare(archive([]), plan(files))).rejects.toThrow(/当前/);
  });
});

describe("only the original single stored entry", () => {
  it("rejects truncation, padding, extra ZIP entries, comments and mismatched directory records", async () => {
    const bytes = archive([file(1)]);
    const central = center(bytes), end = bytes.length - 22;
    for (const broken of [
      bytes.subarray(0, 8), bytes.subarray(0, -1), bytes.subarray(1), Buffer.concat([bytes, bytes]),
      Buffer.concat([bytes, Buffer.from("trailer")]),
      Buffer.concat([bytes.subarray(0, central), bytes.subarray(0, central), bytes.subarray(central)]),
    ]) await expect(compare(broken)).rejects.toThrow(/方屿/);
    for (const offset of [0, 4, 6, 8, 10, 12, 18, 22, 26, 28, 30, central, central + 4, central + 8, central + 16,
      central + 28, central + 30, central + 32, central + 38, central + 42, central + 46,
      end, end + 4, end + 6, end + 8, end + 10, end + 12, end + 16, end + 20]) {
      const broken = Buffer.from(bytes);
      broken[offset] = broken[offset]! ^ 1;
      await expect(compare(broken)).rejects.toThrow(/方屿/);
    }
  });

  it("checks CRC separately from the SHA-256 version computed over dependencies and files", async () => {
    const data = archive([file(1)]);
    const damaged = Buffer.from(data);
    damaged[start + 20] = damaged[start + 20]! ^ 1;
    await expect(compare(damaged)).rejects.toThrow(/校验/);
    const edited = rewrite(data, text => text.replace('"fileSize":101', '"fileSize":102'));
    await expect(compare(edited)).rejects.toThrow(/校验/);
    await expect(compare(rewrite(data, text => text.replaceAll("1.21.4", "1.21.5")))).rejects.toThrow(/校验/);
  });

  it("rejects arbitrary or ambiguous JSON even with valid ZIP checksums", async () => {
    const data = archive([]);
    for (const replacement of [
      (text: string) => text.replace("BlockIsle ", "Other "),
      (text: string) => text.replace('"game":"minecraft"', '"game":"minecraft","game":"minecraft"'),
      (text: string) => text.replace('"files":[]', '"files":[],"overrides":{}'),
      (text: string) => text.replace('"formatVersion":1', '"formatVersion":2'),
      (text: string) => text.replace('"game":"minecraft"', '"game":"other"'),
      (text: string) => text.replace(/"versionId":"[^"]+"/, '"versionId":"bad"'),
      () => Buffer.from([255, 254]), () => "[".repeat(10000) + "]".repeat(10000),
      () => JSON.stringify(Array(10000).fill(0)), () => '{"private":',
    ]) await expect(compare(rewrite(data, replacement))).rejects.toThrow(/方屿/);
  });

  it("checks byte limits before reading and compares the returned length", async () => {
    const over = local(archive([]));
    const read = vi.fn();
    Object.defineProperties(over, { size: { value: 4 * 1024 * 1024 + 1 }, arrayBuffer: { value: read } });
    await expect(comparePlayerPack(over, plan([]), new AbortController().signal)).rejects.toThrow(/4 MiB/);
    expect(read).not.toHaveBeenCalled();
    const truncated = local(archive([]));
    Object.defineProperty(truncated, "arrayBuffer", { value: async () => new ArrayBuffer(0) });
    await expect(comparePlayerPack(truncated, plan([]), new AbortController().signal)).rejects.toThrow(/方屿/);
  });
});

describe("valid hashes alone cannot authorize index contents", () => {
  it("refuses duplicate projects or releases and invalid dependencies", async () => {
    for (const files of [[file(1), file(1, "required", 2)], [file(1), file(2, "required", 1)]]) {
      await expect(compare(archive(files))).rejects.toThrow(/方屿/);
      await expect(compare(archive([]), plan(files))).rejects.toThrow(/当前/);
    }
    const invalid: Dependencies[] = [{ minecraft: "1.21.4" }, { minecraft: "latest", forge: "66.1" },
      { ...fabric, forge: "66.1" }, { minecraft: "26.3", quilt: "1.0" },
      { minecraft: "26.3", forge: "latest" }, { minecraft: "26.3", forge: "1.0+" + "a".repeat(40) }];
    for (const deps of invalid) {
      await expect(compare(archive([file(1)], deps))).rejects.toThrow(/方屿/);
      await expect(compare(archive([]), plan([file(1)], deps))).rejects.toThrow(/当前/);
    }
  });

  it("rejects extra keys, paths, unsupported client requirements, invalid hashes, sizes and environments", async () => {
    const row = file(1);
    const invalid = [
      { ...row, overrides: [] }, { ...row, path: "../private.jar" }, { ...row, path: file(2).path },
      { ...row, env: { ...row.env, client: "unsupported" } }, { ...row, env: { ...row.env, server: "maybe" } },
      { ...row, env: { ...row.env, script: "private" } }, { ...row, hashes: { ...row.hashes, sha1: "f".repeat(39) } },
      { ...row, hashes: { ...row.hashes, sha512: "A".repeat(128) } },
      { ...row, hashes: { ...row.hashes, extra: "private" } },
      ...[0, -1, 1.2, "4", 512 * 1024 * 1024 + 1].map(fileSize => ({ ...row, fileSize })),
    ];
    for (const value of invalid) await expect(compare(archive([value]))).rejects.toThrow(/方屿/);
  });

  it("parses only canonical CDN paths for exactly the stated project, release and safe JAR filename", async () => {
    const row = file(1);
    const base = "https://cdn.modrinth.com/data/p0000001/versions/v0000001/";
    const valid = base + "mod.jar";
    const fetch = vi.fn();
    vi.stubGlobal("fetch", fetch);
    for (const downloads of [
      [], [valid, valid], [valid.replace("https:", "http:")], [valid.replace("cdn.", "private@cdn.")],
      [valid.replace(".com/", ".com.private/")], [valid.replace(".com/", ".com:8443/")],
      [valid.replace("v0000001", "v0000002")], [valid.replace("p0000001", "project")],
      ...[".private.jar", "..%2Fprivate.jar", "bad%5Cpath.jar", "m%252F.jar", "%zz.jar", "a.exe", "m.jar?private",
        "m.jar#private", "file%00.jar", "a".repeat(201) + ".jar", "a".repeat(1024) + ".jar"].map(name => [base + name]),
    ]) await expect(compare(archive([{ ...row, downloads }]))).rejects.toThrow(/方屿/);
    expect(fetch).not.toHaveBeenCalled();
  });
});

describe("current plan and cancellation", () => {
  it("asks for a backend upgrade without guessing from a title or release number", async () => {
    for (const field of ["project", "sha512", "size"] as const) {
      const current = plan([file(1)]);
      Reflect.deleteProperty(current.mods[0]!, field);
      await expect(compare(archive([file(1)]), current)).rejects.toThrow(/升级.*后台/);
    }
    for (const fields of [{ project: "bad" }, { sha512: "bad" }, { size: 0 }, { version: "bad" }, { client: "maybe" }]) {
      const current = plan([file(1)]);
      Object.assign(current.mods[0]!, fields);
      await expect(compare(archive([]), current)).rejects.toThrow(/当前/);
    }
  });

  it("aborts before reading, during a pending read and during Web Crypto without exposing the reason", async () => {
    for (const stage of ["before", "read", "digest"]) {
      const controller = new AbortController();
      const data = archive([]);
      const input = local(data);
      const read = vi.fn(() => stage === "read" ? new Promise<ArrayBuffer>(() => {}) : Promise.resolve(Uint8Array.from(data).buffer));
      Object.defineProperty(input, "arrayBuffer", { value: read });
      if (stage === "before") controller.abort("private");
      let started!: () => void;
      const digesting = new Promise<void>(resolve => { started = resolve; });
      if (stage === "digest") vi.stubGlobal("crypto", { subtle: { digest: () => {
        started();
        return new Promise(() => {});
      } } });
      const result = comparePlayerPack(input, plan([]), controller.signal);
      if (stage === "digest") await digesting;
      controller.abort("private");
      await expect(result).rejects.toMatchObject({ name: "AbortError" });
      if (stage === "before") expect(read).not.toHaveBeenCalled();
    }
  });

  it("keeps local filenames and browser diagnostics out of failures", async () => {
    const input = local(archive([]));
    Object.defineProperty(input, "arrayBuffer", { value: async () => { throw new Error("PRIVATE/file"); } });
    await expect(comparePlayerPack(input, plan([]), new AbortController().signal)).rejects.toThrow(/^仅支持方屿/);
    vi.stubGlobal("crypto", {});
    await expect(compare(archive([]))).rejects.toThrow(/校验旧包/);
  });
});
