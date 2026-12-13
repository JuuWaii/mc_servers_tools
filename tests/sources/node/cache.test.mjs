import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile, chmod } from "node:fs/promises";
import fs from "node:fs";
import fsPromises from "node:fs/promises";
import { createDownloadManagement } from "../../../backend/sources/download-management.mjs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
  copyArtifactTo,
  hashFile,
  readMetadata,
  removeCached,
  storeArtifact,
  verifyCached,
} from "../../../backend/sources/cache.mjs";

async function makeArtifact(dir, body) {
  const tmp = join(dir, "incoming.tmp");
  await writeFile(tmp, body);
  const sha256 = createHash("sha256").update(body).digest("hex");
  return { tmp, sha256, size: Buffer.byteLength(body) };
}

async function cleanup(dir, root, sha256) {
  if (sha256) await removeCached(root, sha256).catch(() => {});
  await rm(dir, { recursive: true, force: true });
}

// macOS can require write permission on a directory being renamed even
// when the source and destination have the same parent. Exercise this on
// hosts that normally accept the old read-only rename as well.
async function withRenameRule(rule, run) {
  const original = fsPromises.rename;
  try {
    fsPromises.rename = async (from, to) => {
      if ((await stat(from)).isDirectory()) await rule(from, to);
      return original(from, to);
    };
    syncBuiltinESMExports();
    await run();
  } finally {
    fsPromises.rename = original;
    syncBuiltinESMExports();
  }
}

test("first publication works when the OS refuses to rename read-only directories", async () => {
  const dir = await mkdtemp(join(tmpdir(), "mc-cache-"));
  const root = join(dir, "cache");
  const made = await makeArtifact(dir, "fresh bits");
  let tested = false;
  try {
    await withRenameRule(async from => {
      tested = true;
      for (const file of ["meta.json", "blob"]) {
        assert.equal((await stat(join(from, file))).mode & 0o222, 0);
      }
      if (!((await stat(from)).mode & 0o200)) throw Object.assign(new Error("denied"), { code: "EACCES" });
    }, async () => {
      await storeArtifact({ root, tmpPath: made.tmp, sha256: made.sha256, size: made.size });
    });
    assert.ok(tested);
    assert.equal((await stat(join(root, made.sha256))).mode & 0o777, 0o555);
    assert.deepEqual(await readdir(root), [made.sha256]);
    await verifyCached(root, made.sha256, { size: made.size });
  } finally {
    await cleanup(dir, root, made.sha256);
  }
});

test("a denied publish with no verified winner reports the original error and cleans the stage", async () => {
  const dir = await mkdtemp(join(tmpdir(), "mc-cache-"));
  const root = join(dir, "cache");
  const made = await makeArtifact(dir, "unpublished");
  const denied = Object.assign(new Error("denied"), { code: "EACCES" });
  try {
    await withRenameRule(async () => { throw denied; }, async () => {
      await assert.rejects(
        storeArtifact({ root, tmpPath: made.tmp, sha256: made.sha256, size: made.size }),
        err => err === denied,
      );
    });
    assert.deepEqual(await readdir(root), []);
  } finally {
    await cleanup(dir, root, made.sha256);
  }
});

test("retiring a read-only core cache is reversible through rename and audit failures", async () => {
  const dir = await fsPromises.realpath(await mkdtemp(join(tmpdir(), "mc-cache-")));
  const root = join(dir, "cache", "artifacts");
  const made = await makeArtifact(dir, "example core");
  const key = "b".repeat(64);
  const ref = { kind: "core-cache", id: key };
  const session = { scopes: ["admin", "read", "operate"], instanceIds: null, actor: "local" };
  let mode = "rename";
  const service = createDownloadManagement({
    dataDir: dir,
    db: { prepare: () => ({ get: () => null }) },
    operations: { hasUnsettledWork: () => false },
    audit: { append() { if (mode === "audit") throw new Error("audit failed"); } },
  });
  const original = fs.renameSync;
  const directory = join(root, made.sha256);
  try {
    await storeArtifact({ root, tmpPath: made.tmp, sha256: made.sha256, size: made.size });
    const index = join(dir, "cache", "core-library");
    await mkdir(index);
    await writeFile(join(index, key + ".json"), JSON.stringify({
      key, sha256: made.sha256, size: made.size, fileName: "server.jar", downloadedAtMs: Date.now(),
      source: "mojang", gameVersion: "1.21.4", build: "1.21.4",
    }));
    const entry = await service.get(ref, session);
    const remove = () => service.removeCache(ref, { confirm: true, expectedRevision: entry.cacheRemoval.revision }, session);
    fs.renameSync = (from, to) => {
      assert.ok(fs.statSync(from).mode & 0o200);
      assert.equal(fs.statSync(join(from, "blob")).mode & 0o222, 0);
      if (mode === "rename") throw new Error("rename denied");
      return original(from, to);
    };
    await assert.rejects(remove(), /rename denied/);
    assert.equal((await stat(directory)).mode & 0o777, 0o555);
    mode = "audit";
    await assert.rejects(remove(), /audit failed/);
    assert.equal((await stat(directory)).mode & 0o777, 0o555);
    await verifyCached(root, made.sha256);
    mode = "success";
    assert.deepEqual(await remove(), { removed: true, cleanupPending: false });
    assert.deepEqual(await readdir(root), []);
  } finally {
    fs.renameSync = original;
    await cleanup(dir, root, made.sha256);
  }
});

test("cache stores read-only content-addressed artifacts", async () => {
  const dir = await mkdtemp(join(tmpdir(), "mc-cache-"));
  const root = join(dir, "cache", "artifacts");
  let sha256;
  try {
    const body = "artifact-body";
    const made = await makeArtifact(dir, body);
    sha256 = made.sha256;
    const stored = await storeArtifact({
      root, tmpPath: made.tmp, sha256, size: made.size,
      metadata: { source: "mojang", license: "EULA" },
    });
    assert.equal(await readFile(stored.path, "utf8"), body);
    assert.equal((await stat(join(root, sha256))).mode & 0o777, 0o555);
    assert.equal((await stat(stored.path)).mode & 0o777, 0o444);
    const meta = await readMetadata(root, sha256);
    assert.equal(meta.source, "mojang");
    const verified = await verifyCached(root, sha256, { size: made.size });
    assert.equal(verified.sha256, sha256);
  } finally {
    await cleanup(dir, root, sha256);
  }
});

test("storeArtifact is idempotent for an existing sha256", async () => {
  const dir = await mkdtemp(join(tmpdir(), "mc-cache-"));
  const root = join(dir, "cache", "artifacts");
  let sha256;
  try {
    const body = "same-bytes";
    const first = await makeArtifact(dir, body);
    sha256 = first.sha256;
    const a = await storeArtifact({ root, tmpPath: first.tmp, sha256, size: first.size });
    const second = await makeArtifact(dir, body);
    const b = await storeArtifact({ root, tmpPath: second.tmp, sha256, size: second.size });
    assert.equal(a.path, b.path);
    assert.equal(await readFile(b.path, "utf8"), body);
    await assert.rejects(stat(second.tmp));
    await assert.rejects(stat(join(root, sha256, "meta.json.partial")));
  } finally {
    await cleanup(dir, root, sha256);
  }
});

test("concurrent downloads publish one complete immutable cache object", async () => {
  const dir = await mkdtemp(join(tmpdir(), "mc-cache-"));
  const root = join(dir, "cache", "artifacts");
  let sha256;
  try {
    const body = "concurrent downloads of the same jar";
    const other = join(dir, "other");
    await mkdir(other);
    const [first, second] = await Promise.all([makeArtifact(dir, body), makeArtifact(other, body)]);
    sha256 = first.sha256;
    const stored = await Promise.all([first, second].map(({ tmp, size }, index) =>
      storeArtifact({ root, tmpPath: tmp, sha256, size, metadata: { attempt: index } })));
    assert.equal(stored[0].path, stored[1].path);
    assert.deepEqual(stored[0].metadata, stored[1].metadata);
    assert.deepEqual(await readMetadata(root, sha256), stored[0].metadata);
    assert.equal(await readFile(stored[0].path, "utf8"), body);
    assert.deepEqual(await readdir(root), [sha256]);
  } finally {
    await cleanup(dir, root, sha256);
  }
});

test("cache rejects tampered or writable objects", async () => {
  const dir = await mkdtemp(join(tmpdir(), "mc-cache-"));
  const root = join(dir, "cache", "artifacts");
  let sha256;
  try {
    const made = await makeArtifact(dir, "tamper-me");
    sha256 = made.sha256;
    const stored = await storeArtifact({ root, tmpPath: made.tmp, sha256, size: made.size });
    await chmod(stored.path, 0o644);
    await assert.rejects(verifyCached(root, sha256, { size: made.size }), /writable/);
    await writeFile(stored.path, "corrupted");
    await chmod(stored.path, 0o444);
    await assert.rejects(verifyCached(root, sha256, { size: made.size }), /cache hash/);
  } finally {
    await cleanup(dir, root, sha256);
  }
});

test("copyArtifactTo makes an independent copy, not a hardlink", async () => {
  const dir = await mkdtemp(join(tmpdir(), "mc-cache-"));
  const root = join(dir, "cache", "artifacts");
  let sha256;
  try {
    const made = await makeArtifact(dir, "shared-immutable");
    sha256 = made.sha256;
    const stored = await storeArtifact({ root, tmpPath: made.tmp, sha256, size: made.size });
    const a = join(dir, "instances", "A", "server.jar");
    const b = join(dir, "instances", "B", "server.jar");
    await copyArtifactTo(root, sha256, a);
    await copyArtifactTo(root, sha256, b);
    assert.notEqual((await stat(a)).ino, (await stat(stored.path)).ino);
    assert.notEqual((await stat(a)).ino, (await stat(b)).ino);
    const beforeB = await hashFile(b);
    const beforeCache = await hashFile(stored.path);
    await writeFile(a, "A changed");
    assert.equal(await hashFile(b), beforeB);
    assert.equal(await hashFile(stored.path), beforeCache);
  } finally {
    await cleanup(dir, root, sha256);
  }
});

test("removeCached only removes when explicitly requested", async () => {
  const dir = await mkdtemp(join(tmpdir(), "mc-cache-"));
  const root = join(dir, "cache", "artifacts");
  try {
    const made = await makeArtifact(dir, "prune-me");
    await storeArtifact({ root, tmpPath: made.tmp, sha256: made.sha256, size: made.size });
    await removeCached(root, made.sha256);
    await assert.rejects(stat(join(root, made.sha256)));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
