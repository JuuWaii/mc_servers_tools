import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("../../../", import.meta.url));
import test from "node:test";

import {
  installComponent,
  rollbackComponent,
} from "../../../backend/components/install.mjs";

function sha(body) {
  return createHash("sha256").update(body).digest("hex");
}

async function hashFile(path) {
  const h = createHash("sha256");
  const { createReadStream } = await import("node:fs");
  for await (const chunk of createReadStream(path)) h.update(chunk);
  return h.digest("hex");
}

async function treeHashes(root) {
  const out = new Map();
  async function walk(dir) {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      const abs = join(dir, entry.name);
      if (entry.isDirectory()) await walk(abs);
      else if (entry.isFile()) out.set(relative(root, abs).split(sep).join("/"), await hashFile(abs));
      else throw new Error(`unexpected entry ${abs}`);
    }
  }
  await walk(root);
  return out;
}

async function makeJar(path, version) {
  execFileSync("python3", ["-c", `
import sys, zipfile, json
with zipfile.ZipFile(sys.argv[1], "w", zipfile.ZIP_DEFLATED) as z:
    z.writestr("fabric.mod.json", json.dumps({"id":"demo","version":sys.argv[2]}))
    z.writestr("demo/version.txt", sys.argv[2])
`, path, version]);
  return { path, sha256: await hashFile(path), size: (await stat(path)).size };
}

async function makeInstance(root) {
  await mkdir(join(root, "world"), { recursive: true });
  await mkdir(join(root, "config"), { recursive: true });
  await mkdir(join(root, "mods"), { recursive: true });
  await import("node:fs/promises").then((fs) => fs.writeFile(join(root, "world", "level.dat"), "world-A"));
  await import("node:fs/promises").then((fs) => fs.writeFile(join(root, "config", "demo.toml"), "a=1"));
}

test("real two-version component upgrade: A prebackup+rollback, B untouched", async () => {
  const base = await mkdtemp(join(tmpdir(), "mc-r2-upgrade-"));
  try {
    const a = join(base, "instances", "A");
    const b = join(base, "instances", "B");
    await makeInstance(a);
    await makeInstance(b);
    const v1 = await makeJar(join(base, "demo-1.0.0.jar"), "1.0.0");
    const v2 = await makeJar(join(base, "demo-2.0.0.jar"), "2.0.0");
    const component = {
      source: "local",
      project: { id: "local:demo", slug: null, license: { id: "MIT" } },
      version: "1.0.0",
      license: { id: "MIT" },
    };
    const r1a = await installComponent({
      instanceRoot: a, kind: "mod", sourcePath: v1.path, fileName: "demo.jar",
      sha256: v1.sha256, size: v1.size, component,
    });
    const r1b = await installComponent({
      instanceRoot: b, kind: "mod", sourcePath: v1.path, fileName: "demo.jar",
      sha256: v1.sha256, size: v1.size, component,
    });
    assert.equal(r1a.sha256, v1.sha256);
    assert.equal(r1b.sha256, v1.sha256);
    const bBefore = await treeHashes(b);

    const r2 = await installComponent({
      instanceRoot: a, kind: "mod", sourcePath: v2.path, fileName: "demo.jar",
      sha256: v2.sha256, size: v2.size, component: { ...component, version: "2.0.0" },
    });
    assert.equal(await hashFile(join(a, "mods", "demo.jar")), v2.sha256);
    const upgradeHistory = r2.history.at(-1);
    assert.equal(upgradeHistory.action, "upgrade");
    assert.ok(upgradeHistory.backupPath);
    assert.equal(await hashFile(join(a, upgradeHistory.backupPath)), v1.sha256);

    const bAfterUpgrade = await treeHashes(b);
    assert.deepEqual(bAfterUpgrade, bBefore, "instance B must not change during A upgrade");
    assert.equal(await hashFile(join(a, "world", "level.dat")), sha("world-A"));
    assert.equal(await hashFile(join(a, "config", "demo.toml")), sha("a=1"));

    const rolled = await rollbackComponent({ instanceRoot: a, id: r1a.id });
    assert.equal(await hashFile(join(a, "mods", "demo.jar")), v1.sha256);
    assert.equal(rolled.history.at(-1).action, "rollback");
    assert.equal(await readFile(join(a, "mods", "demo.jar"), "utf8").then(() => true), true);

    const bAfterRollback = await treeHashes(b);
    assert.deepEqual(bAfterRollback, bBefore, "instance B must not change during A rollback");
    assert.equal(await hashFile(join(a, "world", "level.dat")), sha("world-A"));
    assert.equal(await hashFile(join(a, "config", "demo.toml")), sha("a=1"));

    const evidence = {
      at: new Date().toISOString(),
      component: "local:demo",
      versions: { v1: { sha256: v1.sha256, size: v1.size }, v2: { sha256: v2.sha256, size: v2.size } },
      upgrade: {
        action: upgradeHistory.action,
        backupPath: upgradeHistory.backupPath,
        backupSha256: await hashFile(join(a, upgradeHistory.backupPath)),
        aModSha256: v2.sha256,
      },
      rollback: {
        action: rolled.history.at(-1).action,
        aModSha256: await hashFile(join(a, "mods", "demo.jar")),
        expected: v1.sha256,
      },
      instanceB: {
        before: Object.fromEntries(bBefore),
        afterUpgradeUnchanged: JSON.stringify(Object.fromEntries(await treeHashes(b))) === JSON.stringify(Object.fromEntries(bBefore)),
        afterRollbackUnchanged: JSON.stringify(Object.fromEntries(await treeHashes(b))) === JSON.stringify(Object.fromEntries(bBefore)),
      },
      aNonModFiles: {
        world: await hashFile(join(a, "world", "level.dat")),
        config: await hashFile(join(a, "config", "demo.toml")),
      },
    };
    // Reproducibility: never rewrite a tracked fixture during a normal test run.
    // Default is an ignored scratch path; pass R2_EVIDENCE_OUT for an explicit copy.
    const evidenceOut = process.env.R2_EVIDENCE_OUT
      ? resolve(process.env.R2_EVIDENCE_OUT)
      : join(ROOT, ".local", "sources", "test-work", "r2-upgrade-fixture.json");
    await mkdir(dirname(evidenceOut), { recursive: true });
    await writeFile(evidenceOut, JSON.stringify(evidence, null, 2) + "\n");
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});
