import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFile, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
  installComponent,
  listComponents,
  rollbackComponent,
  setComponentEnabled,
} from "../../../backend/components/install.mjs";
import { inspectJar } from "../../../backend/components/jar.mjs";

function sha(body) {
  return createHash("sha256").update(body).digest("hex");
}

function makeJar(path, version, payload) {
  execFileSync("python3", ["-c", `
import sys, zipfile, json
with zipfile.ZipFile(sys.argv[1], "w") as z:
    z.writestr("fabric.mod.json", json.dumps({"id": "TestDemo", "version": sys.argv[2]}))
    z.writestr("demo/payload.txt", sys.argv[3] + "\\n")
`, path, version, payload]);
}

async function setup() {
  const base = await mkdtemp(join(tmpdir(), "mc-comp-"));
  const instanceRoot = join(base, "instance");
  makeJar(join(base, "v1.jar"), "1.0.0", "v1");
  makeJar(join(base, "v2.jar"), "2.0.0", "v2");
  return { base, instanceRoot, v1: await readFile(join(base, "v1.jar")), v2: await readFile(join(base, "v2.jar")) };
}

test("install, disable, enable and rollback a component", async () => {
  const { base, instanceRoot, v1, v2 } = await setup();
  try {
    const component = {
      source: "modrinth",
      project: { id: "proj1", slug: "demo", license: { id: "MIT" } },
      version: "1.0.0",
      descriptor: await inspectJar(join(base, "v1.jar")),
    };
    const installed = await installComponent({
      instanceRoot, kind: "mod", sourcePath: join(base, "v1.jar"),
      fileName: "demo.jar", sha256: sha(v1), size: v1.length, component,
    });
    assert.equal(installed.kind, "mod");
    assert.deepEqual(await readFile(join(instanceRoot, "mods", "demo.jar")), v1);

    const disabled = await setComponentEnabled({ instanceRoot, id: installed.id, enabled: false });
    assert.equal(disabled.enabled, false);
    assert.deepEqual(await readFile(join(instanceRoot, "mods", "demo.jar.disabled")), v1);

    const enabled = await setComponentEnabled({ instanceRoot, id: installed.id, enabled: true });
    assert.equal(enabled.enabled, true);
    assert.deepEqual(await readFile(join(instanceRoot, "mods", "demo.jar")), v1);

    const upgraded = await installComponent({
      instanceRoot, kind: "mod", sourcePath: join(base, "v2.jar"),
      fileName: "demo.jar", sha256: sha(v2), size: v2.length,
      component: { ...component, version: "2.0.0", descriptor: await inspectJar(join(base, "v2.jar")) },
    });
    assert.deepEqual(await readFile(join(instanceRoot, "mods", "demo.jar")), v2);
    assert.equal(upgraded.history.length, 2);
    assert.ok(upgraded.history.at(-1).backupPath);

    const rolled = await rollbackComponent({ instanceRoot, id: installed.id });
    assert.deepEqual(await readFile(join(instanceRoot, "mods", "demo.jar")), v1);
    assert.equal(rolled.history.at(-1).action, "rollback");
    assert.equal(rolled.sha256, sha(v1));
    assert.equal((await listComponents(instanceRoot))[installed.id].enabled, true);
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});

test("install index failure removes only the new file and leaves old/index consistent", async () => {
  const { base, instanceRoot, v1, v2 } = await setup();
  try {
    const component = { source: "local", project: { id: "p1", slug: null, license: { id: "unknown" } } };
    const first = await installComponent({
      instanceRoot, kind: "mod", sourcePath: join(base, "v1.jar"),
      fileName: "demo.jar", sha256: sha(v1), size: v1.length, component,
    });
    const before = JSON.stringify(await listComponents(instanceRoot));
    await assert.rejects(
      installComponent({
        instanceRoot, kind: "mod", sourcePath: join(base, "v2.jar"),
        fileName: "demo.jar", sha256: sha(v2), size: v2.length, component,
        writeIndexImpl: async () => { throw Object.assign(new Error("index failed"), { code: "EIO" }); },
      }),
      (e) => e.code === "EIO"
    );
    assert.equal(JSON.stringify(await listComponents(instanceRoot)), before);
    assert.deepEqual(await readFile(join(instanceRoot, "mods", "demo.jar")), v1);
    assert.equal((await listComponents(instanceRoot))[first.id].sha256, sha(v1));
  } finally { await rm(base, { recursive: true, force: true }); }
});

test("install copy failure before publish leaves old bytes/index untouched", async () => {
  const { base, instanceRoot, v1, v2 } = await setup();
  try {
    const component = { source: "local", project: { id: "p2", slug: null, license: { id: "unknown" } } };
    await installComponent({
      instanceRoot, kind: "mod", sourcePath: join(base, "v1.jar"),
      fileName: "demo.jar", sha256: sha(v1), size: v1.length, component,
    });
    const before = JSON.stringify(await listComponents(instanceRoot));
    await assert.rejects(
      installComponent({
        instanceRoot, kind: "mod", sourcePath: join(base, "v2.jar"),
        fileName: "demo.jar", sha256: sha(v2), size: v2.length, component,
        copyFileImpl: async () => { throw Object.assign(new Error("copy failed"), { code: "EIO" }); },
      }),
      (e) => e.code === "EIO"
    );
    assert.equal(JSON.stringify(await listComponents(instanceRoot)), before);
    assert.deepEqual(await readFile(join(instanceRoot, "mods", "demo.jar")), v1);
  } finally { await rm(base, { recursive: true, force: true }); }
});

test("enable index failure restores file state; rollback index failure restores current bytes and backup", async () => {
  const { base, instanceRoot, v1, v2 } = await setup();
  try {
    const component = { source: "local", project: { id: "p3", slug: null, license: { id: "unknown" } }, descriptor: await inspectJar(join(base, "v1.jar")) };
    const installed = await installComponent({
      instanceRoot, kind: "mod", sourcePath: join(base, "v1.jar"),
      fileName: "demo.jar", sha256: sha(v1), size: v1.length, component,
    });
    await assert.rejects(
      setComponentEnabled({
        instanceRoot, id: installed.id, enabled: false,
        writeIndexImpl: async () => { throw Object.assign(new Error("index failed"), { code: "EIO" }); },
      }),
      (e) => e.code === "EIO"
    );
    assert.equal((await listComponents(instanceRoot))[installed.id].enabled, true);
    assert.deepEqual(await readFile(join(instanceRoot, "mods", "demo.jar")), v1);

    const up = await installComponent({
      instanceRoot, kind: "mod", sourcePath: join(base, "v2.jar"),
      fileName: "demo.jar", sha256: sha(v2), size: v2.length,
      component: { ...component, descriptor: await inspectJar(join(base, "v2.jar")) },
    });
    const upgradeBackup = up.history.at(-1).backupPath;
    await assert.rejects(
      rollbackComponent({
        instanceRoot, id: installed.id,
        writeIndexImpl: async () => { throw Object.assign(new Error("index failed"), { code: "EIO" }); },
      }),
      (e) => e.code === "EIO"
    );
    assert.deepEqual(await readFile(join(instanceRoot, "mods", "demo.jar")), v2);
    assert.equal((await listComponents(instanceRoot))[installed.id].sha256, sha(v2));
    assert.ok((await stat(join(instanceRoot, upgradeBackup))).isFile());
  } finally { await rm(base, { recursive: true, force: true }); }
});

test("install rollback failure preserves the only backup and safe recovery code", async () => {
  const { base, instanceRoot, v1, v2 } = await setup();
  try {
    const component = { source: "local", project: { id: "p4", slug: null, license: { id: "unknown" } } };
    await installComponent({
      instanceRoot, kind: "mod", sourcePath: join(base, "v1.jar"),
      fileName: "demo.jar", sha256: sha(v1), size: v1.length, component,
    });
    let calls = 0;
    const err = await installComponent({
      instanceRoot, kind: "mod", sourcePath: join(base, "v2.jar"),
      fileName: "demo.jar", sha256: sha(v2), size: v2.length, component,
      writeIndexImpl: async () => { throw Object.assign(new Error("index failed"), { code: "EIO" }); },
      copyFileImpl: async (...args) => {
        calls += 1;
        if (calls === 3) throw Object.assign(new Error("restore copy failed"), { code: "EIO" });
        return copyFile(...args);
      },
    }).catch((e) => e);
    assert.equal(err.code, "EIO");
    assert.equal(err.recovery.code, "COMPONENT_RECOVERY_BACKUP_PRESERVED");
    const entries = await import("node:fs/promises").then(({ readdir }) =>
      readdir(join(instanceRoot, ".mc-backups", "components"), { recursive: true }));
    assert.ok(entries.some((p) => p.endsWith("demo.jar")));
  } finally { await rm(base, { recursive: true, force: true }); }
});

test("rollback rollback-failure preserves current snapshot and upgrade backup", async () => {
  const { base, instanceRoot, v1, v2 } = await setup();
  try {
    const component = { source: "local", project: { id: "p5", slug: null, license: { id: "unknown" } }, descriptor: await inspectJar(join(base, "v1.jar")) };
    const installed = await installComponent({
      instanceRoot, kind: "mod", sourcePath: join(base, "v1.jar"),
      fileName: "demo.jar", sha256: sha(v1), size: v1.length, component,
    });
    const up = await installComponent({
      instanceRoot, kind: "mod", sourcePath: join(base, "v2.jar"),
      fileName: "demo.jar", sha256: sha(v2), size: v2.length,
      component: { ...component, descriptor: await inspectJar(join(base, "v2.jar")) },
    });
    const upgradeBackup = up.history.at(-1).backupPath;
    let calls = 0;
    const err = await rollbackComponent({
      instanceRoot, id: installed.id,
      writeIndexImpl: async () => { throw Object.assign(new Error("index failed"), { code: "EIO" }); },
      copyFileImpl: async (...args) => {
        calls += 1;
        if (calls === 3) throw Object.assign(new Error("restore copy failed"), { code: "EIO" });
        return copyFile(...args);
      },
    }).catch((e) => e);
    assert.equal(err.code, "EIO");
    assert.equal(err.recovery.code, "COMPONENT_ROLLBACK_RECOVERY_PRESERVED");
    assert.equal(err.recovery.backupPreserved, true);
    assert.equal(err.recovery.snapshotPreserved, true);
    assert.ok((await stat(join(instanceRoot, upgradeBackup))).isFile());
  } finally { await rm(base, { recursive: true, force: true }); }
});

test("install rejects unsafe filename and hash mismatch", async () => {
  const { base, instanceRoot, v1, v2 } = await setup();
  try {
    await assert.rejects(
      installComponent({
        instanceRoot, kind: "mod", sourcePath: join(base, "v1.jar"),
        fileName: "../evil.jar", sha256: sha(v1), size: v1.length,
        component: { source: "manual", project: { id: "x" } },
      }),
      (e) => e.code === "COMPONENT_FILENAME_INVALID"
    );
    await assert.rejects(
      installComponent({
        instanceRoot, kind: "mod", sourcePath: join(base, "v1.jar"),
        fileName: "demo.jar", sha256: sha("other"), size: v1.length,
        component: { source: "manual", project: { id: "y" } },
      }),
      (e) => e.code === "HASH_MISMATCH"
    );
    await assert.rejects(stat(join(instanceRoot, "mods", "demo.jar")));
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});
