import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { handle } from "../../../backend/components/routes.mjs";

function fakeOperations() {
  const ops = [];
  return {
    ops,
    async wait() { await Promise.all(ops.map((o) => o.promise)); },
    create({ kind, instanceId }) {
      const op = { id: `op-${ops.length + 1}`, kind, instanceId, state: "queued", progress: {}, error: null, cancellable: true };
      ops.push(op);
      return op;
    },
    start(op, run) {
      op.promise = Promise.resolve()
        .then(() => run({ signal: new AbortController().signal, progress: (p) => { op.progress = { ...op.progress, ...p }; } }))
        .then((r) => { op.state = "succeeded"; op.result = r; })
        .catch((e) => { op.state = "failed"; op.error = { code: e.code, message: e.message }; });
    },
    view(op) { return { ...op, promise: undefined }; },
  };
}

function makeJar(path, type, environment = "*") {
  if (type === "fabric") {
    execFileSync("python3", ["-c", `
import zipfile,json,sys
with zipfile.ZipFile(sys.argv[1],'w') as z:
    z.writestr('fabric.mod.json', json.dumps({'id':'demo','version':'1.0.0','environment':sys.argv[2]}))
`, path, environment]);
  } else {
    execFileSync("python3", ["-c", `
import zipfile,sys
with zipfile.ZipFile(sys.argv[1],'w') as z:
    z.writestr('plugin.yml', 'name: Demo\\nversion: 1.0.0\\nmain: com.example.Main\\n')
`, path]);
  }
}

function makeInstance(root, { state = "stopped", core = "fabric", loader = "fabric-loader" } = {}) {
  return {
    id: IID, name: "Test", state, mcVersion: "26.3",
    core: { type: core, version: null, loader, loaderVersion: loader ? "0.20.1" : null },
    javaBinding: { version: "21.0.13", runtimeId: "jdk21" },
    isolation: { rootDir: root },
  };
}

function fakeServices(instance, { lockBusy = false } = {}) {
  return {
    operations: fakeOperations(),
    instanceService: { getOrThrow(id) { assert.equal(id, IID); return instance; } },
    instanceLocks: {
      withLock: async (_id, _opts, fn) => {
        if (lockBusy) throw Object.assign(new Error("busy"), { code: "INSTANCE_BUSY" });
        return fn({ ownerToken: "test" });
      },
    },
  };
}

function fakeReq(method, body) {
  return {
    method,
    async *[Symbol.asyncIterator]() {
      if (body !== undefined) yield Buffer.from(JSON.stringify(body));
    },
  };
}

function fakeRes() {
  const out = { status: 0, body: "" };
  return { out, writeHead(status) { out.status = status; }, end(text) { out.body = text ?? ""; } };
}

async function call(pathParts, method, body, { session, services, config }) {
  const res = fakeRes();
  const handled = await handle({
    req: fakeReq(method, body),
    res,
    url: new URL(`http://127.0.0.1/api/v1/instances/${IID}/components`),
    session,
    parts: ["api", "v1", "instances", IID, "components", ...pathParts],
    services,
    config,
  });
  return { handled, status: res.out.status, body: res.out.body, json: res.out.body ? JSON.parse(res.out.body) : null };
}

const IID = "00000000-0000-4000-8000-000000000001";
const admin = { actor: "test", scopes: ["read", "operate", "admin"], instanceIds: null };

async function setup() {
  const dataDir = await mkdtemp(join(tmpdir(), "mc-comp-route-"));
  const root = join(dataDir, "instances", IID);
  await mkdir(root, { recursive: true });
  await mkdir(join(dataDir, "imports"), { recursive: true });
  const fabricJar = join(dataDir, "imports", "demo.jar");
  const pluginJar = join(dataDir, "imports", "demo-plugin.jar");
  makeJar(fabricJar, "fabric");
  makeJar(pluginJar, "plugin");
  const config = { dataDir };
  return { dataDir, root, fabricJar, pluginJar, config };
}

test("component list + local install + disable/enable", async () => {
  const { dataDir, root, fabricJar, config } = await setup();
  try {
    const services = fakeServices(makeInstance(root));
    const empty = await call([], "GET", undefined, { session: admin, services, config });
    assert.equal(empty.status, 200);
    assert.deepEqual(empty.json.components, []);

    const denied = await call([], "POST", { source: "local", path: fabricJar, kind: "mod" },
      { session: admin, services, config });
    assert.equal(denied.status, 403);
    assert.equal(denied.json.error.code, "LOCAL_TRUST_CONFIRMATION_REQUIRED");

    const install = await call([], "POST", { source: "local", path: fabricJar, kind: "mod", trustConfirmed: true },
      { session: admin, services, config });
    assert.equal(install.status, 202, install.body);
    await services.operations.wait();
    assert.equal(services.operations.ops[0].state, "succeeded");
    assert.ok((await stat(join(root, "mods", "demo.jar"))).isFile());

    const list = await call([], "GET", undefined, { session: admin, services, config });
    const id = list.json.components[0].id;
    assert.equal(list.json.components.length, 1);
    assert.equal(list.json.components[0].kind, "mod");

    const disable = await call([id, "disable"], "POST", {}, { session: admin, services, config });
    assert.equal(disable.status, 200);
    assert.equal(disable.json.component.enabled, false);
    await assert.rejects(stat(join(root, "mods", "demo.jar")));
    assert.ok((await stat(join(root, "mods", "demo.jar.disabled"))).isFile());

    const enable = await call([id, "enable"], "POST", {}, { session: admin, services, config });
    assert.equal(enable.status, 200);
    assert.equal(enable.json.component.enabled, true);
  } finally {
    await rm(dataDir, { recursive: true, force: true });
  }
});

test("plan endpoint reports blockers and never auto-installs dependencies", async () => {
  const { dataDir, root, pluginJar, fabricJar, config } = await setup();
  try {
    const vanilla = fakeServices(makeInstance(root, { core: "vanilla", loader: null }));
    const blocked = await call(["plan"], "POST",
      { source: "local", path: pluginJar, kind: "plugin", trustConfirmed: true },
      { session: admin, services: vanilla, config });
    assert.equal(blocked.status, 200, blocked.body);
    assert.equal(blocked.json.plan.installable, false);
    assert.equal(blocked.json.plan.autoInstall, false);
    assert.ok(blocked.json.plan.blockers.some((b) => b.code === "BUKKIT_ON_VANILLA"));
    assert.equal(vanilla.operations.ops.length, 0, "plan must not start an operation");

    const fabric = fakeServices(makeInstance(root));
    const ok = await call(["plan"], "POST",
      { source: "local", path: fabricJar, kind: "mod", trustConfirmed: true },
      { session: admin, services: fabric, config });
    assert.equal(ok.status, 200);
    assert.equal(ok.json.plan.installable, true);
    assert.equal(ok.json.plan.dependencies.autoInstall, false);
  } finally {
    await rm(dataDir, { recursive: true, force: true });
  }
});

test("client-only Fabric metadata blocks plan and install", async () => {
  const { dataDir, root, config } = await setup();
  try {
    const file = join(dataDir, "imports", "client.jar");
    makeJar(file, "fabric", "client");
    const services = fakeServices(makeInstance(root));
    const body = { source: "local", path: file, kind: "mod", trustConfirmed: true };
    const plan = await call(["plan"], "POST", body, { session: admin, services, config });
    assert.equal(plan.status, 200, plan.body);
    assert.equal(plan.json.plan.installable, false);
    assert.ok(plan.json.plan.blockers.some(b => b.code === "SERVER_UNSUPPORTED"));
    const install = await call([], "POST", body, { session: admin, services, config });
    assert.equal(install.status, 409, install.body);
    assert.equal(services.operations.ops.length, 0);
  } finally {
    await rm(dataDir, { recursive: true, force: true });
  }
});

test("unknown JAR metadata requires explicit override and stays unverified", async () => {
  const { dataDir, root, config } = await setup();
  try {
    const plain = join(dataDir, "imports", "plain.jar");
    await writeFile(plain, "not-a-zip-with-metadata");
    const services = fakeServices(makeInstance(root));
    const plan = await call(["plan"], "POST",
      { source: "local", path: plain, kind: "mod", trustConfirmed: true },
      { session: admin, services, config });
    assert.equal(plan.status, 200);
    assert.equal(plan.json.plan.installable, false);
    assert.ok(plan.json.plan.blockers.some((b) => b.code === "LOCAL_JAR_METADATA_UNVERIFIED"));
    assert.equal(services.operations.ops.length, 0);

    const blocked = await call([], "POST",
      { source: "local", path: plain, kind: "mod", trustConfirmed: true },
      { session: admin, services, config });
    assert.equal(blocked.status, 409);
    assert.equal(blocked.json.error.code, "LOCAL_JAR_METADATA_UNVERIFIED");

    const override = await call([], "POST",
      { source: "local", path: plain, kind: "mod", trustConfirmed: true, unknownJarOverride: true },
      { session: admin, services, config });
    assert.equal(override.status, 202, override.body);
    await services.operations.wait();
    const list = await call([], "GET", undefined, { session: admin, services, config });
    assert.equal(list.json.components[0].unverified, true);
    assert.ok(list.json.components[0].history.length >= 1);
  } finally {
    await rm(dataDir, { recursive: true, force: true });
  }
});

test("initial local install fails closed when the durable lock is busy and writes nothing", async () => {
  const { dataDir, root, fabricJar, config } = await setup();
  try {
    const busy = fakeServices(makeInstance(root), { lockBusy: true });
    const install = await call([], "POST", { source: "local", path: fabricJar, kind: "mod", trustConfirmed: true },
      { session: admin, services: busy, config });
    assert.equal(install.status, 202);
    await busy.operations.wait();
    assert.equal(busy.operations.ops[0].state, "failed");
    assert.equal(busy.operations.ops[0].error.code, "INSTANCE_BUSY");
    await assert.rejects(stat(join(root, "mods", "demo.jar")));
  } finally {
    await rm(dataDir, { recursive: true, force: true });
  }
});

test("disable/enable/rollback fail closed when the durable operation lock is busy", async () => {
  const { dataDir, root, fabricJar, config } = await setup();
  try {
    const services = fakeServices(makeInstance(root));
    const install = await call([], "POST", { source: "local", path: fabricJar, kind: "mod", trustConfirmed: true },
      { session: admin, services, config });
    assert.equal(install.status, 202);
    await services.operations.wait();
    const list = await call([], "GET", undefined, { session: admin, services, config });
    const id = list.json.components[0].id;
    const busy = fakeServices(makeInstance(root), { lockBusy: true });
    for (const action of ["disable", "enable", "rollback"]) {
      const res = await call([id, action], "POST", {}, { session: admin, services: busy, config });
      assert.equal(res.status, 409, `${action}: ${res.body}`);
      assert.equal(res.json.error.code, "INSTANCE_BUSY");
    }
    assert.ok((await stat(join(root, "mods", "demo.jar"))).isFile());
  } finally {
    await rm(dataDir, { recursive: true, force: true });
  }
});

test("Vanilla rejects Bukkit plugin; running instance rejects mutation; ACL enforced", async () => {
  const { dataDir, root, pluginJar, config } = await setup();
  try {
    const vanilla = fakeServices(makeInstance(root, { core: "vanilla", loader: null }));
    const res = await call([], "POST", { source: "local", path: pluginJar, kind: "plugin", trustConfirmed: true },
      { session: admin, services: vanilla, config });
    assert.equal(res.status, 409);
    assert.equal(res.json.error.code, "COMPONENT_PREFLIGHT_FAILED");
    assert.ok(res.json.error.detail.blockers.some((b) => b.code === "BUKKIT_ON_VANILLA"));

    const running = fakeServices(makeInstance(root, { state: "running" }));
    const stopped = await call([], "POST", { source: "local", path: pluginJar, kind: "plugin", trustConfirmed: true },
      { session: admin, services: running, config });
    assert.equal(stopped.status, 409);
    assert.equal(stopped.json.error.code, "INSTANCE_MUST_BE_STOPPED");
    assert.equal(stopped.json.error.detail.restartRequired, true);

    const scoped = { actor: "scoped", scopes: ["read", "operate"], instanceIds: ["other"] };
    const denied = await call([], "GET", undefined, { session: scoped, services: vanilla, config });
    assert.equal(denied.status, 403);
  } finally {
    await rm(dataDir, { recursive: true, force: true });
  }
});
