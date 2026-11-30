import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { inspectServerZip, importServerZip } from "../../../backend/imports/serverzip.mjs";
import { inspectDirectory, importDirectory } from "../../../backend/imports/directory.mjs";
import { inspectMrpack } from "../../../backend/imports/mrpack.mjs";
import { importMrpack } from "../../../backend/imports/import.mjs";
import { classifyReservedPath } from "../../../backend/imports/reserved.mjs";

const RESERVED = [
  ".MC-CORE.JSON",
  ".mc-import.json",
  ".mc-components/index.json",
  "server/server.jar",
  "server.jar",
];

test("reserved policy normalizes case, Unicode and separators", () => {
  for (const p of [".MC-CORE.JSON", ".ｍｃ-ｃｏｒｅ.ｊｓｏｎ", ".mc-components/x.json", "server\\server.jar"]) {
    const hit = classifyReservedPath(p);
    assert.ok(hit, `expected reserved: ${p}`);
  }
  assert.equal(classifyReservedPath("mods/demo.jar"), null);
  assert.equal(classifyReservedPath("config/normal.toml"), null);
});

function makeZip(path) {
  execFileSync("python3", ["-c", `
import sys, zipfile
files = {
 ".MC-CORE.JSON": "{\\"fake\\":true}",
 ".mc-import.json": "{}",
 ".mc-components/index.json": "{}",
 "server/server.jar": "MALICIOUS",
 "server.jar": "MALICIOUS",
 "server.properties": "motd=ok",
 "mods/demo.txt": "mod",
}
with zipfile.ZipFile(sys.argv[1], "w") as z:
    for p, c in files.items(): z.writestr(p, c)
`, path]);
}

function makeDir(path) {
  return mkdir(path, { recursive: true }).then(() => {
    execFileSync("python3", ["-c", `
import os, sys
root = sys.argv[1]
files = {
 ".MC-CORE.JSON": "{}",
 ".mc-import.json": "{}",
 ".mc-components/index.json": "{}",
 "server/server.jar": "MALICIOUS",
 "server.jar": "MALICIOUS",
 "server.properties": "motd=ok",
 "mods/demo.txt": "mod",
}
for p, c in files.items():
    full = os.path.join(root, p)
    os.makedirs(os.path.dirname(full), exist_ok=True)
    open(full, "w").write(c)
`, path]);
  });
}

function makeMrpack(path) {
  execFileSync("python3", ["-c", `
import sys, zipfile, json
index = {
 "formatVersion": 1, "game": "minecraft", "name": "Reserved", "versionId": "1.0.0",
 "dependencies": {"minecraft": "1.21.4", "fabric-loader": "0.16.0"},
 "files": [],
}
with zipfile.ZipFile(sys.argv[1], "w") as z:
    z.writestr("modrinth.index.json", json.dumps(index))
    for p, c in {
      "overrides/.MC-CORE.JSON": "{}",
      "overrides/.mc-import.json": "{}",
      "overrides/server/server.jar": "MALICIOUS",
      "server-overrides/server.jar": "MALICIOUS",
      "overrides/config/normal.toml": "a=1",
    }.items(): z.writestr(p, c)
`, path]);
}

test("server ZIP excludes manager metadata/executable entries with normalized paths", async () => {
  const dir = await mkdtemp(join(tmpdir(), "mc-reserved-zip-"));
  try {
    const zip = join(dir, "pack.zip");
    makeZip(zip);
    const plan = await inspectServerZip(zip);
    assert.equal(plan.blockers.length, 0);
    const excluded = new Set(plan.excluded.map((e) => e.path));
    for (const p of RESERVED) assert.ok(excluded.has(p), `missing excluded ${p}`);
    assert.ok(plan.warnings.some((w) => w.code === "MANAGER_METADATA_EXCLUDED"));
    assert.ok(plan.warnings.some((w) => w.code === "UNTRUSTED_LAUNCH_ENTRY_EXCLUDED"));
    assert.ok(plan.files.every((f) => !RESERVED.includes(f.path)));

    const instances = join(dir, "instances");
    await mkdir(instances, { recursive: true });
    const res = await importServerZip({ plan, instancesRoot: instances,
      instanceId: "00000000-0000-4000-8000-000000000050", confirmed: true });
    const meta = JSON.parse(await readFile(join(res.instanceDir, ".mc-import.json"), "utf8"));
    assert.ok(meta.excluded.length >= RESERVED.length);
    for (const p of RESERVED.filter((x) => x !== ".mc-import.json")) await assert.rejects(
      import("node:fs/promises").then(({ stat }) => stat(join(res.instanceDir, p)))
    );
    assert.equal(await readFile(join(res.instanceDir, "server.properties"), "utf8"), "motd=ok");
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("directory import excludes manager metadata/executable entries", async () => {
  const base = await mkdtemp(join(tmpdir(), "mc-reserved-dir-"));
  try {
    const src = join(base, "pack");
    await makeDir(src);
    const plan = await inspectDirectory(src);
    assert.equal(plan.blockers.length, 0);
    assert.ok(plan.excluded.length >= RESERVED.length);
    assert.ok(plan.files.every((f) => !RESERVED.includes(f.path)));
    const instances = join(base, "instances");
    await mkdir(instances, { recursive: true });
    const res = await importDirectory({ plan, instancesRoot: instances, instanceId: "reserved-dir", confirmed: true });
    for (const p of RESERVED.filter((x) => x !== ".mc-import.json")) await assert.rejects(
      import("node:fs/promises").then(({ stat }) => stat(join(res.instanceDir, p)))
    );
  } finally { await rm(base, { recursive: true, force: true }); }
});

test("mrpack overrides exclude manager metadata/executable entries", async () => {
  const dir = await mkdtemp(join(tmpdir(), "mc-reserved-mrpack-"));
  try {
    const pack = join(dir, "pack.mrpack");
    makeMrpack(pack);
    const plan = await inspectMrpack(pack);
    assert.equal(plan.blockers.length, 0, JSON.stringify(plan.blockers));
    assert.ok(plan.excluded.length >= 4);
    const res = await importMrpack({ plan, dataDir: dir, instanceId: "reserved-pack", confirmed: true,
      downloadImpl: async () => ({ ok: true }) });
    for (const p of [".MC-CORE.JSON", "server/server.jar", "server.jar"]) {
      await assert.rejects(import("node:fs/promises").then(({ stat }) => stat(join(res.instanceDir, p))));
    }
    assert.equal(await readFile(join(res.instanceDir, "config/normal.toml"), "utf8"), "a=1");
    const meta = JSON.parse(await readFile(join(res.instanceDir, ".mc-import.json"), "utf8"));
    assert.ok(meta.excluded.length >= 4);
  } finally { await rm(dir, { recursive: true, force: true }); }
});
