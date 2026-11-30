import assert from "node:assert/strict";
import { mkdir, mkdtemp, symlink, link, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { handle } from "../../../backend/imports/routes.mjs";

function fakeRes() {
  const out = { status: 0, body: "" };
  return { out, writeHead(status) { out.status = status; }, end(text) { out.body = text ?? ""; } };
}
async function getInbox(config, session, search = "") {
  const res = fakeRes();
  const handled = await handle({ req: { method: "GET" }, res, url: new URL(`http://127.0.0.1/api/v1/imports/inbox${search}`),
    session, parts: ["api", "v1", "imports", "inbox"], config, services: {} });
  return { handled, status: res.out.status, json: res.out.body ? JSON.parse(res.out.body) : null };
}
async function base(t) {
  const dataDir = await mkdtemp(join(await (await import("node:fs/promises")).realpath(tmpdir()), "mc-r82-inbox-"));
  t.after(() => rm(dataDir, { recursive: true, force: true }));
  await mkdir(join(dataDir, "imports"), { recursive: true, mode: 0o700 });
  await mkdir(join(dataDir, "instances", ".staging"), { recursive: true, mode: 0o700 });
  await writeFile(join(dataDir, "instances", ".staging", "staged.mrpack"), "x");
  await writeFile(join(dataDir, "outside.mrpack"), "outside");
  return dataDir;
}

test("R82 inbox lists only bounded literal safe names from exact imports root", async (t) => {
  const dataDir = await base(t);
  const root = join(dataDir, "imports");
  await writeFile(join(root, "a.mrpack"), "a");
  await mkdir(join(root, "folder-pack"), { recursive: true });
  await symlink(join(dataDir, "outside.mrpack"), join(root, "symlinked.mrpack"));
  const peer = join(root, "peer.mrpack"); await writeFile(peer, "peer"); await link(peer, join(root, "hardlinked.mrpack"));
  await writeFile(join(root, "normal.mrpack"), "normal");
  await writeFile(join(root, ".partial"), "temp");
  await writeFile(join(root, "b.tmp"), "temp");
  const unicodeName = "包".repeat(121) + ".mrpack";
  await writeFile(join(root, unicodeName), "u");
  await writeFile(join(root, "包".repeat(122) + ".mrpack"), "too-long");
  const result = await getInbox({ dataDir }, { scopes: ["operate"] });
  assert.equal(result.status, 200);
  assert.deepEqual(result.json.items, ["a.mrpack", "folder-pack", "normal.mrpack", unicodeName].sort((a, b) => a.localeCompare(b)));
  assert.equal(result.json.count, 4);
  assert.equal(result.json.truncated, false);
  assert.equal(result.json.scanned, 10);
  assert.equal(result.json.scanLimit, 1024);
  assert.ok(result.json.skippedUnsafe >= 3);
  assert.equal(result.json.readOnly, true);
  assert.equal(result.json.root, "imports");
  for (const name of result.json.items) { assert.equal(name.includes("/"), false); assert.equal(name.includes("\\"), false); }
  assert.equal(JSON.stringify(result.json).includes(dataDir), false);
  assert.equal((await getInbox({ dataDir }, { scopes: ["operate"] }, "?path=../outside.mrpack")).json.items.includes("outside.mrpack"), false);
});

test("R82 inbox requires operate scope, not read-only", async (t) => {
  const dataDir = await base(t);
  await writeFile(join(dataDir, "imports", "pack.mrpack"), "x");
  const read = await getInbox({ dataDir }, { scopes: ["read"] });
  assert.equal(read.status, 403);
  assert.equal(read.json.error.code, "FORBIDDEN");
  const operate = await getInbox({ dataDir }, { scopes: ["operate"] });
  assert.equal(operate.status, 200);
});

test("R82 inbox root symlink fails closed and empty/missing inbox is empty", async (t) => {
  const dataDir = await base(t);
  const root = join(dataDir, "imports");
  const other = join(dataDir, "other"); await mkdir(other); await writeFile(join(other, "secret.mrpack"), "x");
  await rm(root, { recursive: true, force: true }); await symlink(other, root);
  const unsafe = await getInbox({ dataDir }, { scopes: ["operate"] });
  assert.equal(unsafe.status, 409);
  assert.equal(unsafe.json.error.code, "INBOX_UNSAFE");
  const emptyDir = await mkdtemp(join(await (await import("node:fs/promises")).realpath(tmpdir()), "mc-r82-empty-"));
  await mkdir(join(emptyDir, "imports"), { recursive: true });
  try {
    assert.deepEqual(await getInbox({ dataDir: emptyDir }, { scopes: ["operate"] }), { handled: true, status: 200, json: { items: [], count: 0, truncated: false, skippedUnsafe: 0, scanned: 0, scanLimit: 1024, readOnly: true, root: "imports" } });
  } finally { await rm(emptyDir, { recursive: true, force: true }); }
});

test("R82 inbox bounds entry count and name length", async (t) => {
  const dataDir = await base(t);
  const root = join(dataDir, "imports");
  for (let i = 0; i < 205; i++) await writeFile(join(root, `pack-${String(i).padStart(3, "0")}.mrpack`), "x");
  const result = await getInbox({ dataDir }, { scopes: ["operate"] });
  assert.equal(result.status, 200);
  assert.equal(result.json.count, 200);
  assert.equal(result.json.items.length, 200);
  assert.equal(result.json.truncated, true);
  assert.equal(result.json.items.some((n) => n.includes("/")), false);
  assert.equal(result.json.items.some((n) => !/^[\p{L}\p{N}_. -]{1,128}$/u.test(n)), false);
});

test("R82 scan is capped at 1024 and validates the shared Unicode name length", async (t) => {
  const dataDir = await base(t);
  const root = join(dataDir, "imports");
  for (let i = 0; i < 1025; i++) await writeFile(join(root, `s-${String(i).padStart(4, "0")}.mrpack`), "x");
  const result = await getInbox({ dataDir }, { scopes: ["operate"] });
  assert.equal(result.status, 200);
  assert.equal(result.json.scanned, 1024);
  assert.equal(result.json.count, 200);
  assert.equal(result.json.truncated, true);
  assert.equal(result.json.scanLimit, 1024);
});

test("R82 shared validator accepts 128 Unicode chars and rejects 129/path/dot names", async () => {
  const { isValidInboxName } = await import("../../../backend/imports/inbox.mjs");
  assert.equal(isValidInboxName("包".repeat(121) + ".mrpack"), true);
  assert.equal(isValidInboxName("包".repeat(122) + ".mrpack"), false);
  assert.equal(isValidInboxName("a/b.mrpack"), false);
  assert.equal(isValidInboxName(".."), false);
  assert.equal(isValidInboxName(""), false);
});
