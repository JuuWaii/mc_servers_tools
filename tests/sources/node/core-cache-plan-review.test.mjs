import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { evaluateVerifiedCachePlan } from "../e2e/core-cache-plan-review.mjs";

const ARTIFACT = Buffer.from("synthetic immutable core cache object\n");
const SHA = createHash("sha256").update(ARTIFACT).digest("hex");
const SHA1 = createHash("sha1").update(ARTIFACT).digest("hex");
const SIZE = ARTIFACT.length;
const PINS = {
  schemaVersion: 1, catalogId: "core-cache-pins-v1",
  pins: [{ source: "mojang", gameVersion: "1.20.4", artifactSha256: SHA, artifactSha1: SHA1, size: SIZE,
    url: `https://artifacts.example.invalid/v1/objects/${SHA1}/server.jar` }],
};
async function setup({ metaUrl = PINS.pins[0].url, writable = false, meta = true } = {}) {
  const root = await mkdtemp(join(tmpdir(), "mc-core-cache-"));
  const dir = join(root, SHA); await mkdir(dir, { recursive: true });
  await writeFile(join(dir, "blob"), ARTIFACT, { mode: writable ? 0o644 : 0o444 });
  if (meta) await writeFile(join(dir, "meta.json"), JSON.stringify({
    sha256: SHA, size: SIZE, immutable: true, source: "mojang", url: metaUrl, hashes: { sha1: SHA1 },
  }));
  return root;
}
async function tree(root) {
  const out = [];
  for (const f of (await readdir(root, { recursive: true })).sort()) {
    const p = join(root, f); const st = await import("node:fs/promises").then(({ lstat }) => lstat(p));
    if (st.isFile()) out.push(`${f}:${createHash("sha256").update(await readFile(p)).digest("hex")}:${st.mode}`);
  }
  return out.join("\n");
}
test("verified read-only cache plan hit makes no writes", async () => {
  const root = await setup();
  try {
    const before = await tree(root);
    const r = await evaluateVerifiedCachePlan({ cacheRoot: root, pins: PINS, source: "mojang", gameVersion: "1.20.4" });
    assert.equal(r.cacheHit, true); assert.equal(r.install, false); assert.equal(r.readOnly, true);
    assert.equal(r.plan.artifact.sha256, SHA); assert.equal(r.plan.installReady, false);
    assert.equal(await tree(root), before);
  } finally { await rm(root, { recursive: true, force: true }); }
});
test("unpinned source/version has no authoritative plan", async () => {
  const root = await setup();
  try {
    await assert.rejects(evaluateVerifiedCachePlan({ cacheRoot: root, pins: PINS, source: "mojang", gameVersion: "1.21.4" }),
      (e) => e.code === "NO_AUTHORITATIVE_PIN");
  } finally { await rm(root, { recursive: true, force: true }); }
});
test("metadata URL drift is rejected", async () => {
  const root = await setup({ metaUrl: "https://evil.invalid/server.jar" });
  try {
    await assert.rejects(evaluateVerifiedCachePlan({ cacheRoot: root, pins: PINS, source: "mojang", gameVersion: "1.20.4" }),
      (e) => e.code === "CACHE_META_MISMATCH");
  } finally { await rm(root, { recursive: true, force: true }); }
});
test("writable cache object is rejected", async () => {
  const root = await setup({ writable: true });
  try {
    await assert.rejects(evaluateVerifiedCachePlan({ cacheRoot: root, pins: PINS, source: "mojang", gameVersion: "1.20.4" }),
      (e) => e.code === "CACHE_WRITABLE");
  } finally { await rm(root, { recursive: true, force: true }); }
});
test("arbitrary request cachePath is rejected, not used", async () => {
  const root = await setup();
  try {
    await assert.rejects(evaluateVerifiedCachePlan({ cacheRoot: root, pins: PINS, source: "mojang", gameVersion: "1.20.4", request: { cachePath: "/tmp/anything" } }),
      (e) => e.code === "CACHE_PATH_NOT_ALLOWED");
  } finally { await rm(root, { recursive: true, force: true }); }
});
