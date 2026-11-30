import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { openDatabase } from "../../../backend/db/database.js";
import { AuditRepository, InstanceRepository } from "../../../backend/db/repositories.js";
import { EventBus } from "../../../backend/server/events.js";
import { InstanceService } from "../../../backend/runtime/instance-service.js";
import { InstanceLocks } from "../../../backend/runtime/instance-locks.js";
import { importCommitResultProjection, OperationService } from "../../../backend/runtime/operations.js";
import { commitImport } from "../../../backend/imports/commit.mjs";
import { inspectDirectory } from "../../../backend/imports/directory.mjs";
import { putPlan } from "../../../backend/imports/plans.mjs";
import { runOperation } from "../../../backend/sources/operations.mjs";
import { SessionStore } from "../../../backend/auth/sessions.js";

const UUID = "01a20140-f906-7068-b425-6387149aecdb";
const ROOT = new URL("../../../", import.meta.url).pathname;

test("R83 import.commit projection exposes only exact instanceId", () => {
  const op = { kind: "import.commit", state: "succeeded", result: { ok: true, instanceId: UUID, rootDir: "/secret/root", journalPath: "/secret/j.json", eula: { value: "true" }, warnings: [{ path: "/x" }] } };
  assert.deepEqual(importCommitResultProjection(op), { instanceId: UUID });
  const other = { ...op, kind: "components.install" };
  assert.equal(importCommitResultProjection(other), null);
  const noId = { ...op, result: { instanceId: "not-a-uuid", rootDir: "/secret" } };
  assert.equal(importCommitResultProjection(noId), null);
  const nonTerminal = { ...op, state: "running" };
  assert.equal(importCommitResultProjection(nonTerminal), null);
});

test("R83 actual successful small directory import exposes sanitized result and polling view", async () => {
  const root = await mkdtemp(join(tmpdir(), "mc-r83-import-"));
  let db;
  try {
    const dataDir = join(root, "data"); await mkdir(dataDir, { recursive: true, mode: 0o700 });
    await mkdir(join(dataDir, "instances"), { recursive: true, mode: 0o700 });
    await mkdir(join(dataDir, "imports", "small-pack"), { recursive: true, mode: 0o700 });
    await writeFile(join(dataDir, "imports", "small-pack", "server.properties"), "server-ip=127.0.0.1\nserver-port=36543\nonline-mode=false\n");
    db = openDatabase(join(dataDir, "data", "mc001.sqlite"), join(ROOT, "backend", "db", "migrations"));
    const bus = new EventBus({ bufferSize: 100 });
    const events = [];
    bus.subscribe((e) => { if (e.topic === "operation.progress") events.push(e); });
    const instances = new InstanceRepository(db); const audit = new AuditRepository(db);
    const instanceService = new InstanceService({ instances, audit, bus, dataDir });
    const instanceLocks = new InstanceLocks({ db, ownerPid: process.pid, bootId: "r83" });
    const operations = new OperationService({ db, bus, audit });
    const services = { instances, audit, instanceService, instanceLocks, operations };
    const plan = putPlan(await inspectDirectory(join(dataDir, "imports", "small-pack")));
    const op = runOperation({ services, kind: "import.commit", run: async (ctx) => commitImport({
      plan, services, confirmed: true, name: "r83-small", mcVersion: "1.21.4", core: "vanilla",
      signal:ctx.signal, beginCommit: () => {
        ctx.beginCommit();
        assert.throws(()=>operations.cancel(op.id),(e)=>e.code==='OPERATION_COMMITTING');
      }, onProgress: () => {},
    }) });
    await operations.whenSettled(op.id);
    const view = operations.get(op.id);
    assert.equal(view.state, "succeeded");
    assert.equal(view.kind, "import.commit");
    assert.deepEqual(view.result, { instanceId: view.result.instanceId });
    assert.match(view.result.instanceId, /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i);
    assert.equal(JSON.stringify(view).includes(dataDir), false);
    assert.equal(JSON.stringify(view).includes("rootDir"), false);
    assert.equal(JSON.stringify(view).includes("/secret"), false);
    assert.equal(JSON.stringify(view).includes("journal"), false);
    assert.equal(JSON.stringify(view).includes("warnings"), false);
    const rootDir = join(dataDir, "instances", view.result.instanceId);
    assert.equal((await stat(join(rootDir, "server.properties"))).isFile(), true);
    assert.match(await readFile(join(rootDir, "server.properties"), "utf8"), /^online-mode=false$/m);
    assert.equal(await readFile(join(rootDir, "eula.txt"), "utf8"), "eula=false\n");
    const meta = JSON.parse(await readFile(join(rootDir, ".mc-import.json"), "utf8"));
    assert.equal(meta.eula.found, false);
    const successEvents = events.filter((e) => e.data?.state === "succeeded");
    assert.equal(successEvents.length, 1);
    assert.deepEqual(successEvents[0].data.result, { instanceId: view.result.instanceId });
    assert.equal(JSON.stringify(successEvents[0]).includes(dataDir), false);
    const failed = operations.create({kind:'import.commit'});
    operations.start(failed,()=>{throw Object.assign(new Error(`unsafe root ${dataDir}/private`),{code:'INSTANCE_ROOT_EXISTS'});});
    await operations.whenSettled(failed.id);
    const publicFailure=operations.get(failed.id);
    assert.equal(publicFailure.error.code,'INSTANCE_ROOT_EXISTS');
    assert.ok(!JSON.stringify(publicFailure).includes(dataDir));
    const failureEvent=events.find(e=>e.data?.operationId===failed.id&&e.data?.state==='failed');
    assert.ok(failureEvent&&!JSON.stringify(failureEvent).includes(dataDir));
  } finally {
    if (db) db.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("R83 admin poll returns sanitized result; operate-only poll is forbidden", async () => {
  const root = await mkdtemp(join(tmpdir(), "mc-r83-poll-"));
  let db, app;
  try {
    const dataDir = join(root, "data"); await mkdir(join(dataDir, "data"), { recursive: true, mode: 0o700 });
    await mkdir(join(dataDir, "instances"), { recursive: true, mode: 0o700 });
    db = openDatabase(join(dataDir, "data", "mc001.sqlite"), join(ROOT, "backend", "db", "migrations"));
    const bus = new EventBus({ bufferSize: 50 }); const audit = new AuditRepository(db);
    const operations = new OperationService({ db, bus, audit });
    const op = operations.create({ kind: "import.commit" });
    operations.start(op, async () => ({ ok: true, instanceId: "01a20140-f906-7068-b425-6387149aecdb", rootDir: "/secret/root", journalPath: "/secret/j", warnings: [{ path: "/x" }] }));
    await operations.whenSettled(op.id);
    const adminToken = "a".repeat(64); const operateToken = "b".repeat(64);
    const tokenStore = new SessionStore({ db, staticToken: [
      { token: adminToken, scopes: ["admin", "operate", "read"] },
      { token: operateToken, scopes: ["operate", "read"] },
    ] });
    const [{ createApp }] = await Promise.all([import("../../../backend/server/app.js")]);
    app = createApp({ config: { dataDir, port: 0, host: "127.0.0.1", token: adminToken, limits: { maxBodyBytes: 1024 * 1024, eventBufferSize: 50 } },
      bus, services: { operations, audit }, tokenStore, logger: { error() {}, log() {} } });
    await new Promise((resolve) => app.server.listen(0, "127.0.0.1", resolve));
    const base = `http://127.0.0.1:${app.server.address().port}/api/v1/operations/${op.id}`;
    const denied = await fetch(base, { headers: { authorization: `Bearer ${operateToken}` } });
    assert.equal(denied.status, 403);
    const allowed = await fetch(base, { headers: { authorization: `Bearer ${adminToken}` } });
    assert.equal(allowed.status, 200);
    const body = await allowed.json();
    assert.deepEqual(body.operation.result, { instanceId: "01a20140-f906-7068-b425-6387149aecdb" });
    assert.equal(JSON.stringify(body).includes("/secret"), false);
    assert.equal(JSON.stringify(body).includes("rootDir"), false);
    assert.equal(JSON.stringify(body).includes("warnings"), false);
  } finally {
    if (app?.server?.listening) await new Promise((resolve) => app.server.close(resolve));
    if (db) db.close();
    await rm(root, { recursive: true, force: true });
  }
});
