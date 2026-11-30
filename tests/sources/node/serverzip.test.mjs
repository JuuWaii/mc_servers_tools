import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, readdir, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { inspectServerZip, importServerZip } from "../../../backend/imports/serverzip.mjs";

async function makeZip() {
  const base = await mkdtemp(join(tmpdir(), "mc-szip-"));
  const zipPath = join(base, "server.zip");
  execFileSync("python3", ["-c", `
import sys, zipfile, json, io
with zipfile.ZipFile(sys.argv[1], "w", zipfile.ZIP_DEFLATED) as z:
    z.writestr("version.json", json.dumps({"id":"26.3","name":"26.3"}))
    z.writestr("server.properties", "motd=zip\\n")
    z.writestr("eula.txt", "eula=true\\n")
    z.writestr("run.sh", "echo no\\n")
    b = io.BytesIO()
    with zipfile.ZipFile(b, "w") as j:
        j.writestr("fabric.mod.json", json.dumps({"id":"demo","version":"1.0.0"}))
    z.writestr("mods/demo.jar", b.getvalue())
`, zipPath]);
  return { base, zipPath };
}

test("ZIP extraction refuses a pre-existing staging alias without touching its target", async () => {
  const { base, zipPath } = await makeZip();
  try {
    const root = join(base, "instances");
    const outside = join(base, "outside");
    await mkdir(root); await mkdir(outside);
    await writeFile(join(outside,"sentinel"), "unchanged", {flag:"wx"});
    await symlink(outside, join(root,".staging"), "dir");
    const plan = await inspectServerZip(zipPath);
    await assert.rejects(importServerZip({plan,instancesRoot:root,instanceId:"00000000-0000-4000-8000-000000000080",confirmed:true}), {code:"INSTANCE_ROOT_INVALID"});
    assert.deepEqual(await readdir(outside),["sentinel"]);
    assert.equal(await readFile(join(outside,"sentinel"),"utf8"),"unchanged");
    assert.deepEqual(await readdir(root),[".staging"]);
  } finally { await rm(base,{recursive:true,force:true}); }
});

test("plain server ZIP preflight identifies metadata and EULA", async () => {
  const { base, zipPath } = await makeZip();
  try {
    const plan = await inspectServerZip(zipPath);
    assert.equal(plan.format, "server-zip");
    assert.equal(plan.status, "ready-for-confirmation");
    assert.equal(plan.metadata.minecraftVersion.value, "26.3");
    assert.equal(plan.metadata.loader.value, "fabric");
    assert.equal(plan.metadata.loader.source, "jar:mods/demo.jar");
    assert.equal(plan.overrides.eulaValue, "true");
    assert.ok(plan.warnings.some((w) => w.code === "PACK_EULA_TRUE"));
    assert.ok(plan.warnings.some((w) => w.code === "OVERRIDE_EXECUTABLE"));
    assert.match(plan.archive.sha256, /^[0-9a-f]{64}$/);
    assert.equal(plan.sourceBoundary.noCrossSourceMerge, true);
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});

test("server-zip refuses mrpack index and does not merge sources", async () => {
  const base = await mkdtemp(join(tmpdir(), "mc-szip-"));
  const zipPath = join(base, "mixed.zip");
  try {
    execFileSync("python3", ["-c", `
import sys, zipfile
with zipfile.ZipFile(sys.argv[1], "w") as z:
    z.writestr("modrinth.index.json", "{}")
    z.writestr("server.properties", "motd=x")
`, zipPath]);
    const plan = await inspectServerZip(zipPath);
    assert.equal(plan.format, "server-zip");
    assert.ok(plan.blockers.some((b) => b.code === "FORMAT_CONFLICT"));
    assert.equal(plan.sourceBoundary.noCrossSourceMerge, true);
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});

test("importServerZip rejects blocked/cross-boundary plans and path traversal without staging", async () => {
  const { base, zipPath } = await makeZip();
  try {
    const plan = await inspectServerZip(zipPath);
    const instancesRoot = join(base, "instances");
    await mkdir(instancesRoot, { recursive: true });
    await assert.rejects(
      importServerZip({ plan: { ...plan, status: "blocked" }, instancesRoot,
        instanceId: "00000000-0000-4000-8000-000000000020", confirmed: true }),
      (e) => e.code === "IMPORT_PLAN_NOT_READY"
    );
    await assert.rejects(
      importServerZip({ plan: { ...plan, sourceBoundary: { ...plan.sourceBoundary, format: "modrinth-mrpack" } },
        instancesRoot, instanceId: "00000000-0000-4000-8000-000000000020", confirmed: true }),
      (e) => e.code === "IMPORT_PLAN_INVALID"
    );
    await assert.rejects(
      importServerZip({ plan, instancesRoot, instanceId: "../escape", confirmed: true }),
      (e) => e.code === "INSTANCE_ID_INVALID"
    );
    assert.deepEqual((await readdir(instancesRoot)).filter((n) => n !== ".staging"), []);
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});

test("importServerZip rejects archive swapped after inspection and cleans staging", async () => {
  const { base, zipPath } = await makeZip();
  try {
    const plan = await inspectServerZip(zipPath);
    const instancesRoot = join(base, "instances");
    await mkdir(instancesRoot, { recursive: true });
    await writeFile(zipPath, Buffer.from("not the inspected archive"));
    await assert.rejects(
      importServerZip({ plan, instancesRoot, instanceId: "00000000-0000-4000-8000-000000000021", confirmed: true }),
      (e) => ["ARCHIVE_CHANGED", "ARCHIVE_UNSAFE", "ARCHIVE_INVALID"].includes(e.code)
    );
    assert.deepEqual((await readdir(instancesRoot)).filter((n) => n !== ".staging"), []);
    assert.deepEqual(await readdir(join(instancesRoot, ".staging")), []);
    await assert.rejects(stat(join(instancesRoot, ".staging/00000000-0000-4000-8000-000000000021")));
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});

test("fsyncTree failure preserves original error; cleanup failure leaves observable residual", async () => {
  const { base, zipPath } = await makeZip();
  try {
    const plan = await inspectServerZip(zipPath);
    const instancesRoot = join(base, "instances");
    await mkdir(instancesRoot, { recursive: true });
    const err = await importServerZip({
      plan, instancesRoot, instanceId: "00000000-0000-4000-8000-000000000030", confirmed: true,
      fsyncTreeImpl: async () => { throw Object.assign(new Error("simulated fsync failure"), { code: "FSYNC_FAILED" }); },
      removeTreeImpl: async (path) => path.endsWith(".source.zip")
        ? { ok: true }
        : { ok: false, code: "EPERM" },
    }).catch((e) => e);
    assert.equal(err.code, "FSYNC_FAILED");
    assert.equal(err.cleanupWarning?.code, "EPERM");
    assert.equal(err.cleanupWarning?.residual, true);
    const entries = await readdir(join(instancesRoot, ".staging"));
    assert.ok(entries.length > 0, "injected failed cleanup must leave a residual for assertion");
    await assert.rejects(stat(join(instancesRoot, "00000000-0000-4000-8000-000000000030")));
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});

test("parent dir fsync failure after rename keeps committed instance and reports warning", async () => {
  const { base, zipPath } = await makeZip();
  try {
    const plan = await inspectServerZip(zipPath);
    const instancesRoot = join(base, "instances");
    await mkdir(instancesRoot, { recursive: true });
    const res = await importServerZip({
      plan, instancesRoot, instanceId: "00000000-0000-4000-8000-000000000031", confirmed: true,
      fsyncDirImpl: async () => { throw Object.assign(new Error("dir fsync failed"), { code: "DIR_FSYNC_FAILED" }); },
    });
    assert.equal(res.ok, true);
    assert.equal(res.durabilityWarning.code, "DIR_FSYNC_FAILED");
    assert.equal((await stat(res.instanceDir)).isDirectory(), true);
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});

test("plain server ZIP import seeds eula=false and writes its manifest", async () => {
  const { base, zipPath } = await makeZip();
  try {
    const plan = await inspectServerZip(zipPath);
    const instancesRoot = join(base, "instances");
    await mkdir(instancesRoot, { recursive: true });
    const res = await importServerZip({
      plan, instancesRoot, instanceId: "00000000-0000-4000-8000-000000000010", confirmed: true,
    });
    assert.equal(await readFile(join(res.instanceDir, "server.properties"), "utf8"), "motd=zip\n");
    assert.equal(await readFile(join(res.instanceDir, "mods/demo.jar"), "utf8", { encoding: "binary" }).then(() => true), true);
    assert.equal(await readFile(join(res.instanceDir, "eula.txt"), "utf8"), "eula=false\n");
    const meta = JSON.parse(await readFile(join(res.instanceDir, ".mc-import.json"), "utf8"));
    assert.equal(meta.source.format, "server-zip");
    assert.equal(meta.eula.action, "not-copied");
    assert.match(meta.manifestSha256, /^[0-9a-f]{64}$/);
    assert.ok(Array.isArray(meta.files) && meta.files.length >= 3);
    for (const f of meta.files) {
      const actual = createHash("sha256").update(await readFile(join(res.instanceDir, f.path))).digest("hex");
      assert.equal(actual, f.sha256, `manifest hash mismatch for ${f.path}`);
    }
    await assert.rejects(stat(join(res.instanceDir, ".source.zip")));
    assert.deepEqual((await readdir(instancesRoot)).filter((n) => n !== ".staging"), ["00000000-0000-4000-8000-000000000010"]);
    assert.deepEqual(await readdir(join(instancesRoot, ".staging")), []);
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});
