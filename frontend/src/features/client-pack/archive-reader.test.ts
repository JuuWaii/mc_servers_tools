import { createHash, webcrypto } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
// @ts-expect-error The actual server writers are JavaScript without TS declarations.
import { clientArchive, storedArchive } from "../../../../backend/runtime/client-pack/archive.js";
// @ts-expect-error The actual kit writer is JavaScript without TS declarations.
import { playerKit } from "../../../../backend/runtime/client-pack/kit.js";
import type { ClientPlan } from "../../api/client-pack";
import { comparePlayerPack } from "./compare";
import { checkPlayerMods, readPlayerManifest } from "./verify";

const MiB = 1024 ** 2;
const hash = (bytes: Buffer, algorithm = "sha256") => createHash(algorithm).update(bytes).digest("hex");
const mod = Buffer.from("synthetic jar bytes");
const dependencies = { minecraft: "1.21.4", "fabric-loader": "0.16.10" };
const files = [{
  path: "mods/p0000001-v0000001.jar", hashes: { sha1: hash(mod, "sha1"), sha512: hash(mod, "sha512") },
  env: { client: "required", server: "optional" }, fileSize: mod.length,
  downloads: ["https://cdn.modrinth.com/data/p0000001/versions/v0000001/public.jar"],
}];
const { archive, versionId }: { archive: Buffer; versionId: string } = clientArchive(dependencies, files);
const current: ClientPlan = {
  ready: true, versionId, dependencies, mods: [{ project: "p0000001", version: "v0000001",
    client: "required", size: mod.length, sha512: hash(mod, "sha512"), title: "公开模组" }],
  configuredOnly: false, imported: false, excluded: 0, downloadBytes: mod.length,
};
const html = Buffer.from('<!doctype html><html><head></head><body><script>throw Error("PRIVATE")</script></body></html>');
const kit: Buffer = playerKit(current, archive, html);
const filename = "BlockIsle-client-" + versionId.slice(0, 12) + ".mrpack";
const local = (data: Buffer, name = "PRIVATE 玩家套件.zip") => new File([Uint8Array.from(data)], name);
const read = (data: Buffer) => readPlayerManifest(local(data), new AbortController().signal);
const compare = (data: Buffer) => comparePlayerPack(local(data), current, new AbortController().signal);

type Entry = [name: string, data: Buffer];
// Only used on the known-good server fixture. Mutations are re-archived by
// the real writer so errors inside a record cannot hide behind a broken CRC.
function entries(): Entry[] {
  let pos = 0;
  return ["README.txt", filename, "BlockIsle-Check.html", "SHA256SUMS"].map(name => {
    const start = pos + 30 + name.length;
    pos = start + kit.readUInt32LE(pos + 18);
    return [name, Buffer.from(kit.subarray(start, pos))];
  });
}
const [guide, pack, page, sums] = entries() as [Entry, Entry, Entry, Entry];
const download: Entry = ["BlockIsle-Mods.html", Buffer.from('<html><script>throw Error("PRIVATE downloads")</script></html>')];
function reseal(parts: Entry[]): Buffer {
  const checks = parts.map(([name, data]) => hash(data) + "  " + name + "\n").join("");
  return storedArchive([...parts, ["SHA256SUMS", Buffer.from(checks)]]);
}

async function reject(data: Buffer) {
  for (const run of [read, compare]) {
    await expect(run(data)).rejects.toThrow(/方屿/);
  }
}

beforeEach(() => {
  vi.stubGlobal("crypto", webcrypto);
  vi.stubGlobal("fetch", vi.fn());
});
afterEach(() => {
  expect(fetch).not.toHaveBeenCalled();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("BlockIsle player kit", () => {
  it.each([
    ["classic", kit],
    ["with download page", reseal([guide, pack, page, download])],
  ] as const)("uses only the manifest from the %s kit without reading its file name or opening documents", async (_, source) => {
    const expected = await readPlayerManifest(local(archive, "server.mrpack"), new AbortController().signal);
    const input = local(source, "renamed");
    const name = vi.fn(() => { throw Error("PRIVATE name"); });
    Object.defineProperty(input, "name", { get: name });
    const parse = vi.spyOn(DOMParser.prototype, "parseFromString");
    const open = vi.spyOn(window, "open");
    const store = vi.spyOn(Storage.prototype, "setItem");
    const result = await readPlayerManifest(input, new AbortController().signal);
    expect(result).toEqual(expected);
    const actual = await comparePlayerPack(input, current, new AbortController().signal);
    expect(actual).toEqual(await compare(archive));
    expect(actual).toMatchObject({ identical: true, previousVersionId: versionId, unchanged: 1 });
    expect(JSON.stringify([actual, result])).not.toMatch(/PRIVATE|https:|README|<script>|SHA256SUMS/);
    for (const spy of [parse, open, store, name]) expect(spy).not.toHaveBeenCalled();
    const check = await checkPlayerMods(result, [local(mod, "renamed.jar")], new AbortController().signal, vi.fn());
    expect(check.matches[0]?.files).toEqual(["renamed.jar"]);
  });

  it("only accepts the two tools in the specified order, with the extra page independently bounded and hashed", async () => {
    const standard = [guide, pack, page, download];
    for (const parts of [
      [guide, pack, download, page], [...standard, download], [guide, pack, download],
      [guide, pack, page, ["BlockIsle-Mods.htmL", html]], [guide, pack, page, [download[0], kit]],
      [guide, pack, page, [download[0], Buffer.alloc(MiB + 1, 32)]],
      [guide, pack, [page[0], Buffer.alloc(MiB + 1, 32)], download],
    ]) await reject(reseal(parts as Entry[]));
    await reject(storedArchive([...standard, sums]));
    const modified = Buffer.from(download[1]);
    modified[0] = 33;
    const checks = standard.map(([name, data]) => hash(data) + "  " + name + "\n").join("");
    await reject(storedArchive([guide, pack, page, [download[0], modified], ["SHA256SUMS", Buffer.from(checks)]]));
    const corruptCount = reseal(standard);
    corruptCount.writeUInt16LE(4, corruptCount.length - 12);
    await reject(corruptCount);
  });

  it("accepts an 8 MiB server-generated kit, bounds full reads and enforces 4 MiB inside", async () => {
    const large: Buffer = playerKit(current, archive, Buffer.concat([Buffer.alloc(8 * MiB - kit.length, 32), html]));
    expect(large.length).toBe(8 * MiB);
    expect((await read(large)).versionId).toBe(versionId);
    const over = local(Buffer.from("x"));
    const slice = vi.spyOn(over, "slice");
    const reading = vi.fn();
    Object.defineProperties(over, { size: { value: 8 * MiB + 1 }, arrayBuffer: { value: reading } });
    await expect(readPlayerManifest(over, new AbortController().signal)).rejects.toThrow(/8 MiB/);
    await expect(comparePlayerPack(over, current, new AbortController().signal)).rejects.toThrow(/8 MiB/);
    expect(slice).not.toHaveBeenCalled();
    expect(reading).not.toHaveBeenCalled();
    const overInner = reseal([guide, [filename, Buffer.alloc(4 * MiB + 1)], page]);
    const digest = vi.spyOn(webcrypto.subtle, "digest");
    await reject(overInner);
    expect(digest).not.toHaveBeenCalled();
  });

  it("rejects additional, reordered, duplicated, nested, noncanonical and private entries with fresh hashes", async () => {
    for (const parts of [
      [guide, pack], [guide, pack, page, pack], [pack, guide, page], [guide, pack, guide],
      [guide, [filename, kit], page], [guide, pack, [page[0], archive]], [[guide[0], kit], pack, page],
      [[guide[0], html], pack, [page[0], guide[1]]],
      [[guide[0], Buffer.from(guide[1].toString().replace(filename, "BlockIsle-client-aaaaaaaaaaaa.mrpack"))], pack, page],
      [guide, [filename, Buffer.alloc(0)], page], [guide, pack, [page[0], Buffer.alloc(0)]],
      ...["../PRIVATE", "README.TXT", "README\0txt", "READ/ME.tx", "READ\\ME.tx"].map(name => [[name, guide[1]], pack, page]),
      ...[filename.toUpperCase(), filename.replace("client-", "client/"), filename.replace(".mrpack", ".mrpac\0"),
        "BlockIsle-client-aaaaaaaaaaaa.mrpack"].map(name => [guide, [name, archive], page]),
    ] as Entry[][]) await reject(reseal(parts));
  });

  it("checks exact local and central records, offsets, stored lengths, CRC and end-of-directory", async () => {
    const end = kit.length - 22, central = kit.readUInt32LE(end + 16);
    const second = 30 + guide[0].length + guide[1].length;
    const secondDir = central + 46 + guide[0].length;
    for (const offset of [0, 4, 6, 8, 10, 12, 14, 18, 22, 26, 28, 30, second, second + 8, second + 30,
      central, central + 4, central + 6, central + 8, central + 16, central + 28, central + 30, central + 32,
      central + 34, central + 36, central + 38, central + 42, secondDir + 42, secondDir + 46,
      end, end + 4, end + 6, end + 8, end + 10, end + 12, end + 16, end + 20]) {
      const bad = Buffer.from(kit);
      bad[offset] = bad[offset]! ^ 1;
      await reject(bad);
    }
    for (const [offset, value] of [[6, 1], [8, 8], [18, 0xffffffff], [22, 0xffffffff], [26, 0xffff]] as const) {
      const bad = Buffer.from(kit);
      if (offset === 18 || offset === 22) bad.writeUInt32LE(value, second + offset);
      else bad.writeUInt16LE(value, second + offset);
      bad.copy(bad, secondDir + 6, second + 4, second + 30);
      await reject(bad);
    }
    const duplicateOffset = Buffer.from(kit);
    duplicateOffset.writeUInt32LE(0, secondDir + 42);
    await reject(duplicateOffset);
    for (const bad of [kit.subarray(0, -1), kit.subarray(1), Buffer.concat([kit, kit]), Buffer.concat([kit, Buffer.alloc(1)])]) {
      await reject(bad);
    }
  });

  it("recomputes every CRC and requires exactly the three ordered SHA-256 records", async () => {
    for (const [, bytes] of entries()) {
      const bad = Buffer.from(kit);
      const offset = kit.indexOf(bytes);
      bad[offset] = bad[offset]! ^ 1;
      await reject(bad);
    }
    for (const n of [0, 1, 2]) {
      const parts = entries();
      parts[n]![1][6] = parts[n]![1][6]! ^ 1;
      await reject(storedArchive(parts));
    }
    const text = sums[1].toString();
    const rows = text.trimEnd().split("\n");
    for (const bad of [text.toUpperCase(), text.replace("  ", " "), text.replace("\n", "\r\n"),
      text + rows[0] + "\n", text.trimEnd(), text.replace("README.txt", "../PRIVATE"),
      text.replace(rows[0]!, rows[1]!), [rows[2], rows[1], rows[0], ""].join("\n")]) {
      await reject(storedArchive([guide, pack, page, [sums[0], Buffer.from(bad)]]));
    }
  });

  it("checks the inner CRC and version ID independently of the outer hashes and matching short code", async () => {
    const inner = Buffer.from(archive);
    inner[50] = inner[50]! ^ 1;
    await reject(reseal([guide, [filename, inner], page]));
    const altered: Buffer = clientArchive(dependencies, [{ ...files[0], fileSize: 77 }]).archive;
    await reject(reseal([guide, [filename, altered], page]));
    await reject(playerKit({ ...current, versionId: "a".repeat(64) }, archive, html));
    const index = JSON.parse(archive.toString("utf8", 30 + "modrinth.index.json".length, archive.readUInt32LE(archive.length - 6)));
    index.files[0].fileSize++;
    const stale: Buffer = storedArchive([["modrinth.index.json", Buffer.from(JSON.stringify(index))]]);
    await reject(reseal([guide, [filename, stale], page]));
  });

  it("stops a cancelled large file header read before allocating the full kit", async () => {
    const input = local(kit);
    const read = vi.fn();
    const controller = new AbortController();
    Object.defineProperties(input, {
      size: { value: 5 * MiB }, arrayBuffer: { value: read },
      slice: { value: () => ({ arrayBuffer: () => new Promise(() => {}) }) },
    });
    const result = readPlayerManifest(input, controller.signal);
    controller.abort("PRIVATE");
    await expect(result).rejects.toMatchObject({ name: "AbortError", message: expect.not.stringContaining("PRIVATE") });
    expect(read).not.toHaveBeenCalled();
  });

  it.each([1, 2, 3, 4])("stops both tools at digest %i without starting later checks or surfacing the reason", async count => {
    for (const tool of [readPlayerManifest, (file: File, signal: AbortSignal) => comparePlayerPack(file, current, signal)]) {
      const controller = new AbortController();
      const original = webcrypto.subtle.digest.bind(webcrypto.subtle);
      let started!: () => void;
      const pending = new Promise<void>(resolve => { started = resolve; });
      let calls = 0;
      const digest = vi.spyOn(webcrypto.subtle, "digest").mockImplementation((algorithm, bytes) => {
        if (++calls !== count) return original(algorithm, bytes);
        started();
        return new Promise<ArrayBuffer>(() => {});
      });
      const result = tool(local(kit), controller.signal);
      await pending;
      controller.abort("PRIVATE");
      await expect(result).rejects.toMatchObject({ name: "AbortError", message: expect.not.stringContaining("PRIVATE") });
      expect(calls).toBe(count);
      digest.mockRestore();
    }
  });
});
