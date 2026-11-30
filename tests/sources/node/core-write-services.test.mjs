import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { openDatabase } from "../../../backend/db/database.js";
import { writeCoreArtifact } from "../../../backend/sources/core-write.mjs";
import { InstanceLocks } from "../../../backend/runtime/instance-locks.js";
import { CoreReceiptStore } from "../../../backend/runtime/core-receipts.js";
import { OperationService } from "../../../backend/runtime/operations.js";
import { InstanceService } from "../../../backend/runtime/instance-service.js";

const migrations = fileURLToPath(new URL("../../../backend/db/migrations/", import.meta.url));

function createDb(root) {
  const db = openDatabase(join(root, "fixture.sqlite"), migrations);
  db.prepare(`INSERT INTO instance (id,name,mc_version,core,root_dir,state,created_at_ms,updated_at_ms)
    VALUES ('i','svc','1.21.4','vanilla',?,'stopped',1,1)`).run(root);
  return db;
}

test("actual OperationService + InstanceLocks + CoreReceiptStore commit path", async () => {
  const root = await mkdtemp(join(tmpdir(), "mc-core-svc-"));
  const db = createDb(root);
  try {
    await mkdir(join(root, "server"), { recursive: true });
    await writeFile(join(root, "server", "server.jar"), "OLD");
    await writeFile(join(root, ".mc-core.json"), JSON.stringify({ source: "old" }));
    const cache = join(root, "cache-blob");
    await writeFile(cache, "NEW");
    const sha = "c".repeat(64);

    const locks = new InstanceLocks({ db, ownerPid: process.pid, staleGraceMs: 1, leaseMs: 5000 });
    const receipts = new CoreReceiptStore({ db, locks, installerVersion: "test" });
    const operations = new OperationService({ db, bus: { publish() {} }, audit: { append() {} } });
    const raw = {
      id: "i", name: "svc", mcVersion: "1.21.4", core: "vanilla", rootDir: root,
      state: "stopped", deletedAtMs: null, port: null, coreVersion: null,
      loader: null, loaderVersion: null, createdAtMs: Date.now(), updatedAtMs: Date.now(),
    };
    const instanceService = new InstanceService({
      instances: { get: () => raw, db: null },
      audit: { append() {} }, bus: { publish() {} }, dataDir: root,
    });
    // Production-shaped: real InstanceService.getOrThrow returns core as an object.
    const view = instanceService.getOrThrow("i");
    assert.equal(typeof view.core, "object");
    assert.equal(view.core.type, "vanilla");
    const services = { instanceLocks: locks, coreReceipts: receipts, instanceService };
    const op = operations.create({ kind: "core.install", instanceId: "i" });
    operations.start(op, async (ctx) => writeCoreArtifact({
      instanceId: "i", root, services, source: "mojang",
      resolved: { gameVersion: "1.21.4", loader: {}, javaMajor: 21, capabilities: null },
      artifact: { fileName: "server.jar", hashes: { sha256: sha } },
      downloaded: { cachePath: cache, sha256: sha, size: 3, finalUrl: "https://piston-data.mojang.com/server.jar" },
      operationId: op.id, signal: ctx.signal,
      beginCommit: ctx.beginCommit, commitWarning: ctx.commitWarning,
    }));
    await op.done;
    assert.equal(op.state, "succeeded");
    assert.equal(operations.get(op.id).state, "succeeded");
    assert.equal(await readFile(join(root, "server", "server.jar"), "utf8"), "NEW");
    const receipt = receipts.getActive("i");
    assert.ok(receipt);
    assert.equal(receipt.artifactSha256, sha);
    assert.equal(receipt.installOperationId, op.id);
    assert.throws(() => operations.cancel(op.id), (e) => e.code === "OPERATION_COMMITTING");
  } finally {
    db.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("actual OperationService cancellation before beginCommit writes nothing", async () => {
  const root = await mkdtemp(join(tmpdir(), "mc-core-svc-cancel-"));
  const db = createDb(root);
  try {
    await mkdir(join(root, "server"), { recursive: true });
    await writeFile(join(root, "server", "server.jar"), "OLD");
    await writeFile(join(root, ".mc-core.json"), JSON.stringify({ source: "old" }));
    const cache = join(root, "cache-blob");
    await writeFile(cache, "NEW");
    const sha = "d".repeat(64);
    const locks = new InstanceLocks({ db, ownerPid: process.pid, staleGraceMs: 1, leaseMs: 5000 });
    const receipts = new CoreReceiptStore({ db, locks, installerVersion: "test" });
    const operations = new OperationService({ db, bus: { publish() {} }, audit: { append() {} } });
    const raw = {
      id: "i", name: "svc", mcVersion: "1.21.4", core: "vanilla", rootDir: root,
      state: "stopped", deletedAtMs: null, port: null, coreVersion: null,
      loader: null, loaderVersion: null, createdAtMs: Date.now(), updatedAtMs: Date.now(),
    };
    const instanceService = new InstanceService({
      instances: { get: () => raw, db: null },
      audit: { append() {} }, bus: { publish() {} }, dataDir: root,
    });
    const view = instanceService.getOrThrow("i");
    assert.equal(typeof view.core, "object");
    assert.equal(view.core.type, "vanilla");
    const services = { instanceLocks: locks, coreReceipts: receipts, instanceService };
    const op = operations.create({ kind: "core.install", instanceId: "i" });
    operations.start(op, async (ctx) => writeCoreArtifact({
      instanceId: "i", root, services, source: "mojang",
      resolved: { gameVersion: "1.21.4", loader: {}, javaMajor: 21, capabilities: null },
      artifact: { fileName: "server.jar", hashes: { sha256: sha } },
      downloaded: { cachePath: cache, sha256: sha, size: 3, finalUrl: "https://piston-data.mojang.com/server.jar" },
      operationId: op.id, signal: ctx.signal,
      beginCommit: ctx.beginCommit, commitWarning: ctx.commitWarning,
    }));
    operations.cancel(op.id);
    await op.done;
    assert.equal(op.state, "cancelled");
    assert.equal(receipts.getActive("i"), null);
    assert.equal(await readFile(join(root, "server", "server.jar"), "utf8"), "OLD");
    assert.equal(JSON.parse(await readFile(join(root, ".mc-core.json"), "utf8")).source, "old");
    await assert.rejects(import("node:fs/promises").then(({ stat }) => stat(join(root, ".mc-backups"))));
  } finally {
    db.close();
    await rm(root, { recursive: true, force: true });
  }
});
