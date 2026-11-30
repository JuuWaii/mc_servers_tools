import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { writeCoreArtifact } from "../../../backend/sources/core-write.mjs";
import { CoreReceiptStore } from "../../../backend/runtime/core-receipts.js";

async function setup({ state = "stopped" } = {}) {
  const root = await mkdtemp(join(tmpdir(), "mc-core-write-"));
  const cachePath = join(root, "cache-blob");
  await writeFile(cachePath, "NEW-CORE");
  await mkdir(join(root, "server"), { recursive: true });
  await writeFile(join(root, "server", "server.jar"), "OLD-CORE");
  await writeFile(join(root, ".mc-core.json"), JSON.stringify({ source: "old", artifactSha256: "old" }));
  const calls = [];
  const receiptCalls = [];
  const services = {
    instanceService: { getOrThrow: () => ({ id: "i", core: "vanilla", state, isolation: { rootDir: root } }) },
    instanceLocks: { withLock: async (id, opts, fn) => { calls.push({ id, opts }); return fn({ ownerToken: "token-1" }); } },
    coreReceipts: {
      commitCoreInstall: async (input) => { receiptCalls.push(input); return { receiptId: "r1", status: "active" }; },
    },
  };
  const args = {
    instanceId: "i", root, services, source: "mojang",
    resolved: { gameVersion: "26.3", loader: {}, javaMajor: 21, capabilities: null },
    artifact: { fileName: "server.jar", hashes: { sha256: "a".repeat(64) } },
    downloaded: { cachePath, sha256: "a".repeat(64), size: 8, finalUrl: "https://piston-data.mojang.com/server.jar" },
    beginCommit: () => { calls.push({ beginCommit: true }); },
  };
  return { root, services, args, calls, receiptCalls };
}

test("successful core write holds core-write lock and keeps prebackup", async () => {
  const { root, args, calls, receiptCalls } = await setup();
  try {
    const meta = await writeCoreArtifact(args);
    assert.equal(calls[0].opts.purpose, "core-write");
    assert.equal(await readFile(join(root, "server", "server.jar"), "utf8"), "NEW-CORE");
    const disk = JSON.parse(await readFile(join(root, ".mc-core.json"), "utf8"));
    assert.equal(disk.artifactSha256, "a".repeat(64));
    assert.equal(meta.source, "mojang");
    assert.equal(calls.some((c) => c.beginCommit), true);
    assert.equal(receiptCalls.length, 1);
    assert.equal(receiptCalls[0].lockToken, "token-1");
    assert.equal(receiptCalls[0].artifactPathRelative, "server/server.jar");
    const backups = await readdir(join(root, ".mc-backups", "core"), { recursive: true });
    assert.ok(backups.some((p) => p.endsWith("server.jar")));
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("beginCommit CANCELLED before publication leaves no backup/jar/meta change", async () => {
  const { root, args, receiptCalls } = await setup();
  try {
    args.beginCommit = () => { throw Object.assign(new Error("canceled"), { code: "CANCELLED" }); };
    await assert.rejects(writeCoreArtifact(args), (e) => e.code === "CANCELLED");
    assert.equal(await readFile(join(root, "server", "server.jar"), "utf8"), "OLD-CORE");
    assert.equal(JSON.parse(await readFile(join(root, ".mc-core.json"), "utf8")).source, "old");
    await assert.rejects(import("node:fs/promises").then(({ stat }) => stat(join(root, ".mc-backups"))));
    assert.equal(receiptCalls.length, 0);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("receipt failure restores old jar+old meta and creates no new active receipt", async () => {
  const { root, args, receiptCalls } = await setup();
  try {
    args.services.coreReceipts.commitCoreInstall = async (input) => {
      receiptCalls.push(input);
      throw Object.assign(new Error("receipt db failure"), { code: "CORE_RECEIPT_LOCK_PROOF_MISSING" });
    };
    await assert.rejects(writeCoreArtifact(args), (e) => e.code === "CORE_RECEIPT_LOCK_PROOF_MISSING");
    assert.equal(await readFile(join(root, "server", "server.jar"), "utf8"), "OLD-CORE");
    assert.equal(JSON.parse(await readFile(join(root, ".mc-core.json"), "utf8")).source, "old");
    assert.equal(receiptCalls.length, 1);
    const backups = await readdir(join(root, ".mc-backups", "core"), { recursive: true }).catch(() => []);
    assert.equal(backups.filter((p) => p.endsWith("server.jar")).length, 0);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("real CoreReceiptStore commits an active receipt after the pair publishes", async () => {
  const { root, args } = await setup();
  const db = new DatabaseSync(":memory:");
  try {
    db.exec(`CREATE TABLE instance_core_receipt (
      id TEXT PRIMARY KEY, instance_id TEXT, receipt_version INTEGER, provider TEXT,
      instance_core TEXT, game_version TEXT, artifact_sha256 TEXT, artifact_sha1 TEXT,
      artifact_size INTEGER, artifact_path_relative TEXT, artifact_source_url TEXT,
      installer_version TEXT, install_operation_id TEXT, launch_flags_json TEXT,
      status TEXT, migration_id TEXT, created_at_ms INTEGER, superseded_at_ms INTEGER)`);
    const store = new CoreReceiptStore({ db, locks: { assertOwned: () => {} }, installerVersion: "test" });
    args.services.coreReceipts = store;
    args.source = "mojang";
    args.downloaded.finalUrl = "https://piston-data.mojang.com/server.jar";
    const meta = await writeCoreArtifact(args);
    assert.equal(meta.artifactSha256, "a".repeat(64));
    const active = store.getActive("i");
    assert.ok(active);
    assert.equal(active.artifactSha256, "a".repeat(64));
    assert.equal(active.status, "active");
  } finally {
    db.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("real-ish InstanceService view core object maps to canonical receipt string", async () => {
  const { root, args, receiptCalls } = await setup();
  try {
    args.services.instanceService.getOrThrow = () => ({
      id: "i", core: { type: "vanilla", version: null }, state: "stopped",
      isolation: { rootDir: root },
    });
    await writeCoreArtifact(args);
    assert.equal(receiptCalls.length, 1);
    assert.equal(receiptCalls[0].instanceCore, "vanilla");
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("lock acquisition failure leaves old jar and meta untouched", async () => {
  const { root, args } = await setup();
  try {
    args.services.instanceLocks.withLock = async () => {
      throw Object.assign(new Error("busy"), { code: "INSTANCE_BUSY" });
    };
    await assert.rejects(writeCoreArtifact(args), (e) => e.code === "INSTANCE_BUSY");
    assert.equal(await readFile(join(root, "server", "server.jar"), "utf8"), "OLD-CORE");
    assert.equal(JSON.parse(await readFile(join(root, ".mc-core.json"), "utf8")).source, "old");
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("meta write failure restores old jar, keeps old meta, and removes temp files", async () => {
  const { root, args } = await setup();
  try {
    args.writeMetaImpl = async () => {
      throw Object.assign(new Error("disk full"), { code: "ENOSPC" });
    };
    await assert.rejects(writeCoreArtifact(args), (e) => e.code === "ENOSPC");
    assert.equal(await readFile(join(root, "server", "server.jar"), "utf8"), "OLD-CORE");
    assert.equal(JSON.parse(await readFile(join(root, ".mc-core.json"), "utf8")).source, "old");
    const leftovers = (await readdir(join(root, "server"))).filter((n) => n.includes("partial"));
    assert.deepEqual(leftovers, []);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("late root fsync failure keeps the new jar+meta pair and reports warning", async () => {
  const { root, args } = await setup();
  try {
    let calls = 0;
    args.fsyncDirImpl = async () => {
      calls += 1;
      if (calls === 2) throw Object.assign(new Error("late fsync failed"), { code: "DIR_FSYNC_FAILED" });
    };
    args.commitWarning = () => { throw new Error("SSE publish failed"); };
    const meta = await writeCoreArtifact(args);
    assert.equal(meta.durabilityWarning.code, "DIR_FSYNC_FAILED");
    assert.equal(meta.durabilityWarning.dispatchFailed, true);
    assert.equal(await readFile(join(root, "server", "server.jar"), "utf8"), "NEW-CORE");
    const disk = JSON.parse(await readFile(join(root, ".mc-core.json"), "utf8"));
    assert.equal(disk.artifactSha256, "a".repeat(64));
    // Late warning is operation-safe progress only; never rewrite committed meta.
    assert.equal(disk.durabilityWarning, undefined);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("receipt rollback I/O failure preserves last-known-good backup with safe recovery code", async () => {
  const { root, args } = await setup();
  try {
    args.services.coreReceipts.commitCoreInstall = async () => {
      throw Object.assign(new Error("receipt failed"), { code: "CORE_RECEIPT_REQUIRED" });
    };
    args.restoreCopyImpl = async () => {
      throw Object.assign(new Error("restore I/O failed"), { code: "EIO" });
    };
    const err = await writeCoreArtifact(args).catch((e) => e);
    assert.equal(err.code, "CORE_RECEIPT_REQUIRED");
    assert.equal(err.pairInconsistent, true);
    assert.equal(err.recovery.code, "CORE_RECOVERY_BACKUP_PRESERVED");
    assert.equal(err.recovery.backupPreserved, true);
    assert.equal(JSON.stringify(err.recovery).includes(root), false);
    const backups = await readdir(join(root, ".mc-backups", "core"), { recursive: true });
    assert.ok(backups.some((p) => p.endsWith("server.jar")));
    assert.ok(backups.some((p) => p.endsWith(".mc-core.json")));
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("first directory fsync failure restores old jar and old meta", async () => {
  const { root, args } = await setup();
  try {
    args.fsyncDirImpl = async () => {
      throw Object.assign(new Error("first fsync failed"), { code: "DIR_FSYNC_FAILED" });
    };
    await assert.rejects(writeCoreArtifact(args), (e) => e.code === "DIR_FSYNC_FAILED");
    assert.equal(await readFile(join(root, "server", "server.jar"), "utf8"), "OLD-CORE");
    assert.equal(JSON.parse(await readFile(join(root, ".mc-core.json"), "utf8")).source, "old");
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("symlinked server directory is rejected without writing outside root", async () => {
  const { root, args } = await setup();
  const outside = await mkdtemp(join(tmpdir(), "mc-core-outside-"));
  try {
    await rm(join(root, "server"), { recursive: true, force: true });
    await symlink(outside, join(root, "server"));
    await assert.rejects(writeCoreArtifact(args), (e) => e.code === "INSTANCE_PATH_SYMLINK");
    assert.deepEqual(await readdir(outside), []);
  } finally {
    await rm(outside, { recursive: true, force: true });
    await rm(root, { recursive: true, force: true });
  }
});

test("symlinked core jar is rejected without touching the target", async () => {
  const { root, args } = await setup();
  const outsideFile = join(root, "outside-jar");
  try {
    await writeFile(outsideFile, "OUTSIDE");
    await rm(join(root, "server", "server.jar"));
    await symlink(outsideFile, join(root, "server", "server.jar"));
    await assert.rejects(writeCoreArtifact(args), (e) => e.code === "INSTANCE_PATH_SYMLINK");
    assert.equal(await readFile(outsideFile, "utf8"), "OUTSIDE");
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("symlinked .mc-backups is rejected before creating backup outside root", async () => {
  const { root, args } = await setup();
  const outside = await mkdtemp(join(tmpdir(), "mc-core-backup-outside-"));
  try {
    await symlink(outside, join(root, ".mc-backups"));
    await assert.rejects(writeCoreArtifact(args), (e) => e.code === "INSTANCE_PATH_SYMLINK");
    assert.deepEqual(await readdir(outside), []);
  } finally {
    await rm(outside, { recursive: true, force: true });
    await rm(root, { recursive: true, force: true });
  }
});

test("authoritative root change inside lock is rejected", async () => {
  const { root, args } = await setup();
  const other = await mkdtemp(join(tmpdir(), "mc-core-other-"));
  try {
    args.services.instanceService.getOrThrow = () => ({ id: "i", state: "stopped", isolation: { rootDir: other } });
    await assert.rejects(writeCoreArtifact(args), (e) => e.code === "INSTANCE_ROOT_CHANGED");
    assert.equal(await readFile(join(root, "server", "server.jar"), "utf8"), "OLD-CORE");
  } finally {
    await rm(other, { recursive: true, force: true });
    await rm(root, { recursive: true, force: true });
  }
});

test("running recheck inside lock rejects without writing", async () => {
  const { root, args } = await setup({ state: "running" });
  try {
    await assert.rejects(writeCoreArtifact(args), (e) => e.code === "INSTANCE_RUNNING");
    assert.equal(await readFile(join(root, "server", "server.jar"), "utf8"), "OLD-CORE");
  } finally { await rm(root, { recursive: true, force: true }); }
});
