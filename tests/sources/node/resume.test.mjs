import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, open, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { downloadVerified } from "../../../backend/sources/http.mjs";

const FULL = Buffer.from("0123456789");
const FULL_HASH = createHash("sha256").update(FULL).digest("hex");

test("byte-range resume continues a failed download and verifies full hash", async () => {
  const dir = await mkdtemp(join(tmpdir(), "mc-resume-"));
  try {
    const partialPath = join(dir, "partial.bin");
    const dest = join(dir, "final.bin");
    const base = {
      dest,
      allowedHosts: ["piston-data.mojang.com"],
      resolver: async () => [{ address: "93.184.216.34", family: 4 }],
      hashes: { sha256: FULL_HASH },
      size: FULL.length,
      partialPath,
      keepPartial: true,
    };
    let first = true;
    const requestImpl = async (_url, opts) => {
      if (first) {
        first = false;
        return {
          status: 200,
          headers: { "content-length": String(FULL.length) },
          stream: (async function* () {
            yield FULL.subarray(0, 5);
            throw Object.assign(new Error("reset"), { code: "NETWORK_ERROR" });
          })(),
        };
      }
      assert.equal(opts.headers.range, "bytes=5-");
      return {
        status: 206,
        headers: {
          "content-range": `bytes 5-${FULL.length - 1}/${FULL.length}`,
          "content-length": String(FULL.length - 5),
        },
        stream: (async function* () { yield FULL.subarray(5); })(),
      };
    };
    await assert.rejects(
      downloadVerified("https://piston-data.mojang.com/x.jar", { ...base, requestImpl }),
      (e) => e.code === "NETWORK_ERROR" && e.partialBytes === 5
    );
    assert.equal((await stat(partialPath)).size, 5);
    const result = await downloadVerified(
      "https://piston-data.mojang.com/x.jar",
      { ...base, requestImpl, resumeFrom: { path: partialPath, bytes: 5 } }
    );
    assert.equal(result.ok, true);
    assert.equal(result.resumedFrom, 5);
    assert.deepEqual(await readFile(dest), FULL);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

const BLOCK = 64 * 1024;
const prefix = Buffer.from(Array.from({ length: 2 * BLOCK + 37 }, (_, i) => i % 251));
const tail = Buffer.from("last bytes");
const whole = Buffer.concat([prefix, tail]);
const hashes = Object.fromEntries(["sha1", "sha256", "sha512", "md5"].map(name =>
  [name, createHash(name).update(whole).digest("hex")]));

async function resumeFixture(t, afterRead, beforeTail) {
  const dir = await mkdtemp(join(tmpdir(), "mc-prefix-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const partialPath = join(dir, "part");
  const dest = join(dir, "verified");
  await writeFile(partialPath, prefix);
  const controller = new AbortController();
  const probe = await open(partialPath, "r");
  const proto = Object.getPrototypeOf(probe);
  await probe.close();
  const read = proto.read;
  const reads = [];
  let tailStarted = false;
  // Interpose only in this test worker. Force a legal short read before
  // complete blocks and the non-aligned remainder, using the actual file.
  const observed = t.mock.method(proto, "read", async function (buf, offset, length, position) {
    assert.ok(length <= BLOCK && position + length <= prefix.length);
    const result = await read.call(this, buf, offset, position === 0 ? 13 : length, position);
    reads.push({ buf, position, handle: this, bytesRead: result.bytesRead });
    if (reads.length === 1) await afterRead?.(this, controller);
    return result;
  });
  const transfer = downloadVerified("https://piston-data.mojang.com/test.jar", {
    dest, partialPath, resumeFrom: { path: partialPath, bytes: prefix.length },
    hashes, size: whole.length, signal: controller.signal,
    allowedHosts: ["piston-data.mojang.com"],
    resolver: async () => [{ address: "93.184.216.34", family: 4 }],
    requestImpl: async (_url, { headers }) => {
      assert.equal(headers.range, "bytes=" + prefix.length + "-");
      return {
        status: 206,
        headers: { "content-range": "bytes " + prefix.length + "-" + (whole.length - 1) + "/" + whole.length },
        stream: (async function* () {
          tailStarted = true;
          await beforeTail?.(reads[0].handle);
          yield tail;
        })(),
      };
    },
  }).finally(() => observed.mock.restore());
  return { dir, dest, transfer, reads, tailStarted: () => tailStarted };
}

test("resume reuses one 64 KiB buffer and one handle across short reads and a partial final block", async t => {
  const { dir, transfer, reads, dest } = await resumeFixture(t);
  const result = await transfer;
  assert.equal(result.resumedFrom, prefix.length);
  assert.deepEqual(result.hashes, hashes);
  assert.deepEqual(reads.map(r => r.bytesRead), [13, BLOCK, BLOCK, 24]);
  assert.deepEqual(reads.map(r => r.position), [0, 13, 13 + BLOCK, 13 + BLOCK * 2]);
  assert.equal(reads[0].buf.length, BLOCK);
  assert.ok(reads.every(r => r.buf === reads[0].buf && r.handle === reads[0].handle));
  assert.deepEqual(await readFile(dest), whole);
  assert.deepEqual(await readdir(dir), ["verified"]);
});

for (const [name, action, code] of [
  ["truncation", fh => fh.truncate(13), "PARTIAL_INVALID"],
  ["growth", fh => fh.truncate(prefix.length + 1), "PARTIAL_INVALID"],
  ["abort during the first read", (_fh, controller) => controller.abort(), "CANCELED"],
]) {
  test("prefix " + name + " stops before consuming the response body and cleans staging", async t => {
    const { dir, transfer, reads, tailStarted } = await resumeFixture(t, action);
    await assert.rejects(transfer, { code });
    assert.equal(tailStarted(), false);
    assert.deepEqual(await readdir(dir), []);
    if (code === "CANCELED") assert.equal(reads.length, 1);
  });
}

test("a size change after prefix verification cannot publish a longer file with a valid logical hash", async t => {
  const { dir, transfer, tailStarted } = await resumeFixture(t, undefined, fh => fh.truncate(prefix.length + 1));
  await assert.rejects(transfer, { code: "PARTIAL_INVALID" });
  assert.equal(tailStarted(), true);
  assert.deepEqual(await readdir(dir), []);
});
