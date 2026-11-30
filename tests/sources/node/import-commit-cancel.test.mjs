import assert from "node:assert/strict";
import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { openDatabase } from "../../../backend/db/database.js";
import { AuditRepository, InstanceRepository } from "../../../backend/db/repositories.js";
import { EventBus } from "../../../backend/server/events.js";
import { InstanceService } from "../../../backend/runtime/instance-service.js";
import { OperationService } from "../../../backend/runtime/operations.js";
import { commitImport } from "../../../backend/imports/commit.mjs";
import { inspectDirectory } from "../../../backend/imports/directory.mjs";
import { putPlan } from "../../../backend/imports/plans.mjs";

const ROOT = new URL("../../../", import.meta.url).pathname;

async function fixture(t) {
  const base = await mkdtemp(join(tmpdir(), "mc-r83-cancel-"));
  t.after(() => rm(base, { recursive: true, force: true }));
  const dataDir = join(base, "data");
  await mkdir(join(dataDir, "instances"), { recursive: true, mode: 0o700 });
  await mkdir(join(dataDir, "imports", "pack"), { recursive: true, mode: 0o700 });
  await writeFile(join(dataDir, "imports", "pack", "server.properties"), "server-ip=127.0.0.1\n");
  const db = openDatabase(join(dataDir, "data", "mc001.sqlite"), join(ROOT, "backend", "db", "migrations"));
  const bus = new EventBus({ bufferSize: 50 });
  const instances = new InstanceRepository(db); const audit = new AuditRepository(db);
  const instanceService = new InstanceService({ instances, audit, bus, dataDir });
  const operations = new OperationService({ db, bus, audit });
  const plan = putPlan(await inspectDirectory(join(dataDir, "imports", "pack")));
  return { base, dataDir, db, bus, instances, audit, instanceService, operations, plan, services: { instances, audit, instanceService, operations } };
}

test("R83 cancelled before beginCommit creates no instance and leaves pending state untouched", async (t) => {
  const f = await fixture(t);
  try {
    const before = f.db.prepare("SELECT count(*) AS n FROM instance").get().n;
    await assert.rejects(
      () => commitImport({ plan: f.plan, services: f.services, confirmed: true, mcVersion: "1.21.4", core: "vanilla",
        beginCommit: () => { throw Object.assign(new Error("cancelled before create"), { code: "CANCELLED" }); } }),
      (e) => e.code === "CANCELLED"
    );
    assert.equal(f.db.prepare("SELECT count(*) AS n FROM instance").get().n, before);
    assert.deepEqual(await readdir(join(f.dataDir, "instances")), []);
  } finally { f.db.close(); }
});

test("R83 cancel is rejected after beginCommit and no instance is created", async (t) => {
  const f = await fixture(t);
  try {
    const op = f.operations.create({ kind: "import.commit" });
    f.operations.start(op, async (ctx) => {
      ctx.beginCommit();
      await new Promise((resolve) => setImmediate(resolve));
      return { ok: true, instanceId: "01a20140-f906-7068-b425-6387149aecdb" };
    });
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(f.operations.get(op.id).state, "running");
    assert.equal(f.operations.get(op.id).cancellable, false);
    assert.throws(() => f.operations.cancel(op.id), (e) => e.code === "OPERATION_COMMITTING");
    await f.operations.whenSettled(op.id);
    assert.equal(f.operations.get(op.id).state, "succeeded");
    assert.equal(f.db.prepare("SELECT count(*) AS n FROM instance").get().n, 0);
  } finally { f.db.close(); }
});
