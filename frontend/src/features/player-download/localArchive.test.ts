import { createHash, webcrypto } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
// @ts-expect-error The production exporter has no TypeScript declarations.
import { storedArchive } from "../../../../backend/runtime/client-pack/archive.js";
import { readLocalFile } from "../client-pack/compare";
import { createDownloadBatch, DownloadError, MAX_BATCH_BYTES } from "./engine";

const signal = () => new AbortController().signal;
const name = "mods/Project1-Version1.jar";
const bytes = Buffer.from("test");
const expected = (content = bytes) => ({
  project: "Project1", version: "Version1", title: "a.jar", client: "required" as const,
  size: content.length, sha512: createHash("sha512").update(content).digest("hex"),
});
const file = (data: Buffer) => new File([Uint8Array.from(data)], "private-name.zip");
const stored = (...names: string[]): Buffer => storedArchive(names.map(path => [path, bytes]));
const canonical = stored(name);
const local = 30 + name.length, central = 46 + name.length, end = 22;
const directory = local + bytes.length;
// Materialize the headers and at most one selected body. A request that
// touches any other body should fail the test, even for a one-GiB archive.
function virtualZip(sizes: number[], match = -1) {
  let cursor = 0;
  const localParts = new Map<number, Buffer>();
  const headers: Buffer[] = [];
  const reads: number[] = [];
  for (const [i, size] of sizes.entries()) {
    const code = String(i).padStart(7, "0");
    const sample = stored(i === match ? name : "mods/P" + code + "-V" + code + ".jar");
    for (const at of [18, 22, directory + 20, directory + 24]) sample.writeUInt32LE(size, at);
    sample.writeUInt32LE(cursor, directory + 42);
    localParts.set(cursor, sample.subarray(0, local));
    headers.push(sample.subarray(directory, directory + central));
    cursor += local;
    if (i === match) localParts.set(cursor, bytes);
    cursor += size;
  }
  const trailer = Buffer.from(canonical.subarray(-end));
  trailer.writeUInt16LE(sizes.length, 8);
  trailer.writeUInt16LE(sizes.length, 10);
  trailer.writeUInt32LE(headers.length * central, 12);
  trailer.writeUInt32LE(cursor, 16);
  localParts.set(cursor, Buffer.concat(headers));
  cursor += headers.length * central;
  localParts.set(cursor, trailer);
  const source = file(Buffer.alloc(0));
  Object.defineProperty(source, "size", { value: cursor + end });
  vi.spyOn(source, "slice").mockImplementation((start, stop) => {
    const buf = localParts.get(start!);
    if (!buf || start! + buf.length !== stop) throw new Error("unexpected read");
    if (buf === bytes) reads.push(start!);
    return new Blob([Uint8Array.from(buf)]);
  });
  return { source, reads };
}

const get = vi.fn();
beforeEach(() => {
  vi.stubGlobal("crypto", webcrypto);
  vi.stubGlobal("fetch", get);
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  expect(get).not.toHaveBeenCalled();
});

describe("strict stored mod ZIP layout", () => {
  it("rejects a single-byte change anywhere in either header, either path or the end record", async () => {
    const batch = createDownloadBatch([expected()]);
    for (let i = 0; i < canonical.length; i++) {
      if (i >= local && i < directory) continue;
      const changed = Buffer.from(canonical);
      changed[i] = changed[i]! ^ 1;
      await expect(batch.addLocal([file(changed)], signal()), "offset " + i).rejects.toThrow(/^请使用方屿/);
    }
    expect(batch.snapshot().verified).toBe(0);
  });

  it("rejects mirrored changes to methods, flags, dates, lengths, sizes and extras", async () => {
    const batch = createDownloadBatch([expected()]);
    for (const pos of [4, 6, 8, 10, 12, 18, 22, 26, 28]) {
      const changed = Buffer.from(canonical);
      changed[pos] = changed[directory + pos + 2] = changed[pos]! ^ 8;
      await expect(batch.addLocal([file(changed)], signal()), "field " + pos).rejects.toThrow(/^请使用方屿/);
    }
    const huge = Buffer.from(canonical);
    for (const pos of [18, 22, directory + 20, directory + 24]) huge.writeUInt32LE(0xffffffff, pos);
    await expect(batch.addLocal([file(huge)], signal())).rejects.toThrow(DownloadError);
  });

  it("rejects noncanonical paths and duplicate project, version or case-folded destination", async () => {
    const batch = createDownloadBatch([expected()]);
    for (const other of [name, "mods/project1-version1.jar", "mods/Project1-Version2.jar", "mods/Project2-Version1.jar",
      "mods/Project2-Version2.JAR", "mods/Project2-Version2.zip", "mods/Project2-Versi\u0000n2.jar",
      "mods/../ject2-Version2.jar", "mods\\Project2-Version2.jar", "MODS/Project2-Version2.jar",
      "mods/Project2-Version2.jar/", "private/name", "README.txt"]) {
      const result = batch.addLocal([file(stored(name, other))], signal());
      await expect(result).rejects.toThrow(/^请使用方屿/);
    }
    expect(batch.snapshot().verified).toBe(0);
  });

  it("rejects empty, truncated, concatenated, reordered or aliased entries and unclaimed bytes", async () => {
    const extra = Buffer.concat([canonical.subarray(0, directory), Buffer.from([0]), canonical.subarray(directory)]);
    extra.writeUInt32LE(directory + 1, extra.length - end + 16);
    const pair = stored(name, "mods/Project2-Version2.jar");
    const alias = Buffer.from(pair);
    alias.writeUInt32LE(0, directory * 2 + central + 42);
    const reordered = Buffer.from(pair);
    pair.copy(reordered, directory * 2, directory * 2 + central, pair.length - end);
    pair.copy(reordered, directory * 2 + central, directory * 2, directory * 2 + central);
    const batch = createDownloadBatch([expected()]);
    for (const bad of [stored(), storedArchive([[name, Buffer.alloc(0)]]), canonical.subarray(0, -1),
      Buffer.concat([canonical, canonical]), Buffer.concat([canonical, Buffer.of(0)]), extra, alias, reordered]) {
      await expect(batch.addLocal([file(bad)], signal())).rejects.toThrow(/^请使用方屿/);
    }
    expect(await batch.addLocal([file(canonical)], signal())).toEqual({ archive: true, added: 1, skipped: 0, bytes: 4 });
  });

  it("accepts 512 entries, rejects 513 and never reads unrelated bodies", async () => {
    const names = Array.from({ length: 513 }, (_, i) => {
      const code = String(i).padStart(7, "0");
      return "mods/P" + code + "-V" + code + ".jar";
    });
    const batch = createDownloadBatch([expected()]);
    await expect(batch.addLocal([file(stored(...names))], signal())).rejects.toThrow(DownloadError);
    const source = file(stored(...names.slice(0, 512)));
    const reads = vi.spyOn(source, "slice");
    expect(await batch.addLocal([source], signal())).toEqual({ archive: true, added: 0, skipped: 512, bytes: 0 });
    expect(reads).toHaveBeenCalledTimes(514);
    expect(reads.mock.calls.slice(2).every(([start, stop]) => stop! - start! === local)).toBe(true);
  });

  it("reuses a merged ZIP with a matching body far beyond the batch boundary", async () => {
    const { source, reads } = virtualZip([MAX_BATCH_BYTES, MAX_BATCH_BYTES, bytes.length], 2);
    const batch = createDownloadBatch([expected()]);
    await expect(batch.addLocal([source], signal())).resolves.toEqual({
      added: 1, bytes: bytes.length, skipped: 2, archive: true,
    });
    expect(reads).toEqual([2 * MAX_BATCH_BYTES + 3 * local]);
    const archive = await batch.zip(signal());
    expect(Buffer.from(await readLocalFile(archive, signal()))).toEqual(canonical);
  });

  it("allows one GiB across all ZIPs and rejects a single byte more without publishing a partial result", async () => {
    const seven = Array<number>(7).fill(MAX_BATCH_BYTES);
    const previous = virtualZip([bytes.length, ...seven], 0);
    const exact = virtualZip([MAX_BATCH_BYTES - bytes.length]);
    const extra = virtualZip([MAX_BATCH_BYTES - bytes.length + 1]);
    const batch = createDownloadBatch([expected()]);
    await expect(batch.addLocal([previous.source, extra.source], signal())).rejects.toThrow(/1 GiB/);
    expect(batch.snapshot().verified).toBe(0);
    await expect(batch.zip(signal())).rejects.toThrow(/还没有校验通过/);
    await expect(batch.addLocal([previous.source, exact.source], signal())).resolves.toMatchObject({ added: 1, skipped: 8 });
    expect(exact.reads).toEqual([]);
    expect(extra.reads).toEqual([]);
  });

  it("enforces each JAR limit even when small entries fit in the combined limit", async () => {
    const batch = createDownloadBatch([expected()]);
    for (const sizes of [[1, MAX_BATCH_BYTES + 1], [MAX_BATCH_BYTES + 1, 1], Array(9).fill(MAX_BATCH_BYTES)]) {
      const { source } = virtualZip(sizes);
      await expect(batch.addLocal([source], signal())).rejects.toThrow(/128 MiB/);
    }
  });

  it("bounds the exact body total independently of the maximum permitted header overhead", async () => {
    // Sparse unrelated entry. Supply only its three header regions, never a
    // 128 MiB allocation. The same absolute offsets must be checked on disk.
    for (const size of [MAX_BATCH_BYTES, MAX_BATCH_BYTES + 1, MAX_BATCH_BYTES + 512 * (local + central), 8 * MAX_BATCH_BYTES + 512 * (local + central)]) {
      const raw = Buffer.from(canonical);
      for (const at of [18, 22, directory + 20, directory + 24]) raw.writeUInt32LE(size, at);
      raw.writeUInt32LE(local + size, raw.length - end + 16);
      const source = file(raw);
      const slice = source.slice.bind(source);
      Object.defineProperty(source, "size", { value: local + size + central + end });
      const reads = vi.spyOn(source, "slice").mockImplementation((start, stop) => {
        const shift = start ? size - bytes.length : 0;
        return slice(start! - shift, stop! - shift);
      });
      const result = createDownloadBatch([expected()]).addLocal([source], signal());
      if (size === MAX_BATCH_BYTES) await expect(result).resolves.toMatchObject({ added: 0, skipped: 1 });
      else await expect(result).rejects.toThrow(/128 MiB/);
      expect(reads).toHaveBeenCalledTimes(size === MAX_BATCH_BYTES ? 3 : size < 8 * MAX_BATCH_BYTES ? 1 : 0);
    }
  });

  it("reads a matching body in bounded slices and keeps the private checked bytes", async () => {
    const block = 1024 ** 2;
    const body = Buffer.alloc(block + 7, 3);
    const original = storedArchive([[name, body]]);
    const source = file(original);
    const reads = vi.spyOn(source, "slice");
    const batch = createDownloadBatch([expected(body)]);
    expect(await batch.addLocal([source], signal())).toEqual({ added: 1, skipped: 0, bytes: body.length, archive: true });
    expect(reads.mock.calls.slice(3)).toEqual([[local, local + block], [local + block, local + body.length]]);
    reads.mockImplementation(() => { throw new Error("private source unavailable"); });
    const output = Buffer.from(await readLocalFile(await batch.zip(signal()), signal()));
    expect(output.equals(original)).toBe(true);
  });

  it("charges each inspected body once and rejects the next candidate before exceeding 256 MiB", { timeout: 15000 }, async () => {
    // Eight distinct selections share one backing archive. Each JAR occupies
    // one block, and only the first project matches the new manifest.
    const block = 1024 ** 2, data = Buffer.alloc(block);
    const mods = Array.from({ length: 33 }, (_, i) => {
      const code = String(i).padStart(7, "0");
      return { ...expected(i ? Buffer.of(i) : data), project: "P" + code, version: "V" + code, size: block };
    });
    const image: Buffer = storedArchive(mods.map(mod => ["mods/" + mod.project + "-" + mod.version + ".jar", data]));
    const reads = Array<number>(8).fill(0);
    const files = reads.map((_, i) => Object.defineProperties(file(Buffer.alloc(0)), {
      size: { value: image.length },
      slice: { value: (start: number, stop: number) => {
        if (stop - start !== block) return new Blob([Uint8Array.from(image.subarray(start, stop))]);
        reads[i] = reads[i]! + 1;
        // Reuse the identical block so the fixture need not hold 256 MiB.
        return { size: block, arrayBuffer: async () => data.buffer };
      } },
    }));
    const batch = createDownloadBatch(mods);
    const before = batch.snapshot();
    await expect(batch.addLocal(files, signal())).rejects.toThrow(/256 MiB/);
    // The first match skips seven later copies. Each SHA mismatch remains
    // eligible, but block 257 must not be read, even in the final archive.
    expect(reads).toEqual([33, 32, 32, 32, 32, 32, 32, 31]);
    expect(batch.snapshot()).toEqual(before);
  });
});
