import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { openDatabase } from "../../../backend/db/database.js";
import { AuditRepository, InstanceRepository } from "../../../backend/db/repositories.js";
import { EventBus } from "../../../backend/server/events.js";
import { InstanceService } from "../../../backend/runtime/instance-service.js";
import { OperationService } from "../../../backend/runtime/operations.js";
import { inspectDirectory } from "../../../backend/imports/directory.mjs";
import { putPlan } from "../../../backend/imports/plans.mjs";
import { handle as importsHandle } from "../../../backend/imports/routes.mjs";

const ROOT = new URL("../../../", import.meta.url).pathname;
function fakeReq(body) { return { method: "POST", async *[Symbol.asyncIterator]() { yield Buffer.from(JSON.stringify(body)); } }; }
function fakeRes() { const out = { status: 0, body: "" }; return { out, writeHead(s) { out.status = s; }, end(b) { out.body = b ?? ""; } }; }

test("R83 route wires barrier, strips progress file paths, and never exposes paths", async (t) => {
  const base = await mkdtemp(join(tmpdir(), "mc-r83-route-"));
  let db;
  try {
    const dataDir = join(base, "data");
    await mkdir(join(dataDir, "instances"), { recursive: true, mode: 0o700 });
    await mkdir(join(dataDir, "imports", "pack"), { recursive: true, mode: 0o700 });
    await writeFile(join(dataDir, "imports", "pack", "server.properties"), "server-ip=127.0.0.1\n");
    db = openDatabase(join(dataDir, "data", "mc001.sqlite"), join(ROOT, "backend", "db", "migrations"));
    const bus = new EventBus({ bufferSize: 200 }); const audit = new AuditRepository(db);
    const instances = new InstanceRepository(db); const instanceService = new InstanceService({ instances, audit, bus, dataDir });
    const operations = new OperationService({ db, bus, audit });
    const events = []; bus.subscribe((e) => { if (e.topic === "operation.progress") events.push(e); });
    const plan = putPlan(await inspectDirectory(join(dataDir, "imports", "pack")));
    const res = fakeRes();
    await importsHandle({ req: fakeReq({ planId: plan.planId, confirm: true, name: "r83-route", mcVersion: "1.21.4", core: "vanilla" }),
      res, url: new URL("http://127.0.0.1/api/v1/imports"), session: { scopes: ["operate"] }, parts: ["api", "v1", "imports"],
      config: { dataDir }, services: { operations, instances, instanceService, audit } });
    assert.equal(res.out.status, 202);
    const accepted = JSON.parse(res.out.body);
    await operations.whenSettled(accepted.operation.id);
    const view = operations.get(accepted.operation.id);
    assert.equal(view.state, "succeeded");
    assert.equal(view.cancellable, false);
    assert.deepEqual(view.result, { instanceId: view.result.instanceId });
    assert.equal((await stat(join(dataDir, "instances", view.result.instanceId, "server.properties"))).isFile(), true);
    for (const event of events) {
      if (event.data?.progress) {
        assert.equal(Object.hasOwn(event.data.progress, "file"), false, JSON.stringify(event.data.progress));
        assert.equal(JSON.stringify(event.data.progress).includes(dataDir), false);
      }
    }
    assert.equal(JSON.stringify(events).includes("server.properties"), false);
    assert.equal(JSON.stringify(events).includes("imports/pack"), false);
  } finally {
    if (db) db.close();
    await rm(base, { recursive: true, force: true });
  }
});
