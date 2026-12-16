import { createHash, webcrypto } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
// @ts-expect-error The production exporter has no TypeScript declarations.
import { clientArchive } from "../../../../backend/runtime/client-pack/archive.js";
import { readLocalFile } from "../client-pack/compare";
import { readPlayerManifest, type ExpectedMod, type PlayerManifest } from "../client-pack/verify";
import { CheckpointError, readCheckpoint, writeCheckpoint, type SavedPiece } from "./checkpoint";
import { MAX_BATCH_BYTES } from "./engine";
import { planBatches } from "./selection";

const fresh = () => new AbortController().signal;
const digest = (s: string | Uint8Array, algo = "sha512") => createHash(algo).update(s).digest("hex");
const version = digest("manifest", "sha256");
const tag = digest('"private-etag"', "sha256");
const content = (n: number) => "jar-data-" + n;
const id = (n: number) => "P" + String(n).padStart(7, "0");
const mod = (n: number, size = content(n).length): ExpectedMod => ({
  project: id(n), version: "V" + id(n).slice(1), title: "PRIVATE-" + n + ".jar",
  size, client: n % 2 ? "optional" : "required", sha512: digest(content(n)),
});
const manifest = (mods: ExpectedMod[]): PlayerManifest => ({ versionId: version, dependencies: { minecraft: "1.21.4" }, mods });
const piece = (n: number, data = content(n), tagHash: string | null = null): SavedPiece => ({
  project: id(n), blob: new File([data], "PRIVATE.jar"), tagHash,
});
const saved = (blob: Blob | Buffer, name = "private.biresume") =>
  new File([Buffer.isBuffer(blob) ? Uint8Array.from(blob) : blob], name);
const raw = async (blob: Blob) => Buffer.from(await readLocalFile(blob, fresh()));
const write = (groups: ExpectedMod[][], index: number, pieces: SavedPiece[]) =>
  writeCheckpoint(version, groups, index, pieces, fresh());
const read = (bytes: Blob | Buffer, mods: ExpectedMod[]) => readCheckpoint(saved(bytes), manifest(mods), fresh());
const encode = async () => raw(await write([[mod(1), mod(2), mod(3)]], 0, [piece(1), piece(3, "jar", tag)]));

// Recompute the outer checksum to exercise the actual structural and
// manifest checks, even for an intentionally rewritten progress file.
const HEADER = 52, ROW = 112;
const row = (i: number) => HEADER + i * ROW;
const start = (n: number) => row(n) + 32;
function reseal(bytes: Buffer) {
  const end = row(bytes.readUInt16LE(10));
  createHash("sha256").update(bytes.subarray(0, end)).digest().copy(bytes, end);
  return bytes;
}

beforeEach(() => {
  vi.stubGlobal("crypto", webcrypto);
  vi.stubGlobal("fetch", vi.fn());
  vi.spyOn(Storage.prototype, "setItem");
});
afterEach(() => {
  expect(fetch).not.toHaveBeenCalled();
  expect(Storage.prototype.setItem).not.toHaveBeenCalled();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("portable local progress", () => {
  it("round-trips a reviewed manifest and stores only IDs, checksums and selected bytes", async () => {
    const rows = [1, 2, 3].map(n => {
      const m = mod(n);
      return {
        path: "mods/" + m.project + "-" + m.version + ".jar", hashes: { sha512: m.sha512, sha1: digest(content(n), "sha1") },
        downloads: ["https://cdn.modrinth.com/data/" + m.project + "/versions/" + m.version + "/" + m.title],
        env: { client: m.client, server: "optional" }, fileSize: m.size,
      };
    });
    const { archive } = clientArchive({ minecraft: "1.21.4", "fabric-loader": "0.16.14" }, rows);
    const plan = await readPlayerManifest(new File([Uint8Array.from(archive)], "private.mrpack"), fresh());
    const groups = planBatches(plan.mods, new Set([id(3), id(1)])).groups;
    const pieces = [piece(1), piece(3, "jar", tag)];
    const blob = await writeCheckpoint(plan.versionId, groups, 0, pieces, fresh());
    expect(blob.type).toBe("application/octet-stream");
    const bytes = await raw(blob);
    expect(bytes.length).toBe(start(2) + content(1).length + 3);
    expect(bytes.toString("ascii", 0, 8)).toBe("BIRESUME");
    expect(bytes.readUInt32LE(16)).toBe(bytes.length);
    expect(bytes.toString("hex", 20, HEADER)).toBe(plan.versionId);
    expect(bytes.subarray(start(2)).toString()).toBe(content(1) + "jar");
    for (const secret of ["PRIVATE", "private-etag", ".jar", "https://", "cdn.modrinth.com", id(2), mod(1).version]) {
      expect(bytes.includes(secret)).toBe(false);
    }
    const result = await readCheckpoint(saved(blob, "renamed.BIRESUME"), plan, fresh());
    expect(result).toEqual({ groups, index: 0, seal: bytes.subarray(row(2), start(2)).toString("hex"), pieces: [
      { project: id(1), bytes: Uint8Array.from(Buffer.from(content(1))), tagHash: null },
      { project: id(3), bytes: Uint8Array.from(Buffer.from("jar")), tagHash: tag },
    ] });
    expect(result.pieces[1]!.bytes.length).toBeLessThan(result.groups[0]![1]!.size);
    expect(await raw(await writeCheckpoint(plan.versionId, groups, 0, pieces, fresh()))).toEqual(bytes);
  });

  it("replans past and future groups without selecting skipped or oversized files; preserves null and zero tags", async () => {
    const mods = [mod(1, MAX_BATCH_BYTES), mod(2, MAX_BATCH_BYTES + 1), mod(3), mod(4), mod(5), mod(6, MAX_BATCH_BYTES)];
    const groups = planBatches(mods, new Set([1, 3, 4, 5, 6].map(id))).groups;
    const pieces = [piece(3, "ja"), piece(5, "j", "0".repeat(64))];
    const bytes = await raw(await write(groups, 1, pieces));
    const result = await read(bytes, mods);
    expect(result.groups).toEqual([[mods[0]], [mods[2], mods[3], mods[4]], [mods[5]]]);
    expect(result.index).toBe(1);
    expect(result.pieces.map(p => [p.project, p.bytes.length, p.tagHash])).toEqual([
      [id(3), 2, null], [id(5), 1, "0".repeat(64)],
    ]);
    for (const index of [0, 2, 3]) {
      const bad = Buffer.from(bytes);
      bad.writeUInt16LE(index, 12);
      await expect(read(reseal(bad), mods)).rejects.toMatchObject({ code: "FORMAT" });
    }
    const oversized = Buffer.from(bytes);
    oversized.write(id(2), row(0));
    await expect(read(reseal(oversized), mods)).rejects.toMatchObject({ code: "FORMAT" });
  });

  it.each([64, 32, 8] as const)("keeps %i MiB group boundaries and disjoint progress without reading an oversized payload", async target => {
    const size = target * 1024 ** 2;
    const mods = [mod(1), mod(2, size), mod(3), mod(4)];
    const { groups } = planBatches(mods, new Set(mods.map(m => m.project)), target);
    expect(groups.map(g => g.length)).toEqual([1, 1, 2]);
    const block = { ...piece(2, "abcd", tag), tailBytes: 2 };
    const bytes = await raw(await write(groups, 1, [block]));
    expect(bytes.readUInt16LE(8)).toBe(3);
    expect(bytes.readUInt16LE(12)).toBe(([64, 32, 8].indexOf(target) + 1) * 16384 + 1);
    const restored = await read(bytes, [mod(5), ...mods]);
    expect(restored.groups).toEqual(groups);
    expect(restored.index).toBe(1);
    expect(restored.pieces[0]).toMatchObject({ project: id(2), tailBytes: 2, tagHash: tag });
    expect(Buffer.from(restored.pieces[0]!.bytes).toString()).toBe("abcd");
    const last = await raw(await write(groups, 2, [piece(3)]));
    expect((await read(last, mods)).groups).toEqual(groups);
    // Even with a fresh outer digest, forged boundaries or a redundant
    // smaller target must not widen the set of eligible rows.
    for (const [offset, value] of [[8, 1], [8, 2], [12, 1], [12, 16383 + 16384],
      [12, bytes.readUInt16LE(12) - 1]] as const) {
      const bad = Buffer.from(bytes);
      bad.writeUInt16LE(value, offset);
      await expect(read(reseal(bad), mods)).rejects.toMatchObject({ code: "FORMAT" });
    }
  });

  it("writes old formats for equivalent groups and rejects noncanonical small-batch labels", async () => {
    const mods = [mod(1), mod(2)];
    const { groups } = planBatches(mods, new Set(mods.map(m => m.project)), 8);
    const compatible = await raw(await write(groups, 0, [piece(2)]));
    expect(compatible.readUInt16LE(8)).toBe(1);
    compatible.writeUInt16LE(3, 8);
    compatible.writeUInt16LE(3 << 14, 12);
    await expect(read(reseal(compatible), mods)).rejects.toMatchObject({ code: "FORMAT" });
  });

  it("accepts the 512th selection, rejects noncanonical batches, unordered rows, raw validators and bad complete contents", async () => {
    const all = Array.from({ length: 512 }, (_, i) => mod(i));
    const restored = await read(await write([all], 0, [piece(511)]), all);
    expect(restored.groups[0]).toHaveLength(512);
    expect(restored.pieces[0]!.project).toBe(id(511));
    const one = [[mod(1)]];
    const bad: [ExpectedMod[][], number, SavedPiece[]][] = [
      [[], 0, []], [[[]], 0, []], [[all.concat(mod(513))], 0, [piece(1)]],
      [one, -1, [piece(1)]], [one, 0.5, [piece(1)]], [one, 1, [piece(1)]],
      [[[mod(1)], [mod(2)]], 0, [piece(1)]], [[[mod(1, MAX_BATCH_BYTES), mod(2)]], 0, [piece(2)]],
      [[[mod(1, MAX_BATCH_BYTES + 1)]], 0, [piece(1)]], [[[mod(1), mod(1)]], 0, [piece(1)]],
      [[[mod(1, MAX_BATCH_BYTES)], [mod(2)]], 1, [piece(1)]],
      [[[mod(1), mod(2)]], 0, [piece(2), piece(1)]], [[[mod(1), mod(2)]], 0, [piece(1), piece(1)]],
      [one, 0, [piece(2)]], [one, 0, [piece(1, "")]], [one, 0, [piece(1, content(1) + "!")]],
      [one, 0, [piece(1, content(1), tag)]], [one, 0, [piece(1, "a", '"private-etag"')]],
      [one, 0, [piece(1, "a", tag.toUpperCase())]], [one, 0, [piece(1, "a", tag.slice(2))]],
    ];
    for (const args of bad) await expect(write(...args)).rejects.toMatchObject({ code: "FORMAT" });
    await expect(write(one, 0, [])).rejects.toMatchObject({ code: "EMPTY" });
    await expect(write(one, 0, [piece(1, content(2))])).rejects.toMatchObject({ code: "INTEGRITY" });
    await expect(writeCheckpoint("private", one, 0, [piece(1)], fresh())).rejects.toMatchObject({ code: "FORMAT" });
  });

  it("rejects unsupported versions, unrelated manifests, truncation, extra bytes, corrupt metadata and body changes", async () => {
    const bytes = await encode();
    const mods = [mod(1), mod(2), mod(3)];
    await expect(readCheckpoint(saved(bytes, "private.zip"), manifest(mods), fresh())).rejects.toMatchObject({ code: "FORMAT" });
    await expect(readCheckpoint(saved(bytes), { ...manifest([mod(1)]), versionId: "a".repeat(64) }, fresh()))
      .rejects.toMatchObject({ code: "MANIFEST" });
    for (const [offset, code] of [[0, "FORMAT"], [8, "VERSION"], [20, "INTEGRITY"], [row(2) + 16, "INTEGRITY"],
      [start(3) - 1, "INTEGRITY"], [start(3), "INTEGRITY"], [bytes.length - 1, "INTEGRITY"]] as const) {
      const bad = Buffer.from(bytes);
      bad[offset] = bad[offset]! ^ 1;
      await expect(read(bad, mods)).rejects.toMatchObject({ name: "CheckpointError", code });
    }
    for (const bad of [bytes.subarray(0, HEADER), bytes.subarray(0, -1), Buffer.concat([bytes, Buffer.of(0)])]) {
      await expect(read(bad, mods)).rejects.toMatchObject({ code: "FORMAT" });
    }
  });

  it("checks even resealed lengths, IDs, order, empty slots, tag markers and manifest digests before reading any body", async () => {
    const original = await encode();
    const mods = [mod(1), mod(2), mod(3)];
    const changes: ((b: Buffer) => void)[] = [
      b => b.writeUInt16LE(0, 14), b => b.writeUInt16LE(1, 14), b => b.writeUInt16LE(3, 14),
      b => b.write(id(9), row(1)), b => b.write(id(1), row(1)), b => b.write("bad/path", row(1)),
      b => { b.write(id(2), row(0)); b.write(id(1), row(1)); },
      b => b.writeUInt32LE(0xffffffff, row(2) + 8), b => b.writeUInt32LE(2, row(2) + 8),
      b => b.writeUInt32LE(1, row(0) + 12), b => b.writeUInt32LE(2, row(2) + 12),
      b => b.writeUInt32LE(0, row(2) + 12), b => b.writeUInt8(1, row(1) + 48),
      b => { b[start(3)] = 1; createHash("sha512").update(b.subarray(start(3), start(3) + mod(1).size)).digest().copy(b, row(0) + 48); },
    ];
    for (const change of changes) {
      const bad = Buffer.from(original);
      change(bad);
      const file = saved(reseal(bad));
      const slice = vi.spyOn(file, "slice");
      await expect(readCheckpoint(file, manifest(mods), fresh())).rejects.toBeInstanceOf(CheckpointError);
      expect(slice.mock.calls.every(([, end]) => end! <= start(3))).toBe(true);
    }
    const tail = Buffer.concat([original, Buffer.of(99)]);
    tail.writeUInt32LE(tail.length, 16);
    await expect(read(reseal(tail), mods)).rejects.toMatchObject({ code: "FORMAT" });
    for (const count of [0, 513, 65535]) {
      const bad = Buffer.from(original);
      bad.writeUInt16LE(count, 10);
      await expect(read(bad, mods)).rejects.toMatchObject({ code: "FORMAT" });
    }
  });

  it("rejects over-limit input before allocation, short reads and errors without disclosing file or exception text", async () => {
    const data = await encode();
    const plan = manifest([mod(1), mod(2), mod(3)]);
    const large = saved(data);
    Object.defineProperty(large, "size", { value: start(512) + MAX_BATCH_BYTES + 1 });
    const slice = vi.spyOn(large, "slice");
    await expect(readCheckpoint(large, plan, fresh())).rejects.toMatchObject({ code: "FORMAT" });
    expect(slice).not.toHaveBeenCalled();
    const short = saved(data);
    vi.spyOn(short, "slice").mockReturnValue(new Blob(["short"]));
    await expect(readCheckpoint(short, plan, fresh())).rejects.toMatchObject({ code: "FORMAT" });
    const broken = saved(data);
    vi.spyOn(broken, "slice").mockImplementation(() => { throw Error("private/path?token=secret"); });
    await expect(readCheckpoint(broken, plan, fresh())).rejects.toMatchObject({
      code: "IO", message: expect.not.stringMatching(/private|secret|token/i),
    });
    vi.stubGlobal("crypto", undefined);
    await expect(readCheckpoint(saved(data), plan, fresh())).rejects.toMatchObject({ code: "CRYPTO" });
  });

  it("bounds each slice, reads each byte once and returns the exact allocation that passed SHA-512", async () => {
    const size = 2 * 1024 * 1024 + 13;
    const bytes = new Uint8Array(size).fill(23);
    const m = { ...mod(1, size), sha512: digest(bytes) };
    const blob = new Blob([bytes]);
    const source = vi.spyOn(blob, "slice");
    const file = saved(await write([[m]], 0, [{ project: m.project, blob, tagHash: null }]));
    const slice = vi.spyOn(file, "slice");
    const crypto = vi.spyOn(webcrypto.subtle, "digest");
    const result = await readCheckpoint(file, manifest([m]), fresh());
    expect(crypto.mock.calls.at(-1)![0]).toBe("SHA-512");
    expect(crypto.mock.calls.at(-1)![1]).toBe(result.pieces[0]!.bytes);
    expect(result.pieces[0]!.bytes.buffer.byteLength).toBe(size);
    for (const [calls, length] of [[source.mock.calls, size], [slice.mock.calls, file.size]] as const) {
      let offset = 0;
      for (const [start, end] of calls) {
        expect(start).toBe(offset);
        expect(end! - start!).toBeLessThanOrEqual(1024 * 1024);
        offset = end!;
      }
      expect(offset).toBe(length);
    }
  });

  it("aborts immediately before use, during a pending slice or during hashing, with no further work", async () => {
    const file = saved(await encode());
    const plan = manifest([mod(1), mod(2), mod(3)]);
    const abort = { name: "AbortError", message: expect.not.stringMatching(/secret/) };
    const stopped = new AbortController();
    stopped.abort("secret");
    const slice = vi.spyOn(file, "slice");
    await expect(readCheckpoint(file, plan, stopped.signal)).rejects.toMatchObject(abort);
    await expect(writeCheckpoint(version, [plan.mods], 0, [piece(1)], stopped.signal)).rejects.toMatchObject(abort);
    expect(slice).not.toHaveBeenCalled();
    slice.mockReturnValue(Object.assign(new Blob([new Uint8Array(HEADER)]), { arrayBuffer: () => new Promise<ArrayBuffer>(() => {}) }));
    const reader = new AbortController();
    const pending = readCheckpoint(file, plan, reader.signal);
    reader.abort("secret");
    await expect(pending).rejects.toMatchObject(abort);
    expect(slice).toHaveBeenCalledOnce();

    const writer = new AbortController();
    let started!: () => void;
    const hashing = new Promise<void>(resolve => { started = resolve; });
    const hash = vi.spyOn(webcrypto.subtle, "digest").mockImplementation(() => {
      started();
      return new Promise<ArrayBuffer>(() => {});
    });
    const output = writeCheckpoint(version, [plan.mods], 0, [piece(1), piece(2)], writer.signal);
    await hashing;
    writer.abort("secret");
    await expect(output).rejects.toMatchObject(abort);
    expect(hash).toHaveBeenCalledOnce();
  });
});

describe("portable split progress", () => {
  const big = mod(7, 4 * 1024 * 1024 + 1);
  const middle = Math.floor(big.size / 2);
  const isolated = { ...piece(7, "abcXYZ", tag), tailBytes: 3 };
  it("uses v2 only when a gap remains, preserving ordinary v1 rows in a mixed batch", async () => {
    const v1 = await raw(await write([[big]], 0, [piece(7, "abc", tag)]));
    expect(v1.readUInt16LE(8)).toBe(1);
    const bytes = await raw(await write([[mod(1), big]], 0, [piece(1), isolated]));
    expect(bytes.readUInt16LE(8)).toBe(2);
    expect(bytes.readUInt32LE(row(1) + 12)).toBe(7);
    expect(bytes.toString("ascii", bytes.length - 6)).toBe("abcXYZ");
    expect(bytes.includes("private-etag")).toBe(false);
    const restored = await read(bytes, [mod(1), big]);
    expect(restored.pieces[0]!.tailBytes).toBeUndefined();
    expect(restored.pieces[1]).toMatchObject({ project: big.project, tagHash: tag, tailBytes: 3 });
    expect(Buffer.from(restored.pieces[1]!.bytes).toString()).toBe("abcXYZ");
  });

  it("accepts a tail with no prefix but rejects tagless data, crossing the midpoint or unsupported flags", async () => {
    const input = [{ ...isolated, tailBytes: 6 }];
    const bytes = await raw(await write([[big]], 0, input));
    expect((await read(bytes, [big])).pieces[0]!.tailBytes).toBe(6);
    for (const tailBytes of [-1, 7, 0.5, NaN, Infinity, 2 ** 32]) {
      await expect(write([[big]], 0, [{ ...isolated, tailBytes }])).rejects.toMatchObject({ code: "FORMAT" });
    }
    await expect(write([[big]], 0, [{ ...isolated, tagHash: null }])).rejects.toMatchObject({ code: "FORMAT" });
    await expect(write([[mod(7)]], 0, [isolated])).rejects.toMatchObject({ code: "FORMAT" });
    const blob = new Blob([new Uint8Array(middle + 2)]);
    await expect(write([[big]], 0, [{ ...isolated, blob, tailBytes: 2 }])).rejects.toMatchObject({ code: "FORMAT" });
    await expect(write([[big]], 0, [{ ...isolated, blob, tailBytes: middle + 2 }])).rejects.toMatchObject({ code: "FORMAT" });
    for (const flag of [1, 2, 4, 15, 0xffffffff]) {
      const modified = Buffer.from(bytes);
      modified.writeUInt32LE(flag, row(0) + 12);
      await expect(read(reseal(modified), [big])).rejects.toMatchObject({ code: "FORMAT" });
    }
    const wrongVersion = Buffer.from(bytes);
    wrongVersion.writeUInt16LE(1, 8);
    await expect(read(reseal(wrongVersion), [big])).rejects.toMatchObject({ code: "FORMAT" });
    bytes[bytes.length - 1] = 5;
    await expect(read(bytes, [big])).rejects.toMatchObject({ code: "INTEGRITY" });
  });
});
