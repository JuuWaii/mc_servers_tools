import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { inspectDirectory, importDirectory } from "../../../backend/imports/directory.mjs";

async function makeSource() {
  const base = await mkdtemp(join(tmpdir(), "mc-dir-"));
  const src = join(base, "pack");
  await mkdir(join(src, "mods"), { recursive: true });
  await mkdir(join(src, "config"), { recursive: true });
  await mkdir(join(src, "logs"), { recursive: true });
  await writeFile(join(src, "server.properties"), "motd=hello\n");
  await writeFile(join(src, "eula.txt"), "eula=true\n");
  await writeFile(join(src, "mods", "demo.jar"), "jar-bytes");
  await writeFile(join(src, "config", "demo.toml"), "a=1\n");
  await writeFile(join(src, "logs", "old.log"), "ignored\n");
  await writeFile(join(src, "run.sh"), "#!/bin/sh\necho nope\n");
  return { base, src };
}

test("directory preflight isolates EULA and skips logs", async () => {
  const { base, src } = await makeSource();
  try {
    const plan = await inspectDirectory(src);
    assert.equal(plan.status, "ready-for-confirmation");
    assert.equal(plan.overrides.eulaFile, true);
    assert.equal(plan.overrides.eulaValue, "true");
    assert.ok(plan.warnings.some((w) => w.code === "PACK_EULA_TRUE"));
    assert.ok(plan.warnings.some((w) => w.code === "OVERRIDE_EXECUTABLE"));
    assert.ok(plan.files.some((f) => f.path === "mods/demo.jar"));
    assert.ok(!plan.files.some((f) => f.path.startsWith("logs/")));
    assert.ok(plan.archive.treeHash);
    assert.equal(plan.sourceBoundary.format, "server-directory");
    assert.equal(plan.sourceBoundary.noCrossSourceMerge, true);
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});

test("directory metadata identifies version.json and fabric JAR", async () => {
  const base = await mkdtemp(join(tmpdir(), "mc-dir-meta-"));
  try {
    const src = join(base, "pack");
    await mkdir(join(src, "mods"), { recursive: true });
    await writeFile(join(src, "version.json"), JSON.stringify({ id: "26.3", name: "26.3" }));
    execFileSync("python3", ["-c", `
import sys, zipfile
with zipfile.ZipFile(sys.argv[1], "w") as z:
    z.writestr("fabric.mod.json", '{"id":"demo","version":"1.0.0"}')
`, join(src, "mods", "demo.jar")]);
    const plan = await inspectDirectory(src);
    assert.equal(plan.metadata.minecraftVersion.value, "26.3");
    assert.equal(plan.metadata.minecraftVersion.source, "version.json");
    assert.equal(plan.metadata.loader.value, "fabric");
    assert.equal(plan.metadata.loader.source, "jar:mods/demo.jar");
    assert.equal(plan.metadata.componentKinds.mods, 1);
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});

test("directory import seeds eula=false, skips pack consent and logs, and publishes atomically", async () => {
  const { base, src } = await makeSource();
  try {
    const plan = await inspectDirectory(src);
    const dataDir = join(base, "data");
    const instancesRoot = join(dataDir, "instances");
    await mkdir(instancesRoot, { recursive: true });
    const res = await importDirectory({
      plan, instancesRoot, instanceId: "dir-instance", confirmed: true,
    });
    assert.equal(await readFile(join(res.instanceDir, "mods", "demo.jar"), "utf8"), "jar-bytes");
    assert.equal(await readFile(join(res.instanceDir, "config", "demo.toml"), "utf8"), "a=1\n");
    assert.equal(await readFile(join(res.instanceDir, "eula.txt"), "utf8"), "eula=false\n");
    await assert.rejects(stat(join(res.instanceDir, "logs", "old.log")));
    assert.equal(res.eula.adopted, false);
    assert.equal(res.eula.action, "not-copied");
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});

test("directory preflight refuses symlinks and import refuses changed tree", async () => {
  const { base, src } = await makeSource();
  try {
    await symlink("/etc/passwd", join(src, "config", "link"));
    const plan = await inspectDirectory(src);
    assert.equal(plan.status, "blocked");
    assert.ok(plan.blockers.some((b) => b.code === "ARCHIVE_SYMLINK"));

    const clean = await makeSource();
    try {
      const p2 = await inspectDirectory(clean.src);
      await writeFile(join(clean.src, "server.properties"), "motd=changed\n");
      const instancesRoot = join(clean.base, "instances");
      await mkdir(instancesRoot, { recursive: true });
      await assert.rejects(
        importDirectory({ plan: p2, instancesRoot, instanceId: "changed", confirmed: true }),
        (e) => e.code === "DIRECTORY_CHANGED"
      );
    } finally {
      await rm(clean.base, { recursive: true, force: true });
    }
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});
