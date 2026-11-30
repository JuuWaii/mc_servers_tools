import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { handle as sourcesHandle } from "../../../backend/sources/routes.mjs";

const admin = { actor: "test", scopes: ["read", "operate", "admin"], instanceIds: null };

function fakeReq(body) {
  return {
    method: "POST",
    async *[Symbol.asyncIterator]() { yield Buffer.from(JSON.stringify(body)); },
  };
}
function fakeRes() {
  const out = { status: 0, body: "" };
  return { out, writeHead(status) { out.status = status; }, end(text) { out.body = text ?? ""; } };
}
async function call({ instance, services, dataDir, body = { source: "mojang", gameVersion: "26.3" } }) {
  const res = fakeRes();
  const handled = await sourcesHandle({
    req: fakeReq(body),
    res,
    url: new URL("http://127.0.0.1/api/v1/instances/i/core"),
    session: admin,
    parts: ["api", "v1", "instances", "i", "core"],
    config: { dataDir },
    services: {
      instanceService: { getOrThrow: () => instance },
      ...services,
    },
  });
  return { handled, ...res.out, json: res.out.body ? JSON.parse(res.out.body) : null };
}

test("core POST fails closed 503 when instanceLocks is unavailable", async () => {
  const dir = await mkdtemp(join(tmpdir(), "mc-core-lock-"));
  try {
    const r = await call({
      instance: { id: "i", state: "stopped", isolation: { rootDir: dir } }, dataDir: dir, services: {},
    });
    assert.equal(r.status, 503);
    assert.equal(r.json.error.code, "LOCK_UNAVAILABLE");
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("core POST rejects running instance with INSTANCE_RUNNING", async () => {
  const dir = await mkdtemp(join(tmpdir(), "mc-core-lock-"));
  try {
    const r = await call({
      instance: { id: "i", state: "running", isolation: { rootDir: dir } }, dataDir: dir,
      services: { instanceLocks: {
        inspect: () => null,
        acquire: async () => { throw new Error("must not acquire"); },
        release: async () => {},
        withLock: async () => { throw new Error("must not lock"); },
      } },
    });
    assert.equal(r.status, 409);
    assert.equal(r.json.error.code, "INSTANCE_RUNNING");
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("core POST lets a stale inspect row reach the authoritative CAS and continues", async () => {
  const dir = await mkdtemp(join(tmpdir(), "mc-core-lock-"));
  try {
    let released = false;
    const r = await call({
      instance: { id: "i", state: "stopped", isolation: { rootDir: dir } }, dataDir: dir,
      body: { source: "unsupported-source", gameVersion: "26.3" },
      services: {
        instanceLocks: {
          inspect: () => ({ purpose: "start", owner_pid: 999999, operation_id: "stale" }),
          acquire: async () => ({ release: async () => { released = true; } }),
          release: async () => {},
          withLock: async () => { throw new Error("must not reach operation"); },
        },
      },
    });
    // Preflight passed; unsupported source is rejected before any Operation/network.
    assert.equal(r.status, 400);
    assert.equal(r.json.error.code, "CORE_SOURCE_UNSUPPORTED");
    assert.equal(released, true);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("core POST rejects an active start/storage holder with INSTANCE_BUSY details", async () => {
  const dir = await mkdtemp(join(tmpdir(), "mc-core-lock-"));
  try {
    const r = await call({
      instance: { id: "i", state: "stopped", isolation: { rootDir: dir } }, dataDir: dir,
      services: {
        instanceLocks: {
          inspect: () => ({ purpose: "start", owner_pid: 1234, operation_id: "op-start" }),
          acquire: async () => {
            throw Object.assign(new Error("busy"), {
              code: "INSTANCE_BUSY",
              details: { holderPurpose: "start", holderPid: 1234, holderOperationId: "op-start" },
            });
          },
          release: async () => {},
          withLock: async () => { throw new Error("must not lock"); },
        },
      },
    });
    assert.equal(r.status, 409);
    assert.equal(r.json.error.code, "INSTANCE_BUSY");
    assert.equal(r.json.error.detail.holderPurpose, "start");
    assert.equal(r.json.error.detail.holderPid, 1234);
  } finally { await rm(dir, { recursive: true, force: true }); }
});
