import assert from "node:assert/strict";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { capacity, runOperation } from "../../../backend/sources/operations.mjs";
import { downloadVerified } from "../../../backend/sources/http.mjs";
import { assertDiskSpace } from "../../../backend/imports/zip.mjs";

function fakeOperations() {
  const ops = [];
  return {
    ops,
    create({ kind, instanceId }) {
      const op = { id: `p-${ops.length + 1}`, kind, instanceId, controller: new AbortController() };
      ops.push(op);
      return op;
    },
    start(op, run) {
      op.promise = Promise.resolve()
        .then(() => run({ signal: op.controller.signal, progress: () => {} }))
        .then(() => { op.state = "succeeded"; })
        .catch((e) => { op.state = "cancelled"; op.error = e; });
    },
  };
}

test("bounded worker rejects burst beyond active+queue", async () => {
  const services = { operations: fakeOperations() };
  const ops = [];
  for (let i = 0; i < 18; i++) {
    ops.push(runOperation({
      services, kind: "pressure",
      run: async () => { await new Promise((r) => setTimeout(r, 5)); return i; },
    }));
  }
  assert.throws(
    () => runOperation({ services, kind: "pressure", run: async () => null }),
    (e) => e.code === "OPERATION_QUEUE_FULL"
  );
  await Promise.all(ops.map((op) => op.promise));
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(capacity().active, 0);
  assert.equal(capacity().queued, 0);
  assert.equal(capacity().pending, 0);
  assert.equal(services.operations.ops.length, 18);
});

test("disk preflight rejects obviously insufficient space", async () => {
  const dir = await mkdtemp(join(tmpdir(), "mc-disk-"));
  try {
    await assert.rejects(
      assertDiskSpace(dir, 10 ** 15),
      (e) => e.code === "DISK_INSUFFICIENT"
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("cancel mid-download leaves no partial file", async () => {
  const dir = await mkdtemp(join(tmpdir(), "mc-cancel-"));
  try {
    const controller = new AbortController();
    const dest = join(dir, "big.part");
    const requestImpl = async () => ({
      status: 200,
      headers: { "content-length": String(64 * 1024 * 2) },
      stream: (async function* () {
        yield Buffer.alloc(64 * 1024);
        controller.abort();
        yield Buffer.alloc(64 * 1024);
      })(),
    });
    await assert.rejects(
      downloadVerified("https://piston-data.mojang.com/x.jar", {
        dest,
        allowedHosts: ["piston-data.mojang.com"],
        requestImpl,
        resolver: async () => [{ address: "93.184.216.34", family: 4 }],
        signal: controller.signal,
        hashes: { sha256: "0".repeat(64) },
      }),
      (e) => e.code === "CANCELED"
    );
    assert.deepEqual(await readdir(dir), []);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
