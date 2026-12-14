import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
  copyFileDurable, fsyncDir, fsyncTree,
} from "../../../backend/imports/durable.mjs";

test("copyFileDurable handles a short write and completes the chunk", async () => {
  const dir = await mkdtemp(join(tmpdir(), "mc-durable-"));
  try {
    const src = join(dir, "src.bin");
    const dst = join(dir, "dst.bin");
    const body = Buffer.alloc(4096);
    for (let i = 0; i < body.length; i++) body[i] = i % 251;
    await writeFile(src, body);
    let calls = 0;
    const res = await copyFileDurable(src, dst, {
      writeChunk: async (fh, buf, offset, length) => {
        calls += 1;
        return fh.write(buf, offset, calls === 1 ? 1 : length);
      },
    });
    assert.equal(res.size, body.length);
    assert.equal(res.sha256, createHash("sha256").update(body).digest("hex"));
    assert.equal((await stat(dst)).size, body.length);
    assert.deepEqual(await readFile(dst), body);
    assert.ok(calls > 1, "short write should require a second write call");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("cancelling while opening a private copy rejects cleanly and removes the destination", async t => {
  const dir = await mkdtemp(join(tmpdir(), "mc-durable-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const src = join(dir, "cache.bin");
  const dst = join(dir, "private.bin");
  await writeFile(src, "verified", { mode: 0o400 });
  const controller = new AbortController();
  const copying = copyFileDurable(src, dst, { signal: controller.signal });
  controller.abort(); // the asynchronous open has started but no stream exists
  await assert.rejects(copying, { name: "AbortError" });
  await assert.rejects(stat(dst), { code: "ENOENT" });
  assert.equal(await readFile(src, "utf8"), "verified");
});

test("copyFileDurable fails closed on zero write and removes destination", async () => {
  const dir = await mkdtemp(join(tmpdir(), "mc-durable-"));
  try {
    const src = join(dir, "src.bin");
    const dst = join(dir, "dst.bin");
    await writeFile(src, "0123456789");
    await assert.rejects(
      copyFileDurable(src, dst, { writeChunk: async () => ({ bytesWritten: 0 }) }),
      (e) => e.code === "SHORT_WRITE"
    );
    await assert.rejects(stat(dst));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("fsyncDir fails closed on unsupported fsync, or returns explicit marker when allowed", async () => {
  const dir = await mkdtemp(join(tmpdir(), "mc-durable-"));
  try {
    await assert.rejects(
      fsyncDir(dir, { syncImpl: async () => { throw Object.assign(new Error("unsupported"), { code: "EINVAL" }); } }),
      (e) => e.code === "DIR_FSYNC_UNSUPPORTED" && e.errno === "EINVAL"
    );
    const allowed = await fsyncDir(dir, {
      allowUnsupported: true,
      syncImpl: async () => { throw Object.assign(new Error("unsupported"), { code: "ENOTSUP" }); },
    });
    assert.deepEqual(allowed, { ok: false, code: "DIR_FSYNC_UNSUPPORTED", errno: "ENOTSUP" });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("fsyncTree propagates real fsyncDir unsupported error", async () => {
  const dir = await mkdtemp(join(tmpdir(), "mc-durable-"));
  try {
    await mkdir(join(dir, "sub"));
    await writeFile(join(dir, "sub", "f"), "data");
    await assert.rejects(
      fsyncTree(dir, {
        fsyncDirImpl: (d) => fsyncDir(d, {
          syncImpl: async () => { throw Object.assign(new Error("unsupported"), { code: "EINVAL" }); },
        }),
      }),
      (e) => e.code === "DIR_FSYNC_UNSUPPORTED"
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("fsyncTree succeeds for an ordinary tree", async () => {
  const dir = await mkdtemp(join(tmpdir(), "mc-durable-"));
  try {
    await mkdir(join(dir, "sub"));
    await writeFile(join(dir, "sub", "f"), "data");
    assert.deepEqual(await fsyncDir(dir), { ok: true });
    const res = await fsyncTree(dir);
    assert.equal(res.ok, true);
    assert.deepEqual(res.warnings, []);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
