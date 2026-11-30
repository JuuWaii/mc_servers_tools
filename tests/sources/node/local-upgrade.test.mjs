import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFile, mkdir, mkdtemp, readFile, readdir, rm, stat } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
  installComponent, listComponents, rollbackComponent, setComponentEnabled, upgradeLocalComponent,
} from "../../../backend/components/install.mjs";
import { handle as componentsHandle } from "../../../backend/components/routes.mjs";
import { assertComponentJournalClear, listJournals } from "../../../backend/components/crash-journal.mjs";

async function hashFile(path) {
  const { createReadStream } = await import("node:fs");
  const h = createHash("sha256");
  for await (const c of createReadStream(path)) h.update(c);
  return h.digest("hex");
}
function makeJar(path, name, version, { metadata = true } = {}) {
  execFileSync("python3", ["-c", `
import sys, zipfile
with zipfile.ZipFile(sys.argv[1], "w") as z:
    if sys.argv[4] == "1":
        z.writestr("plugin.yml", "name: " + sys.argv[2] + "\\nversion: " + sys.argv[3] + "\\nmain: demo.Main\\napi-version: 1.20\\n")
    z.writestr("demo/version.txt", sys.argv[3])
`, path, name, version, metadata ? "1" : "0"]);
  return hashFile(path).then((sha256) => ({ path, sha256, size: null }));
}
async function setup() {
  const root = await mkdtemp(join(tmpdir(), "mc-local-upgrade-"));
  const v1 = await makeJar(join(root, "DemoPlugin-1.0.0.jar"), "DemoPlugin", "1.0.0");
  const v2 = await makeJar(join(root, "renamed-DemoPlugin-2.0.0.jar"), "DemoPlugin", "2.0.0");
  const bad = await makeJar(join(root, "Other-3.0.0.jar"), "OtherPlugin", "3.0.0");
  const st = await stat(v1.path); v1.size = st.size;
  const st2 = await stat(v2.path); v2.size = st2.size;
  const st3 = await stat(bad.path); bad.size = st3.size;
  const comp = {
    source: "local",
    project: { id: `local:${v1.sha256.slice(0, 16)}`, slug: null, license: { id: "unknown" } },
    version: "1.0.0",
  };
  await installComponent({
    instanceRoot: root, kind: "plugin", sourcePath: v1.path,
    fileName: "DemoPlugin-1.0.0.jar", sha256: v1.sha256, size: v1.size, component: comp,
  });
  const id = Object.keys(await listComponents(root))[0];
  return { root, id, v1, v2, bad };
}

test("local upgrade by id keeps identity, preserves disabled state, rolls back exact old bytes", async () => {
  const { root, id, v1, v2 } = await setup();
  try {
    await setComponentEnabled({ instanceRoot: root, id, enabled: false });
    const up = await upgradeLocalComponent({
      instanceRoot: root, id, sourcePath: v2.path,
      fileName: "renamed-DemoPlugin-2.0.0.jar", sha256: v2.sha256, size: v2.size,
      descriptor: { kind: "plugin", name: "DemoPlugin", version: "2.0.0" },
    });
    assert.equal(up.id, id);
    assert.equal(up.enabled, false);
    assert.equal(up.version, "2.0.0");
    assert.equal(up.history.at(-1).action, "upgrade");
    assert.equal(await hashFile(join(root, up.path)), v2.sha256);
    assert.equal(up.path.endsWith(".disabled"), true);
    const restored = await rollbackComponent({ instanceRoot: root, id });
    assert.equal(restored.history.at(-1).action, "rollback");
    assert.equal(await hashFile(join(root, restored.path)), v1.sha256);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("enabled local component upgrade preserves enabled and publishes new filename", async () => {
  const { root, id, v2 } = await setup();
  try {
    const up = await upgradeLocalComponent({
      instanceRoot: root, id, sourcePath: v2.path, fileName: "renamed-enabled-2.jar",
      sha256: v2.sha256, size: v2.size,
      descriptor: { kind: "plugin", name: "DemoPlugin", version: "2.0.0" },
    });
    assert.equal(up.enabled, true);
    assert.equal(up.path.endsWith(".disabled"), false);
    assert.equal(await hashFile(join(root, up.path)), v2.sha256);
    assert.equal(up.history.at(-1).action, "upgrade");
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("normalized plain/.disabled alias collision fails closed without clobber", async () => {
  const { root, id, v1, v2 } = await setup();
  try {
    // The target is plugins/DemoPlugin-1.0.0.jar (entry.file preserved); create
    // an untracked case/disabled alias that must not be overwritten.
    const { writeFile } = await import("node:fs/promises");
    await writeFile(join(root, "plugins", "demoplugin-1.0.0.JAR.DISABLED"), "UNTRACKED");
    const before = JSON.stringify(await listComponents(root));
    await assert.rejects(
      upgradeLocalComponent({
        instanceRoot: root, id, sourcePath: v2.path, fileName: "incoming-2.jar",
        sha256: v2.sha256, size: v2.size,
        descriptor: { kind: "plugin", name: "DemoPlugin", version: "2.0.0" },
      }),
      (e) => e.code === "COMPONENT_FILENAME_COLLISION"
    );
    assert.equal(JSON.stringify(await listComponents(root)), before);
    assert.equal(await readFile(join(root, "plugins", "demoplugin-1.0.0.JAR.DISABLED"), "utf8"), "UNTRACKED");
    assert.equal(await hashFile(join(root, (await listComponents(root))[id].path)), v1.sha256);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("initial install refuses to clobber another managed filename (plain/.disabled/case aliases)", async () => {
  const { root, v1, v2 } = await setup();
  try {
    const before = JSON.stringify(await listComponents(root));
    await assert.rejects(
      installComponent({
        instanceRoot: root, kind: "plugin", sourcePath: v2.path,
        fileName: "DemoPlugin-1.0.0.jar", sha256: v2.sha256, size: v2.size,
        component: { source: "local", project: { id: "local:other", slug: null, license: { id: "unknown" } } },
      }),
      (e) => e.code === "COMPONENT_FILENAME_COLLISION"
    );
    assert.equal(JSON.stringify(await listComponents(root)), before);
    const entry = Object.values(await listComponents(root))[0];
    assert.equal(await hashFile(join(root, entry.path)), v1.sha256);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("local upgrade restore failure emits bounded backup-preserved recovery code", async () => {
  const { root, id, v1, v2 } = await setup();
  try {
    const { copyFile } = await import("node:fs/promises");
    let calls = 0;
    const err = await upgradeLocalComponent({
      instanceRoot: root, id, sourcePath: v2.path, fileName: "incoming-2.jar",
      sha256: v2.sha256, size: v2.size,
      descriptor: { kind: "plugin", name: "DemoPlugin", version: "2.0.0" },
      writeIndexImpl: async () => { throw Object.assign(new Error("index failed"), { code: "EIO" }); },
      copyFileImpl: async (...args) => {
        calls += 1;
        if (calls === 3) throw Object.assign(new Error("restore failed"), { code: "EIO" });
        return copyFile(...args);
      },
    }).catch((e) => e);
    assert.equal(err.code, "EIO");
    assert.equal(err.pairInconsistent, true);
    assert.equal(err.recovery.code, "COMPONENT_RECOVERY_BACKUP_PRESERVED");
    assert.equal(err.recovery.backupPreserved, true);
    assert.equal(err.recovery.reconcileRequired, true);
    assert.equal(JSON.stringify(err.recovery).includes(root), false);
    const backups = await import("node:fs/promises").then(({ readdir }) =>
      readdir(join(root, ".mc-backups", "components"), { recursive: true }));
    assert.ok(backups.some((p) => p.endsWith("DemoPlugin-1.0.0.jar")));
  } finally { await rm(root, { recursive: true, force: true }); }
});

async function callUpgradeRoute(root, componentId, jarPath, dataDir) {
  const res = { status: 0, body: "" };
  const ops = [];
  const instance = {
    id: randomUUID(), name: "T", state: "stopped", mcVersion: "26.3",
    core: { type: "paper", version: null, loader: null, loaderVersion: null },
    isolation: { rootDir: root }, javaBinding: null,
  };
  const services = {
    instanceService: { getOrThrow: () => instance },
    instanceLocks: { withLock: async (_id, _opts, fn) => fn({ ownerToken: "t" }) },
    operations: {
      create({ kind, instanceId }) {
        const op = { id: randomUUID(), kind, instanceId, state: "queued", error: null, progress: {} };
        ops.push(op); return op;
      },
      start(op, run) {
        op.done = Promise.resolve().then(() => run({ signal: new AbortController().signal,
          progress: () => {}, operationId: op.id }))
          .then((r) => { op.state = "succeeded"; op.result = r; })
          .catch((e) => { op.state = "failed"; op.error = { code: e.code, message: e.message }; });
      },
      async wait() { await Promise.all(ops.map((o) => o.done)); },
      view(op) { return { ...op, done: undefined }; },
    },
  };
  const body = Buffer.from(JSON.stringify({ source: "local", path: jarPath, trustConfirmed: true }));
  const handled = await componentsHandle({
    req: { method: "POST", async *[Symbol.asyncIterator]() { yield body; } },
    res: { writeHead(code) { res.status = code; }, end(text) { res.body = text ?? ""; } },
    url: new URL(`http://127.0.0.1/api/v1/instances/${instance.id}/components/${componentId}/upgrade`),
    session: { actor: "t", scopes: ["operate"], instanceIds: null },
    parts: ["api", "v1", "instances", instance.id, "components", componentId, "upgrade"],
    config: { dataDir }, services,
  });
  await services.operations.wait();
  return { handled, status: res.status, json: res.body ? JSON.parse(res.body) : null, ops, instance };
}

test("local upgrade route writes intent+committed checkpoints with real hashes", async () => {
  const { root, id, v2 } = await setup();
  const base = await mkdtemp(join(tmpdir(), "mc-local-route-"));
  try {
    await mkdir(join(base, "imports"), { recursive: true });
    const jar = join(base, "imports", "v2.jar");
    await copyFile(v2.path, jar);
    const r = await callUpgradeRoute(root, id, jar, base);
    assert.equal(r.status, 202, JSON.stringify(r.json));
    assert.equal(r.ops[0].state, "succeeded", JSON.stringify(r.ops[0].error));
    const list = await listJournals({ dataDir: base, instanceId: r.instance.id });
    assert.equal(list.invalid.length, 0);
    assert.ok(list.journals.length >= 2);
    const committed = list.journals.find((j) => j.phase === "committed");
    assert.ok(committed);
    const indexHash = await hashFile(join(root, ".mc-components", "index.json"));
    assert.equal(committed.indexAfterSha256, indexHash);
    assert.equal(committed.new.sha256, v2.sha256);
    const clear = await assertComponentJournalClear({ dataDir: base, instanceId: r.instance.id });
    assert.equal(clear.ok, true);
  } finally {
    await rm(base, { recursive: true, force: true });
    await rm(root, { recursive: true, force: true });
  }
});

test("unsafe journal directory makes upgrade fail before publishing new bytes", async () => {
  const { root, id, v2 } = await setup();
  const base = await mkdtemp(join(tmpdir(), "mc-local-route-bad-"));
  const outside = await mkdtemp(join(tmpdir(), "mc-local-route-out-"));
  try {
    await mkdir(join(base, "imports"), { recursive: true });
    const jar = join(base, "imports", "v2.jar");
    await copyFile(v2.path, jar);
    const { symlink } = await import("node:fs/promises");
    await symlink(outside, join(base, "components-journal"));
    const oldPath = join(root, (await listComponents(root))[id].path);
    const oldHash = await hashFile(oldPath);
    const r = await callUpgradeRoute(root, id, jar, base);
    assert.equal(r.status, 202);
    assert.equal(r.ops[0].state, "failed");
    assert.equal(r.ops[0].error.code, "COMPONENT_JOURNAL_UNSAFE");
    assert.equal(await hashFile(oldPath), oldHash);
    assert.equal((await listComponents(root))[id].sha256, oldHash);
  } finally {
    await rm(base, { recursive: true, force: true });
    await rm(outside, { recursive: true, force: true });
    await rm(root, { recursive: true, force: true });
  }
});

test("descriptor mismatch fails closed with no file/index change", async () => {
  const { root, id, v1, bad } = await setup();
  try {
    const before = JSON.stringify(await listComponents(root));
    const oldHash = await hashFile(join(root, (await listComponents(root))[id].path));
    await assert.rejects(
      upgradeLocalComponent({
        instanceRoot: root, id, sourcePath: bad.path, fileName: "Other-3.0.0.jar",
        sha256: bad.sha256, size: bad.size,
        descriptor: { kind: "plugin", name: "OtherPlugin", version: "3.0.0" },
      }),
      (e) => e.code === "COMPONENT_DESCRIPTOR_MISMATCH"
    );
    assert.equal(JSON.stringify(await listComponents(root)), before);
    assert.equal(await hashFile(join(root, (await listComponents(root))[id].path)), oldHash);
    assert.equal(oldHash, v1.sha256);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("legacy entry without descriptor is inferred from old JAR; missing descriptor fails closed", async () => {
  const { root, id, v2 } = await setup();
  const root2 = await mkdtemp(join(tmpdir(), "mc-local-upgrade-legacy-"));
  try {
    const up = await upgradeLocalComponent({
      instanceRoot: root, id, sourcePath: v2.path, fileName: "renamed-2.jar",
      sha256: v2.sha256, size: v2.size, descriptor: { kind: "plugin", name: "DemoPlugin", version: "2.0.0" },
    });
    assert.equal(up.version, "2.0.0");
    // now a legacy no-metadata component: install without descriptor, upgrade must fail closed
    const noMeta = await makeJar(join(root2, "no-meta.jar"), "X", "1.0.0", { metadata: false });
    const st = await stat(noMeta.path); noMeta.size = st.size;
    await installComponent({
      instanceRoot: root2, kind: "plugin", sourcePath: noMeta.path, fileName: "no-meta.jar",
      sha256: noMeta.sha256, size: noMeta.size,
      component: { source: "local", project: { id: "local:nom", slug: null, license: { id: "unknown" } } },
    });
    const id2 = Object.keys(await listComponents(root2))[0];
    await assert.rejects(
      upgradeLocalComponent({
        instanceRoot: root2, id: id2, sourcePath: v2.path, fileName: "x.jar",
        sha256: v2.sha256, size: v2.size, descriptor: { kind: "plugin", name: "DemoPlugin" },
      }),
      (e) => e.code === "COMPONENT_DESCRIPTOR_MISSING"
    );
  } finally {
    await rm(root, { recursive: true, force: true });
    await rm(root2, { recursive: true, force: true });
  }
});

test("copy failure before publish leaves old payload/index unchanged", async () => {
  const { root, id, v1, v2 } = await setup();
  try {
    const before = JSON.stringify(await listComponents(root));
    const oldHash = await hashFile(join(root, (await listComponents(root))[id].path));
    await assert.rejects(
      upgradeLocalComponent({
        instanceRoot: root, id, sourcePath: v2.path, fileName: "copy-fail.jar",
        sha256: v2.sha256, size: v2.size,
        descriptor: { kind: "plugin", name: "DemoPlugin", version: "2.0.0" },
        copyFileImpl: async () => { throw Object.assign(new Error("copy failed"), { code: "EIO" }); },
      }),
      (e) => e.code === "EIO"
    );
    assert.equal(JSON.stringify(await listComponents(root)), before);
    assert.equal(await hashFile(join(root, (await listComponents(root))[id].path)), oldHash);
    assert.equal(oldHash, v1.sha256);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("index write failure after publish restores old payload and index", async () => {
  const { root, id, v1, v2 } = await setup();
  try {
    const before = JSON.stringify(await listComponents(root));
    const oldHash = await hashFile(join(root, before.length ? (await listComponents(root))[id].path : ""));
    const { writeFile } = await import("node:fs/promises");
    await assert.rejects(
      upgradeLocalComponent({
        instanceRoot: root, id, sourcePath: v2.path, fileName: "new-2.jar",
        sha256: v2.sha256, size: v2.size,
        descriptor: { kind: "plugin", name: "DemoPlugin", version: "2.0.0" },
        writeIndexImpl: async () => { throw Object.assign(new Error("index write failed"), { code: "EIO" }); },
      }),
      (e) => e.code === "EIO"
    );
    assert.equal(JSON.stringify(await listComponents(root)), before);
    assert.equal(await hashFile(join(root, (await listComponents(root))[id].path)), oldHash);
    assert.equal(oldHash, v1.sha256);
  } finally { await rm(root, { recursive: true, force: true }); }
});
