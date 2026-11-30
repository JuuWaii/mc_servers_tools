import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { appendFile, copyFile, mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

import { inspectMrpack } from "../../../backend/imports/mrpack.mjs";
import { importMrpack } from "../../../backend/imports/import.mjs";

const ROOT = fileURLToPath(new URL("../../../", import.meta.url));
const FIXTURES = join(ROOT, ".local", "sources", "test-work", "fixtures-node-import");
const DEMO_BODY = Buffer.from("demo-mod-bytes");

function ensureFixtures() {
  execFileSync("python3", [
    join(ROOT, "tests", "sources", "fixtures", "make_fixtures.py"),
    "--out", FIXTURES,
  ], { stdio: "ignore" });
}
ensureFixtures();

function fixture(name) {
  return join(FIXTURES, name);
}

async function fakeDownload(_url, opts) {
  await writeFile(opts.dest, DEMO_BODY);
  return { ok: true, dest: opts.dest, size: DEMO_BODY.length };
}

test("inspect rejects unsafe archives", async () => {
  const cases = [
    ["traversal.zip", "ARCHIVE_UNSAFE_PATH"],
    ["absolute.zip", "ARCHIVE_UNSAFE_PATH"],
    ["backslash.zip", "ARCHIVE_UNSAFE_PATH"],
    ["symlink.zip", "ARCHIVE_SYMLINK"],
    ["encrypted.zip", "ARCHIVE_ENCRYPTED"],
    ["casecollision.zip", "ARCHIVE_DUPLICATE_PATH"],
    ["bomb.zip", "ARCHIVE_BOMB_SUSPECTED"],
    ["noindex.zip", "MRPACK_INDEX_MISSING"],
    ["badurl.mrpack", "URL_NOT_ALLOWED"],
  ];
  for (const [file, code] of cases) {
    const plan = await inspectMrpack(fixture(file));
    assert.ok(
      plan.blockers.some((b) => b.code === code),
      `${file} should produce ${code}, got ${plan.blockers.map((b) => b.code)}`
    );
  }
});

test("inspect plan keeps EULA warning separate from acceptance", async () => {
  const plan = await inspectMrpack(fixture("eula.mrpack"));
  assert.equal(plan.blockers.length, 0);
  assert.equal(plan.overrides.eulaValue, "true");
  assert.ok(plan.warnings.some((w) => w.code === "PACK_EULA_TRUE"));
  assert.equal(plan.requiresConfirmation, true);
});

test("import requires explicit confirmation", async () => {
  const plan = await inspectMrpack(fixture("valid.mrpack"));
  const dataDir = await mkdtemp(join(tmpdir(), "mc-import-"));
  try {
    await assert.rejects(
      importMrpack({ plan, dataDir, instanceId: "x", confirmed: false }),
      (e) => e.code === "IMPORT_CONFIRMATION_REQUIRED"
    );
  } finally {
    await rm(dataDir, { recursive: true, force: true });
  }
});

test("import commits atomically into a new instance", async () => {
  const plan = await inspectMrpack(fixture("valid.mrpack"));
  const dataDir = await mkdtemp(join(tmpdir(), "mc-import-"));
  try {
    const res = await importMrpack({
      plan, dataDir, instanceId: "valid", confirmed: true, downloadImpl: fakeDownload,
    });
    assert.equal(res.ok, true);
    assert.equal(await readFile(join(res.instanceDir, "mods", "demo.jar"), "utf8"), DEMO_BODY.toString());
    const meta = JSON.parse(await readFile(join(res.instanceDir, ".mc-import.json"), "utf8"));
    assert.equal(meta.eula.found || false, false);
    assert.equal(meta.files.length, 2); // downloaded mod + real override
    assert.match(meta.manifestSha256, /^[0-9a-f]{64}$/);
    assert.match(meta.archiveSha256, /^[0-9a-f]{64}$/);
    for (const f of meta.files) {
      const actual = createHash("sha256").update(await readFile(join(res.instanceDir, f.path))).digest("hex");
      assert.equal(actual, f.sha256, `actual manifest hash mismatch for ${f.path}`);
    }
    assert.ok((await stat(res.instanceDir)).isDirectory());
  } finally {
    await rm(dataDir, { recursive: true, force: true });
  }
});

test("mrpack archive swapped after inspect is rejected before commit", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "mc-import-"));
  try {
    const archive = join(dataDir, "pack.mrpack");
    await copyFile(fixture("valid.mrpack"), archive);
    const plan = await inspectMrpack(archive);
    await copyFile(fixture("eula.mrpack"), archive);
    await assert.rejects(
      importMrpack({ plan, dataDir, instanceId: "swapped", confirmed: true, downloadImpl: fakeDownload }),
      (e) => e.code === "ARCHIVE_CHANGED"
    );
    assert.deepEqual((await readdir(join(dataDir, "instances"))).filter((n) => n !== ".staging"), []);
    assert.deepEqual(await readdir(join(dataDir, "instances", ".staging")), []);
  } finally {
    await rm(dataDir, { recursive: true, force: true });
  }
});

test("import initializes fresh eula=false instead of copying pack consent", async () => {
  const plan = await inspectMrpack(fixture("eula.mrpack"));
  const dataDir = await mkdtemp(join(tmpdir(), "mc-import-"));
  try {
    const res = await importMrpack({
      plan, dataDir, instanceId: "eula", confirmed: true, downloadImpl: fakeDownload,
    });
    assert.equal(await readFile(join(res.instanceDir, "eula.txt"), "utf8"), "eula=false\n");
    const meta = JSON.parse(await readFile(join(res.instanceDir, ".mc-import.json"), "utf8"));
    assert.equal(meta.eula.found, true);
    assert.equal(meta.eula.value, "true");
    assert.equal(meta.eula.adopted, false);
    assert.equal(meta.eula.action, "not-copied");
  } finally {
    await rm(dataDir, { recursive: true, force: true });
  }
});

test("cancel leaves no instance and no staging", async () => {
  const plan = await inspectMrpack(fixture("valid.mrpack"));
  const dataDir = await mkdtemp(join(tmpdir(), "mc-import-"));
  const controller = new AbortController();
  controller.abort();
  try {
    await assert.rejects(
      importMrpack({
        plan, dataDir, instanceId: "canceled", confirmed: true,
        signal: controller.signal, downloadImpl: fakeDownload,
      }),
      (e) => e.code === "CANCELED"
    );
    await assert.rejects(stat(join(dataDir, "instances", "canceled")));
  } finally {
    await rm(dataDir, { recursive: true, force: true });
  }
});

test("blockers prevent import; existing instance is not overwritten", async () => {
  const bomb = await inspectMrpack(fixture("bomb.zip"));
  const dataDir = await mkdtemp(join(tmpdir(), "mc-import-"));
  try {
    await assert.rejects(
      importMrpack({ plan: bomb, dataDir, instanceId: "bomb", confirmed: true }),
      (e) => e.code === "IMPORT_BLOCKED"
    );
    const plan = await inspectMrpack(fixture("valid.mrpack"));
    await importMrpack({ plan, dataDir, instanceId: "dup", confirmed: true, downloadImpl: fakeDownload });
    await assert.rejects(
      importMrpack({ plan, dataDir, instanceId: "dup", confirmed: true, downloadImpl: fakeDownload }),
      (e) => e.code === "INSTANCE_EXISTS"
    );
  } finally {
    await rm(dataDir, { recursive: true, force: true });
  }
});

test("import can replace an empty runtime-created skeleton root", async () => {
  const plan = await inspectMrpack(fixture("valid.mrpack"));
  const dataDir = await mkdtemp(join(tmpdir(), "mc-import-"));
  try {
    const root = join(dataDir, "instances", "skeleton");
    for (const d of ["server", "world", "mods", "config", "logs"]) {
      await mkdir(join(root, d), { recursive: true });
    }
    const res = await importMrpack({
      plan, dataDir, instanceId: "skeleton", confirmed: true,
      allowExistingEmptyRoot: true, downloadImpl: fakeDownload,
    });
    assert.equal(await readFile(join(res.instanceDir, "mods", "demo.jar"), "utf8"), DEMO_BODY.toString());
    const names = await readdir(join(dataDir, "instances"));
    assert.ok(!names.some((n) => n.startsWith("skeleton.preimport-")));
  } finally {
    await rm(dataDir, { recursive: true, force: true });
  }
});

test("import refuses a non-empty existing root", async () => {
  const plan = await inspectMrpack(fixture("valid.mrpack"));
  const dataDir = await mkdtemp(join(tmpdir(), "mc-import-"));
  try {
    const root = join(dataDir, "instances", "dirty");
    await mkdir(root, { recursive: true });
    await writeFile(join(root, "server.properties"), "motd=user\n");
    await assert.rejects(
      importMrpack({
        plan, dataDir, instanceId: "dirty", confirmed: true,
        allowExistingEmptyRoot: true, downloadImpl: fakeDownload,
      }),
      (e) => e.code === "INSTANCE_NOT_EMPTY"
    );
  } finally {
    await rm(dataDir, { recursive: true, force: true });
  }
});

test("archive changed after inspect aborts before commit", async () => {
  const plan = await inspectMrpack(fixture("valid.mrpack"));
  const dataDir = await mkdtemp(join(tmpdir(), "mc-import-"));
  try {
    const changed = join(dataDir, "changed.mrpack");
    await copyFile(fixture("valid.mrpack"), changed);
    const st = await stat(changed);
    plan.archive = { path: changed, size: st.size, sha256: "0".repeat(64) };
    await assert.rejects(
      importMrpack({
        plan, dataDir, instanceId: "toctou", confirmed: true,
        downloadImpl: async (_url, opts) => { await writeFile(opts.dest, DEMO_BODY); return { ok: true }; },
      }),
      (e) => e.code === "ARCHIVE_CHANGED"
    );
    await assert.rejects(stat(join(dataDir, "instances", "toctou")));
  } finally {
    await rm(dataDir, { recursive: true, force: true });
  }
});

test("mid-download cancel removes staging and leaves no instance", async () => {
  const plan = await inspectMrpack(fixture("valid.mrpack"));
  const dataDir = await mkdtemp(join(tmpdir(), "mc-import-"));
  const controller = new AbortController();
  try {
    const downloadImpl = async (_url, opts) => {
      controller.abort();
      throw Object.assign(new Error("canceled by fixture"), { code: "CANCELED" });
    };
    await assert.rejects(
      importMrpack({
        plan, dataDir, instanceId: "mid-cancel", confirmed: true,
        signal: controller.signal, downloadImpl,
      }),
      (e) => e.code === "CANCELED"
    );
    await assert.rejects(stat(join(dataDir, "instances", "mid-cancel")));
    const staging = join(dataDir, "instances", ".staging");
    const names = await import("node:fs/promises").then((fs) => fs.readdir(staging).catch(() => []));
    assert.deepEqual(names, []);
  } finally {
    await rm(dataDir, { recursive: true, force: true });
  }
});

test("real mrpack sample inspects with 11 files and EULA warning", async (t) => {
  const sample = join(ROOT, ".local", "sources", "artifacts", "server-optimization-26.3-1.0.mrpack");
  try {
    await stat(sample);
  } catch {
    t.skip("real sample not downloaded");
    return;
  }
  const plan = await inspectMrpack(sample);
  assert.equal(plan.blockers.length, 0);
  assert.equal(plan.files.length, 11);
  assert.equal(plan.game.minecraft, "26.3");
  assert.equal(plan.loader.kind, "fabric-loader");
  assert.equal(plan.loader.version, "0.20.1");
  assert.ok(plan.warnings.some((w) => w.code === "PACK_EULA_TRUE"));
});
