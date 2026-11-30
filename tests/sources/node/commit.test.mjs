import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

import { handle as importsHandle } from "../../../backend/imports/routes.mjs";
import { commitImport } from "../../../backend/imports/commit.mjs";

const ROOT = fileURLToPath(new URL("../../../", import.meta.url));
const FIXTURES = join(ROOT, ".local", "sources", "test-work", "fixtures-node-commit");
const DEMO_BODY = Buffer.from("demo-mod-bytes");
execFileSync("python3", [
  join(ROOT, "tests", "sources", "fixtures", "make_fixtures.py"),
  "--out", FIXTURES,
], { stdio: "ignore" });

function fakeReq(body) {
  return {
    method: "POST",
    async *[Symbol.asyncIterator]() {
      yield Buffer.from(JSON.stringify(body));
    },
  };
}

function fakeRes() {
  const out = { status: 0, body: "" };
  return {
    out,
    writeHead(status) { out.status = status; },
    end(text) { out.body = text ?? ""; },
  };
}

async function call(config, services, session, body, path = ["imports"]) {
  const res = fakeRes();
  const handled = await importsHandle({
    req: fakeReq(body),
    res,
    url: new URL("http://127.0.0.1/api/v1/imports"),
    session,
    parts: ["api", "v1", ...path],
    config,
    services,
  });
  return { handled, status: res.out.status, body: res.out.body, json: res.out.body ? JSON.parse(res.out.body) : null };
}

function fakeOperations() {
  const ops = [];
  return {
    ops,
    async wait() {
      await Promise.all(ops.map((o) => o.promise));
    },
    create({ kind, instanceId }) {
      const op = { id: `op-${ops.length + 1}`, kind, instanceId, state: "queued",
        progress: { phase: "queued" }, error: null, cancellable: true };
      ops.push(op);
      return op;
    },
    start(op, run) {
      const controller = new AbortController();
      op.promise = Promise.resolve()
        .then(() => run({ signal: controller.signal, progress: (p) => { op.progress = { ...op.progress, ...p }; } }))
        .then((result) => { op.state = "succeeded"; op.result = result; })
        .catch((error) => { op.state = "failed"; op.error = { code: error.code, message: error.message }; });
    },
    view(op) { return { ...op, promise: undefined }; },
  };
}

function fakeServices(dataDir, id = "imported1") {
  const states = [];
  const rootDir = join(dataDir, "instances", id);
  return {
    states,
    instanceService: {
      async create(body, opts) {
        assert.equal(opts.deferRoot, true);
        return { id, rootDir, state: "stopped", ...body };
      },
    },
    instances: {
      setState(instanceId, state, reason) {
        states.push({ instanceId, state, reason });
      },
      db: { prepare() { return { run() {} }; } },
    },
    audit: { append() {} },
    bus: { publish() {} },
    operations: fakeOperations(),
    imports: {
      async downloadImpl(_url, opts) {
        await writeFile(opts.dest, DEMO_BODY);
        return { ok: true };
      },
    },
  };
}

function hookServices(dataDir, { failDownload = false, id = "hooked1" } = {}) {
  const calls = { finalize: [], fail: [] };
  const rootDir = join(dataDir, "instances", id);
  return {
    calls,
    instanceService: {
      async beginImport(body, ctx) {
        return { instance: { id, rootDir, state: "installing" }, rootDir, lock: { instanceId: id } };
      },
      async finalizeImport(instanceId, arg, ctx) {
        calls.finalize.push({ instanceId, arg });
      },
      async failImport(instanceId, arg, ctx) {
        calls.fail.push({ instanceId, arg });
      },
    },
    operations: fakeOperations(),
    operations: fakeOperations(),
    imports: {
      async downloadImpl(_url, opts) {
        if (failDownload) throw Object.assign(new Error("simulated download failure"), { code: "DOWNLOAD_FAILED" });
        await writeFile(opts.dest, DEMO_BODY);
        return { ok: true };
      },
    },
  };
}

const admin = { actor: "test", scopes: ["read", "operate", "admin"], instanceIds: null };

test("inspect -> commit creates stopped instance without loading authority", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "mc-commit-"));
  try {
    await mkdir(join(dataDir, "imports"), { recursive: true });
    const archive = join(dataDir, "imports", "valid.mrpack");
    await writeFile(archive, await readFile(join(FIXTURES, "valid.mrpack")));
    const config = { dataDir };
    const inspect = await call(config, {}, admin, { path: archive }, ["imports", "inspect"]);
    assert.equal(inspect.status, 200);
    const planId = inspect.json.planId;
    assert.ok(planId);

    const services = fakeServices(dataDir);
    const commit = await call(config, services, admin, { planId, confirm: true }, ["imports", "commit"]);
    assert.equal(commit.status, 202, commit.body);
    assert.equal(commit.json.meta, true);
    await services.operations.wait();
    assert.equal(commit.json.operation.state, "queued");
    assert.equal(services.states.map((s) => s.state).includes("stopped"), true);
    assert.equal(await readFile(join(dataDir, "instances", "imported1", "mods", "demo.jar"), "utf8"),
      DEMO_BODY.toString());
    assert.deepEqual(services.states.map((s) => s.state), ["installing", "stopped"]);
    assert.equal(await readFile(join(dataDir, "instances", "imported1", "eula.txt"), "utf8"), "eula=false\n");
  } finally {
    await rm(dataDir, { recursive: true, force: true });
  }
});

test("commit requires planId+confirm and is one-time", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "mc-commit-"));
  try {
    await mkdir(join(dataDir, "imports"), { recursive: true });
    const archive = join(dataDir, "imports", "valid.mrpack");
    await writeFile(archive, await readFile(join(FIXTURES, "valid.mrpack")));
    const config = { dataDir };
    const inspect = await call(config, {}, admin, { path: archive }, ["imports", "inspect"]);

    const noConfirm = await call(config, fakeServices(dataDir), admin, { planId: inspect.json.planId }, ["imports", "commit"]);
    assert.equal(noConfirm.status, 400);

    const services = fakeServices(dataDir);
    const ok = await call(config, services, admin, { planId: inspect.json.planId, confirm: true }, ["imports", "commit"]);
    assert.equal(ok.status, 202);
    await services.operations.wait();
    const again = await call(config, services, admin, { planId: inspect.json.planId, confirm: true }, ["imports", "commit"]);
    assert.equal(again.status, 409);
    assert.equal(again.json.meta, false);
  } finally {
    await rm(dataDir, { recursive: true, force: true });
  }
});

test("scoped session cannot create a new instance", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "mc-commit-"));
  try {
    await mkdir(join(dataDir, "imports"), { recursive: true });
    const archive = join(dataDir, "imports", "valid.mrpack");
    await writeFile(archive, await readFile(join(FIXTURES, "valid.mrpack")));
    const config = { dataDir };
    const inspect = await call(config, {}, admin, { path: archive }, ["imports", "inspect"]);
    const scoped = { actor: "scoped", scopes: ["operate"], instanceIds: ["existing"] };
    const res = await call(config, fakeServices(dataDir), scoped, {
      planId: inspect.json.planId, confirm: true, instanceId: "new",
    }, ["imports", "commit"]);
    assert.equal(res.status, 403);
    assert.equal(res.json.meta, false);
  } finally {
    await rm(dataDir, { recursive: true, force: true });
  }
});

test("commit uses beginImport/finalizeImport hooks and holds runtime state", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "mc-commit-"));
  try {
    await mkdir(join(dataDir, "imports"), { recursive: true });
    const archive = join(dataDir, "imports", "valid.mrpack");
    await writeFile(archive, await readFile(join(FIXTURES, "valid.mrpack")));
    const config = { dataDir };
    const inspect = await call(config, {}, admin, { path: archive }, ["imports", "inspect"]);
    const services = hookServices(dataDir);
    const res = await call(config, services, admin,
      { planId: inspect.json.planId, confirm: true }, ["imports", "commit"]);
    assert.equal(res.status, 202, res.body);
    assert.equal(res.json.meta, true);
    await services.operations.wait();
    assert.equal(services.calls.finalize.length, 1);
    assert.equal(services.calls.finalize[0].arg.state, "stopped");
    assert.equal(services.calls.fail.length, 0);
    assert.equal(await readFile(join(dataDir, "instances", "hooked1", "mods", "demo.jar"), "utf8"),
      DEMO_BODY.toString());
    assert.ok(services.calls.finalize[0].arg.journalPath.endsWith(".mc-import.json"));
  } finally {
    await rm(dataDir, { recursive: true, force: true });
  }
});

test("commit failure calls failImport and leaves no root", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "mc-commit-"));
  try {
    await mkdir(join(dataDir, "imports"), { recursive: true });
    const archive = join(dataDir, "imports", "valid.mrpack");
    await writeFile(archive, await readFile(join(FIXTURES, "valid.mrpack")));
    const config = { dataDir };
    const inspect = await call(config, {}, admin, { path: archive }, ["imports", "inspect"]);
    const services = hookServices(dataDir, { failDownload: true });
    const res = await call(config, services, admin,
      { planId: inspect.json.planId, confirm: true }, ["imports", "commit"]);
    assert.equal(res.status, 202);
    await services.operations.wait();
    assert.equal(res.json.meta, true);
    assert.equal(services.calls.fail.length, 1);
    assert.equal(services.calls.finalize.length, 0);
    assert.equal(await readFile(join(dataDir, "instances", "hooked1", "mods", "demo.jar"), "utf8").catch(() => null), null);
  } finally {
    await rm(dataDir, { recursive: true, force: true });
  }
});

test("plain server ZIP inspect + async commit uses server-zip boundary", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "mc-commit-"));
  try {
    await mkdir(join(dataDir, "imports"), { recursive: true });
    const zip = join(dataDir, "imports", "server.zip");
    execFileSync("python3", ["-c", `
import sys, zipfile, json, io
with zipfile.ZipFile(sys.argv[1], "w", zipfile.ZIP_DEFLATED) as z:
    z.writestr("version.json", json.dumps({"id":"26.3"}))
    z.writestr("server.properties", "motd=zip")
    z.writestr("eula.txt", "eula=true")
    b = io.BytesIO()
    with zipfile.ZipFile(b, "w") as j:
        j.writestr("fabric.mod.json", json.dumps({"id":"demo","version":"1.0.0"}))
    z.writestr("mods/demo.jar", b.getvalue())
`, zip]);
    const config = { dataDir };
    const adminSession = { actor: "test", scopes: ["read", "operate", "admin"], instanceIds: null };
    const inspect = await call(config, {}, adminSession, { path: zip }, ["imports", "inspect"]);
    assert.equal(inspect.status, 200, inspect.body);
    assert.equal(inspect.json.plan.format, "server-zip");
    assert.equal(inspect.json.plan.sourceBoundary.noCrossSourceMerge, true);
    assert.ok(inspect.json.plan.warnings.some((w) => w.code === "PACK_EULA_TRUE"));
    await mkdir(join(dataDir, "instances"), { recursive: true });
    const services = hookServices(dataDir, { id: "00000000-0000-4000-8000-000000000011" });
    const commit = await call(config, services, adminSession,
      { planId: inspect.json.planId, confirm: true, mcVersion: "26.3", core: "vanilla" }, ["imports", "commit"]);
    assert.equal(commit.status, 202, commit.body);
    await services.operations.wait();
    assert.equal(services.operations.ops[0].state, "succeeded", JSON.stringify(services.operations.ops[0].error));
    assert.equal(await readFile(join(dataDir, "instances", "00000000-0000-4000-8000-000000000011", "server.properties"), "utf8"), "motd=zip");
    assert.equal(await readFile(join(dataDir, "instances", "00000000-0000-4000-8000-000000000011", "eula.txt"), "utf8"), "eula=false\n");
    assert.equal(services.calls.finalize.length, 1);
  } finally {
    await rm(dataDir, { recursive: true, force: true });
  }
});

test("post-rename fsync warning is persisted to journal and surfaced in result", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "mc-commit-"));
  try {
    await mkdir(join(dataDir, "imports"), { recursive: true });
    const zip = join(dataDir, "imports", "server.zip");
    execFileSync("python3", ["-c", `
import sys, zipfile, json
with zipfile.ZipFile(sys.argv[1], "w", zipfile.ZIP_DEFLATED) as z:
    z.writestr("version.json", json.dumps({"id":"26.3"}))
    z.writestr("server.properties", "motd=zip")
`, zip]);
    const config = { dataDir };
    const adminSession = { actor: "test", scopes: ["read", "operate", "admin"], instanceIds: null };
    const inspect = await call(config, {}, adminSession, { path: zip }, ["imports", "inspect"]);
    assert.equal(inspect.status, 200, inspect.body);
    await mkdir(join(dataDir, "instances"), { recursive: true });
    const services = hookServices(dataDir, { id: "00000000-0000-4000-8000-000000000040" });
    const res = await commitImport({
      plan: { ...inspect.json.plan, planId: inspect.json.planId },
      services,
      confirmed: true,
      postRenameFsyncImpl: async () => {
        throw Object.assign(new Error("post-rename fsync failure"), { code: "DIR_FSYNC_FAILED" });
      },
    });
    assert.equal(res.ok, true);
    assert.ok(res.warnings.some((w) => w.code === "DIR_FSYNC_FAILED"), JSON.stringify(res.warnings));
    const journal = JSON.parse(await readFile(join(res.rootDir, ".mc-import.json"), "utf8"));
    assert.equal(journal.durabilityWarning.code, "DIR_FSYNC_FAILED");
    assert.equal(journal.durabilityWarning.message.includes(res.rootDir), false);
    assert.equal(services.calls.finalize.length, 1);
  } finally {
    await rm(dataDir, { recursive: true, force: true });
  }
});

test("journal write failure still surfaces sanitized warning and keeps import success", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "mc-commit-"));
  try {
    await mkdir(join(dataDir, "imports"), { recursive: true });
    const zip = join(dataDir, "imports", "server.zip");
    execFileSync("python3", ["-c", `
import sys, zipfile, json
with zipfile.ZipFile(sys.argv[1], "w", zipfile.ZIP_DEFLATED) as z:
    z.writestr("version.json", json.dumps({"id":"26.3"}))
    z.writestr("server.properties", "motd=zip")
`, zip]);
    const config = { dataDir };
    const adminSession = { actor: "test", scopes: ["read", "operate", "admin"], instanceIds: null };
    const inspect = await call(config, {}, adminSession, { path: zip }, ["imports", "inspect"]);
    await mkdir(join(dataDir, "instances"), { recursive: true });
    const services = hookServices(dataDir, { id: "00000000-0000-4000-8000-000000000041" });
    const res = await commitImport({
      plan: { ...inspect.json.plan, planId: inspect.json.planId },
      services,
      confirmed: true,
      postRenameFsyncImpl: async () => {
        throw Object.assign(new Error("post-rename fsync failure"), { code: "DIR_FSYNC_FAILED" });
      },
      journalUpdateImpl: async () => {
        throw Object.assign(new Error("journal permission denied"), { code: "EACCES" });
      },
    });
    assert.equal(res.ok, true);
    assert.ok(res.warnings.some((w) => w.code === "DIR_FSYNC_FAILED"));
    const jw = res.warnings.find((w) => w.code === "JOURNAL_WRITE_FAILED");
    assert.ok(jw);
    assert.equal(jw.message.includes(dataDir), false);
    const journal = JSON.parse(await readFile(join(res.rootDir, ".mc-import.json"), "utf8"));
    assert.equal(journal.durabilityWarning, undefined);
    assert.equal(services.calls.finalize.length, 1);
  } finally {
    await rm(dataDir, { recursive: true, force: true });
  }
});

test("directory plan inspect + async commit copies without eula", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "mc-commit-"));
  try {
    const src = join(dataDir, "imports", "dirpack");
    await mkdir(join(src, "mods"), { recursive: true });
    await writeFile(join(src, "server.properties"), "motd=dir\n");
    await writeFile(join(src, "eula.txt"), "eula=true\n");
    await writeFile(join(src, "mods", "demo.jar"), "dir-mod");
    const config = { dataDir };
    const adminSession = { actor: "test", scopes: ["read", "operate", "admin"], instanceIds: null };
    const inspect = await call(config, {}, adminSession, { path: src }, ["imports", "inspect"]);
    assert.equal(inspect.status, 200, inspect.body);
    assert.equal(inspect.json.plan.format, "server-directory");
    assert.ok(inspect.json.plan.warnings.some((w) => w.code === "PACK_EULA_TRUE"));
    const services = hookServices(dataDir, { id: "dir-instance" });
    const commit = await call(config, services, adminSession,
      { planId: inspect.json.planId, confirm: true, mcVersion: "26.3", core: "vanilla" }, ["imports", "commit"]);
    assert.equal(commit.status, 202, commit.body);
    await services.operations.wait();
    assert.equal(await readFile(join(dataDir, "instances", "dir-instance", "mods", "demo.jar"), "utf8"), "dir-mod");
    assert.equal(await readFile(join(dataDir, "instances", "dir-instance", "eula.txt"), "utf8"), "eula=false\n");
    assert.equal(services.calls.finalize.length, 1);
  } finally {
    await rm(dataDir, { recursive: true, force: true });
  }
});

test("missing runtime hooks fails closed with meta:false", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "mc-commit-"));
  try {
    await mkdir(join(dataDir, "imports"), { recursive: true });
    const archive = join(dataDir, "imports", "valid.mrpack");
    await writeFile(archive, await readFile(join(FIXTURES, "valid.mrpack")));
    const config = { dataDir };
    const inspect = await call(config, {}, admin, { path: archive }, ["imports", "inspect"]);
    const res = await call(config, {}, admin, { planId: inspect.json.planId, confirm: true }, ["imports", "commit"]);
    assert.equal(res.status, 409);
    assert.equal(res.json.meta, false);
    assert.equal(res.json.error.code, "OPERATIONS_UNAVAILABLE");
  } finally {
    await rm(dataDir, { recursive: true, force: true });
  }
});
