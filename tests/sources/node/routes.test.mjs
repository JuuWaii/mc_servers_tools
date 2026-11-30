import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, copyFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

import { handle as sourcesHandle } from "../../../backend/sources/routes.mjs";
import { handle as importsHandle } from "../../../backend/imports/routes.mjs";

const ROOT = fileURLToPath(new URL("../../../", import.meta.url));
const FIXTURES = join(ROOT, ".local", "sources", "test-work", "fixtures-node-routes");

execFileSync("python3", [
  join(ROOT, "tests", "sources", "fixtures", "make_fixtures.py"),
  "--out", FIXTURES,
], { stdio: "ignore" });

function fakeReq(method, body) {
  const payload = body === undefined ? [] : [Buffer.from(JSON.stringify(body))];
  return {
    method,
    async *[Symbol.asyncIterator]() {
      yield* payload;
    },
  };
}

function fakeRes() {
  const out = { status: 0, headers: {}, body: "" };
  return {
    out,
    writeHead(status, headers) {
      out.status = status;
      out.headers = headers;
    },
    end(text) {
      out.body = text ?? "";
    },
  };
}

async function call(handler, { method, parts, body, session, config }) {
  const res = fakeRes();
  const handled = await handler({
    req: fakeReq(method, body),
    res,
    url: new URL("http://127.0.0.1/api/v1/" + parts.slice(2).join("/")),
    session,
    parts: ["api", "v1", ...parts],
    services: {},
    config: config || {},
    bus: { publish() {} },
  });
  return { handled, ...res.out, json: res.out.body ? JSON.parse(res.out.body) : null };
}

const admin = { actor: "test", scopes: ["read", "operate", "admin"], instanceIds: null };
const reader = { actor: "test", scopes: ["read"], instanceIds: null };
const operator = { actor: "test", scopes: ["operate"], instanceIds: ["i1"] };

test("sources list is authenticated and read-only", async () => {
  const ok = await call(sourcesHandle, { method: "GET", parts: ["sources"], session: admin });
  assert.equal(ok.handled, true);
  assert.equal(ok.status, 200);
  assert.ok(ok.json.sources.some((s) => s.id === "mojang"));
  assert.ok(!ok.json.sources.some((s) => s.id === "curseforge"));

  const denied = await call(sourcesHandle, { method: "GET", parts: ["sources"], session: operator });
  assert.equal(denied.status, 403);
});

test("sources resolve rejects unknown/disabled sources without network", async () => {
  const bad = await call(sourcesHandle, {
    method: "POST", parts: ["sources", "resolve"], session: admin,
    body: { source: "not-a-source" },
  });
  assert.equal(bad.status, 400);
  const cf = await call(sourcesHandle, {
    method: "POST", parts: ["sources", "resolve"], session: admin,
    body: { source: "curseforge" },
  });
  assert.equal(cf.status, 409);
});

test("shared core library rejects scoped access and requires explicit confirmation", async () => {
  const parts = ["sources", "core-library"];
  const scoped = { ...admin, instanceIds: ["i1"] };
  for (const target of [parts, [...parts, "builds"]]) {
    assert.equal((await call(sourcesHandle, { method: "GET", parts: target, session: scoped })).status, 403);
    assert.equal((await call(sourcesHandle, { method: "GET", parts: target, session: reader })).status, 403);
  }
  const dataDir = await mkdtemp(join(tmpdir(), "mc-core-library-route-"));
  try {
    const check = await call(sourcesHandle, { method: "POST", parts, session: admin, config: { dataDir }, body: {} });
    assert.equal(check.status, 400);
    assert.equal(check.json.error.code, "CORE_LIBRARY_CONFIRM_REQUIRED");
    const noOperate = { ...admin, scopes: ["admin", "read"] };
    assert.equal((await call(sourcesHandle, { method: "POST", parts, session: noOperate, config: { dataDir } })).status, 403);
  } finally {
    await rm(dataDir, { recursive: true, force: true });
  }
});

test("imports inspect only reads the data/imports inbox", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "mc-imports-route-"));
  try {
    await mkdir(join(dataDir, "imports"), { recursive: true });
    await copyFile(join(FIXTURES, "valid.mrpack"), join(dataDir, "imports", "valid.mrpack"));
    const ok = await call(importsHandle, {
      method: "POST", parts: ["imports", "inspect"], session: admin,
      config: { dataDir }, body: { path: join(dataDir, "imports", "valid.mrpack") },
    });
    assert.equal(ok.handled, true);
    assert.equal(ok.status, 200);
    assert.equal(ok.json.plan.files.length, 1);
    assert.equal(ok.json.plan.status, "ready-for-confirmation");

    const denied = await call(importsHandle, {
      method: "POST", parts: ["imports", "inspect"], session: admin,
      config: { dataDir }, body: { path: "/etc/passwd" },
    });
    assert.equal(denied.status, 403);

    const commit = await call(importsHandle, {
      method: "POST", parts: ["imports", "commit"], session: admin,
      config: { dataDir }, body: {},
    });
    assert.equal(commit.status, 400);
    assert.equal(commit.json.meta, false);
  } finally {
    await rm(dataDir, { recursive: true, force: true });
  }
});
