// Round28: component rollback must restore the complete immutable prior state.
// Unit-only: synthetic ZIPs, no JAR/MC execution, no network/user data.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, isAbsolute, join } from "node:path";
import test from "node:test";

import {
  installComponent, listComponents, rollbackComponent, setComponentEnabled, upgradeLocalComponent,
} from "../../../backend/components/install.mjs";
import { inspectJar } from "../../../backend/components/jar.mjs";
import { assertComponentJournalClear, writeJournal } from "../../../backend/components/crash-journal.mjs";

const sha = (buf) => createHash("sha256").update(buf).digest("hex");

function makeJar(path, version, payload) {
  execFileSync("python3", ["-c", `
import sys, zipfile
with zipfile.ZipFile(sys.argv[1], "w") as z:
    z.writestr("plugin.yml", "name: MetaDemo\\nversion: " + sys.argv[2] + "\\nmain: demo.Main\\n")
    z.writestr("demo/payload.txt", sys.argv[3] + "\\n")
`, path, version, payload]);
}
async function sha1hex(buf) { return createHash("sha1").update(buf).digest("hex"); }
async function sha512hex(buf) { return createHash("sha512").update(buf).digest("hex"); }

async function fixture(label) {
  const base = await mkdtemp(join(tmpdir(), `mc-comp-meta-${label}-`));
  const instanceRoot = join(base, "instance");
  const v1Path = join(base, "v1.jar");
  const v2Path = join(base, "v2.jar");
  makeJar(v1Path, "1.0.0", "v1");
  makeJar(v2Path, "2.0.0", "v2");
  const v1 = await readFile(v1Path);
  const v2 = await readFile(v2Path);
  return { base, instanceRoot, v1Path, v2Path, v1, v2 };
}
function component(source = "local") {
  return {
    source,
    project: { id: "meta-demo", slug: "meta-demo", license: { id: "MIT" } },
    license: { id: "MIT" },
    version: "1.0.0",
  };
}
async function installV1({ instanceRoot, v1Path, v1, descriptor, source = "local", artifact = null }) {
  const comp = { ...component(source), version: "1.0.0", descriptor, artifact };
  return installComponent({
    instanceRoot, kind: "plugin", sourcePath: v1Path, fileName: "meta-demo.jar",
    sha256: sha(v1), size: v1.length, component: comp,
  });
}
async function upgradeV2({ instanceRoot, v2Path, v2, descriptor }) {
  return upgradeLocalComponent({
    instanceRoot, id: "local:meta-demo", sourcePath: v2Path, fileName: "meta-demo.jar",
    sha256: sha(v2), size: v2.length, descriptor,
  });
}
async function readIndex(root) {
  return JSON.parse(await readFile(join(root, ".mc-components", "index.json"), "utf8"));
}
async function writeIndex(root, index) {
  await writeFile(join(root, ".mc-components", "index.json"), JSON.stringify(index, null, 2) + "\n");
}

test("v1→v2→v1 restores version/size/descriptor/enabled/path and relative backup refs", async () => {
  const f = await fixture("toggle");
  try {
    const d1 = await inspectJar(f.v1Path);
    const d2 = await inspectJar(f.v2Path);
    const installed = await installV1({ ...f, descriptor: d1, source: "local" });
    assert.equal(installed.version, "1.0.0");
    const disabled = await setComponentEnabled({ instanceRoot: f.instanceRoot, id: installed.id, enabled: false });
    assert.equal(disabled.path, "plugins/meta-demo.jar.disabled");
    const up = await upgradeV2({ ...f, descriptor: d2 });
    assert.equal(up.version, "2.0.0");
    assert.equal(up.path, "plugins/meta-demo.jar.disabled", "disabled path must stay exact");
    const upgradeHistory = up.history.at(-1);
    assert.ok(upgradeHistory.priorState, "upgrade must capture prior state");
    assert.equal(upgradeHistory.priorState.version, "1.0.0");
    assert.equal(upgradeHistory.priorState.size, f.v1.length);
    assert.equal(upgradeHistory.priorState.enabled, false);
    assert.equal(upgradeHistory.priorState.path, "plugins/meta-demo.jar.disabled");
    assert.ok(upgradeHistory.backupPath && !isAbsolute(upgradeHistory.backupPath));
    assert.ok(upgradeHistory.backupPath.startsWith(".mc-backups/components/"));
    assert.ok((await stat(join(f.instanceRoot, upgradeHistory.backupPath))).isFile());
    const archiveSize = (await stat(join(f.instanceRoot, upgradeHistory.backupPath))).size;
    assert.equal(archiveSize, f.v1.length);

    const rolled = await rollbackComponent({ instanceRoot: f.instanceRoot, id: installed.id });
    assert.equal(rolled.sha256, sha(f.v1));
    assert.equal(rolled.version, "1.0.0");
    assert.equal(rolled.size, f.v1.length);
    assert.equal(rolled.descriptor.version, "1.0.0");
    assert.equal(rolled.enabled, false);
    assert.equal(rolled.path, "plugins/meta-demo.jar.disabled");
    assert.equal(await readFile(join(f.instanceRoot, rolled.path)) instanceof Buffer, true);
    assert.equal(sha(await readFile(join(f.instanceRoot, rolled.path))), sha(f.v1));
    assert.equal(rolled.history.at(-1).action, "rollback");
    assert.equal(rolled.history.at(-1).state.version, "1.0.0");
    assert.equal(rolled.history.at(-1).state.sha256, sha(f.v1));

    // V1→V2 again must still work after rollback.
    const up2 = await upgradeV2({ ...f, descriptor: d2 });
    assert.equal(up2.version, "2.0.0");
    const rolled2 = await rollbackComponent({ instanceRoot: f.instanceRoot, id: installed.id });
    assert.equal(rolled2.version, "1.0.0");
    assert.equal(rolled2.sha256, sha(f.v1));
  } finally { await rm(f.base, { recursive: true, force: true }); }
});

test("legacy history without priorState derives only verified bytes/descriptor and clears provenance", async () => {
  const f = await fixture("legacy");
  try {
    const d1 = await inspectJar(f.v1Path);
    const d2 = await inspectJar(f.v2Path);
    const installed = await installV1({ ...f, descriptor: d1, source: "local" });
    await upgradeV2({ ...f, descriptor: d2 });
    const index = await readIndex(f.instanceRoot);
    const h = index.components[installed.id].history;
    delete h.at(-1).priorState;
    delete h.at(-1).state;
    delete h.at(-2).state;
    await writeIndex(f.instanceRoot, index);
    const rolled = await rollbackComponent({ instanceRoot: f.instanceRoot, id: installed.id });
    assert.equal(rolled.sha256, sha(f.v1));
    assert.equal(rolled.version, "1.0.0");
    assert.equal(rolled.size, f.v1.length);
    assert.equal(rolled.descriptor.version, "1.0.0");
    assert.equal(rolled.source, null);
    assert.equal(rolled.project, null);
    assert.equal(rolled.license, null);
    assert.equal(rolled.artifact, null);
    assert.equal(rolled.unverified, true);
    assert.equal(rolled.history.at(-1).state.provenance, "legacy-derived-unknown");
  } finally { await rm(f.base, { recursive: true, force: true }); }
});

test("priorState mismatch refuses without mutating bytes/index", async () => {
  const f = await fixture("mismatch");
  try {
    const d1 = await inspectJar(f.v1Path);
    const d2 = await inspectJar(f.v2Path);
    const installed = await installV1({ ...f, descriptor: d1, source: "local" });
    await upgradeV2({ ...f, descriptor: d2 });
    const index = await readIndex(f.instanceRoot);
    index.components[installed.id].history.at(-1).priorState.size += 1;
    await writeIndex(f.instanceRoot, index);
    const beforeBytes = await readFile(join(f.instanceRoot, "plugins/meta-demo.jar"));
    const beforeIndex = await readFile(join(f.instanceRoot, ".mc-components/index.json"), "utf8");
    await assert.rejects(
      rollbackComponent({ instanceRoot: f.instanceRoot, id: installed.id }),
      (e) => e.code === "COMPONENT_ROLLBACK_AMBIGUOUS",
    );
    assert.deepEqual(await readFile(join(f.instanceRoot, "plugins/meta-demo.jar")), beforeBytes);
    assert.equal(await readFile(join(f.instanceRoot, ".mc-components/index.json"), "utf8"), beforeIndex);
  } finally { await rm(f.base, { recursive: true, force: true }); }
});

test("tampered live bytes fail closed before snapshot/write", async () => {
  const f = await fixture("tamper");
  try {
    const d1 = await inspectJar(f.v1Path);
    const d2 = await inspectJar(f.v2Path);
    const installed = await installV1({ ...f, descriptor: d1, source: "local" });
    await upgradeV2({ ...f, descriptor: d2 });
    await writeFile(join(f.instanceRoot, "plugins/meta-demo.jar"), "tampered");
    const beforeIndex = await readFile(join(f.instanceRoot, ".mc-components/index.json"), "utf8");
    await assert.rejects(
      rollbackComponent({ instanceRoot: f.instanceRoot, id: installed.id }),
      (e) => e.code === "COMPONENT_STATE_DRIFT",
    );
    assert.equal(await readFile(join(f.instanceRoot, "plugins/meta-demo.jar"), "utf8"), "tampered");
    assert.equal(await readFile(join(f.instanceRoot, ".mc-components/index.json"), "utf8"), beforeIndex);
  } finally { await rm(f.base, { recursive: true, force: true }); }
});

test("artifact receipt normalizes URL/hash and drops unprovable URL/query/port/credentials", async () => {
  const f = await fixture("artifact");
  try {
    const d1 = await inspectJar(f.v1Path);
    const payload = await readFile(f.v1Path);
    const good = {
      url: "https://cdn.modrinth.com/data/meta/versions/1/file.jar",
      fileName: "file.jar", size: payload.length,
      hashes: { sha1: await sha1hex(payload), sha256: sha(payload), sha512: await sha512hex(payload) },
      upstream: { projectId: "meta", versionId: "v1", fileId: "1" },
    };
    const installed = await installV1({ ...f, descriptor: d1, source: "modrinth", artifact: good });
    assert.equal(installed.artifact.url, good.url);
    assert.equal(installed.artifact.hashes.sha1, good.hashes.sha1);
    const index = await readIndex(f.instanceRoot);
    assert.equal(index.components[installed.id].history.at(-1).state.artifact.url, good.url);
    const badCases = [
      { ...good, url: "https://cdn.modrinth.com/data/file.jar?token=secret" },
      { ...good, url: "https://cdn.modrinth.com:444/data/file.jar" },
      { ...good, url: "https://user:pass@cdn.modrinth.com/data/file.jar" },
      { ...good, url: "https://evil.example/file.jar" },
      { ...good, hashes: { ...good.hashes, sha256: "abcd" } },
    ];
    for (const [i, bad] of badCases.entries()) {
      const other = await installComponent({
        instanceRoot: join(f.base, `instance-${i}`), kind: "plugin",
        sourcePath: f.v1Path, fileName: "file.jar", sha256: sha(payload), size: payload.length,
        component: { ...component("modrinth"), descriptor: d1, artifact: bad },
      });
      if (i === badCases.length - 1) {
        assert.equal(other.artifact?.url, good.url);
        assert.equal(other.artifact?.hashes?.sha256, undefined, "bad length hash must drop");
      } else {
        assert.equal(other.artifact?.url, undefined, `bad URL candidate ${i} must drop URL`);
      }
      assert.equal(other.artifact?.hashes?.sha1, good.hashes.sha1);
    }
  } finally { await rm(f.base, { recursive: true, force: true }); }
});

test("rollback index failure restores verified current bytes and leaves archive", async () => {
  const f = await fixture("fault");
  try {
    const d1 = await inspectJar(f.v1Path);
    const d2 = await inspectJar(f.v2Path);
    const installed = await installV1({ ...f, descriptor: d1, source: "local" });
    const up = await upgradeV2({ ...f, descriptor: d2 });
    const current = await readFile(join(f.instanceRoot, "plugins/meta-demo.jar"));
    const indexBefore = await readFile(join(f.instanceRoot, ".mc-components/index.json"), "utf8");
    const err = await rollbackComponent({
      instanceRoot: f.instanceRoot, id: installed.id,
      writeIndexImpl: async () => { throw Object.assign(new Error("index failed"), { code: "EIO" }); },
    }).catch((e) => e);
    assert.equal(err.code, "EIO");
    assert.deepEqual(await readFile(join(f.instanceRoot, "plugins/meta-demo.jar")), current);
    assert.equal(await readFile(join(f.instanceRoot, ".mc-components/index.json"), "utf8"), indexBefore);
    assert.ok((await stat(join(f.instanceRoot, up.history.at(-1).backupPath))).isFile());
  } finally { await rm(f.base, { recursive: true, force: true }); }
});

test("post-upgrade disable: rollback keeps current .disabled path, restores V1 artifact", async () => {
  const f = await fixture("disable-after-upgrade");
  try {
    const d1 = await inspectJar(f.v1Path);
    const d2 = await inspectJar(f.v2Path);
    const installed = await installV1({ ...f, descriptor: d1, source: "local" });
    await upgradeV2({ ...f, descriptor: d2 });
    const disabled = await setComponentEnabled({ instanceRoot: f.instanceRoot, id: installed.id, enabled: false });
    assert.equal(disabled.path, "plugins/meta-demo.jar.disabled");
    const rolled = await rollbackComponent({ instanceRoot: f.instanceRoot, id: installed.id });
    assert.equal(rolled.path, "plugins/meta-demo.jar.disabled");
    assert.equal(rolled.file, "meta-demo.jar");
    assert.equal(rolled.enabled, false);
    assert.equal(rolled.version, "1.0.0");
    assert.equal(rolled.size, f.v1.length);
    assert.equal(rolled.descriptor.version, "1.0.0");
    assert.equal(rolled.sha256, sha(f.v1));
    assert.equal(rolled.history.at(-1).state.path, "plugins/meta-demo.jar.disabled");
    assert.equal(rolled.history.at(-1).state.version, "1.0.0");
    assert.equal(rolled.history.at(-1).state.enabled, false);
    const target = join(f.instanceRoot, "plugins/meta-demo.jar.disabled");
    assert.equal(((await stat(target)).mode & 0o111), 0, "restored component must be nonexec");
    assert.deepEqual(await readFile(target), f.v1);
    await assert.rejects(stat(join(f.instanceRoot, "plugins/meta-demo.jar")), (e) => e.code === "ENOENT");
  } finally { await rm(f.base, { recursive: true, force: true }); }
});

test("legacy enabled→disabled and disabled→enabled rollback use current path and clear provenance", async () => {
  for (const direction of ["enabled→disabled", "disabled→enabled"]) {
    const f = await fixture(`legacy-${direction}`);
    try {
      const d1 = await inspectJar(f.v1Path);
      const d2 = await inspectJar(f.v2Path);
      const installed = await installV1({ ...f, descriptor: d1, source: "local" });
      if (direction === "disabled→enabled") await setComponentEnabled({ instanceRoot: f.instanceRoot, id: installed.id, enabled: false });
      await upgradeV2({ ...f, descriptor: d2 });
      if (direction === "enabled→disabled") await setComponentEnabled({ instanceRoot: f.instanceRoot, id: installed.id, enabled: false });
      if (direction === "disabled→enabled") await setComponentEnabled({ instanceRoot: f.instanceRoot, id: installed.id, enabled: true });
      const index = await readIndex(f.instanceRoot);
      for (const h of index.components[installed.id].history) { delete h.priorState; delete h.state; }
      await writeIndex(f.instanceRoot, index);
      const expectedPath = direction === "enabled→disabled" ? "plugins/meta-demo.jar.disabled" : "plugins/meta-demo.jar";
      const expectedEnabled = direction === "disabled→enabled";
      const rolled = await rollbackComponent({ instanceRoot: f.instanceRoot, id: installed.id });
      assert.equal(rolled.path, expectedPath);
      assert.equal(rolled.enabled, expectedEnabled);
      assert.equal(rolled.version, "1.0.0");
      assert.equal(rolled.size, f.v1.length);
      assert.equal(rolled.descriptor.version, "1.0.0");
      assert.equal(rolled.source, null);
      assert.equal(rolled.project, null);
      assert.equal(rolled.license, null);
      assert.equal(rolled.artifact, null);
      assert.equal(rolled.history.at(-1).state.provenance, "legacy-derived-unknown");
      assert.deepEqual(await readFile(join(f.instanceRoot, expectedPath)), f.v1);
    } finally { await rm(f.base, { recursive: true, force: true }); }
  }
});

test("different logical prior artifact refuses without mutation", async () => {
  const f = await fixture("logical-mismatch");
  try {
    const d1 = await inspectJar(f.v1Path);
    const d2 = await inspectJar(f.v2Path);
    const installed = await installV1({ ...f, descriptor: d1, source: "local" });
    await upgradeV2({ ...f, descriptor: d2 });
    const index = await readIndex(f.instanceRoot);
    index.components[installed.id].history.at(-1).priorState.descriptor.name = "OtherPlugin";
    await writeIndex(f.instanceRoot, index);
    const before = await readFile(join(f.instanceRoot, "plugins/meta-demo.jar"));
    await assert.rejects(rollbackComponent({ instanceRoot: f.instanceRoot, id: installed.id }), (e) => e.code === "COMPONENT_ROLLBACK_AMBIGUOUS");
    assert.deepEqual(await readFile(join(f.instanceRoot, "plugins/meta-demo.jar")), before);
  } finally { await rm(f.base, { recursive: true, force: true }); }
});

test("rollback journal intent/committed and incomplete intent gate (no auto reconcile)", async () => {
  const f = await fixture("journal");
  const dataDir = join(f.base, "data");
  const instanceId = randomUUID();
  const componentId = "local:meta-demo";
  try {
    await mkdir(dataDir, { recursive: true });
    const d1 = await inspectJar(f.v1Path);
    const d2 = await inspectJar(f.v2Path);
    const installed = await installV1({ ...f, descriptor: d1, source: "local" });
    await upgradeV2({ ...f, descriptor: d2 });
    const makeJournal = () => ({
      intent: (record) => writeJournal({ dataDir, journal: { ...record, instanceId, componentId, kind: "plugin", operationId: "diag-rollback", phase: "intent" } }),
      committed: (record) => writeJournal({ dataDir, journal: { ...record, instanceId, componentId, kind: "plugin", operationId: "diag-rollback", phase: "committed" } }),
    });
    const rolled = await rollbackComponent({ instanceRoot: f.instanceRoot, id: installed.id, journal: makeJournal() });
    assert.equal(rolled.version, "1.0.0");
    const dir = join(dataDir, "components-journal", instanceId);
    const records = await Promise.all((await readdir(dir)).filter((n) => n.endsWith(".json")).map(async (n) => JSON.parse(await readFile(join(dir, n), "utf8"))));
    assert.ok(records.some((r) => r.phase === "intent"));
    assert.ok(records.some((r) => r.phase === "committed"));
    assert.ok(records.every((r) => r.instanceId === instanceId && r.componentId === componentId && r.kind === "plugin"));

    // Fault after intent / before index: in-process restore, but intent remains and gate blocks.
    await upgradeV2({ ...f, descriptor: d2 });
    const before = await readFile(join(f.instanceRoot, "plugins/meta-demo.jar"));
    const err = await rollbackComponent({
      instanceRoot: f.instanceRoot, id: installed.id, journal: makeJournal(),
      writeIndexImpl: async () => { throw Object.assign(new Error("index failed"), { code: "EIO" }); },
    }).catch((e) => e);
    assert.equal(err.code, "EIO");
    assert.deepEqual(await readFile(join(f.instanceRoot, "plugins/meta-demo.jar")), before);
    const records2 = await Promise.all((await readdir(dir)).filter((n) => n.endsWith(".json")).map(async (n) => JSON.parse(await readFile(join(dir, n), "utf8"))));
    assert.ok(records2.some((r) => r.phase === "intent" && !r.intentTxnId));
    await assert.rejects(assertComponentJournalClear({ dataDir, instanceId }), (e) => e.code === "COMPONENT_JOURNAL_INCOMPLETE");
  } finally { await rm(f.base, { recursive: true, force: true }); }
});


test("terminal journal failure after index commit preserves committed state and leaves intent", async () => {
  const f = await fixture("journal-terminal-fail");
  const dataDir = join(f.base, "data");
  const instanceId = randomUUID();
  const componentId = "local:meta-demo";
  try {
    await mkdir(dataDir, { recursive: true });
    const d1 = await inspectJar(f.v1Path);
    const d2 = await inspectJar(f.v2Path);
    const installed = await installV1({ ...f, descriptor: d1, source: "local" });
    await upgradeV2({ ...f, descriptor: d2 });
    const journal = {
      intent: (record) => writeJournal({ dataDir, journal: { ...record, instanceId, componentId, kind: "plugin", operationId: "diag-terminal", phase: "intent" } }),
      committed: async () => { throw Object.assign(new Error("terminal write failed"), { code: "EIO" }); },
    };
    const err = await rollbackComponent({ instanceRoot: f.instanceRoot, id: installed.id, journal }).catch((e) => e);
    assert.equal(err.code, "EIO");
    // Index committed to V1 and must NOT be silently restored to V2 after terminal failure.
    assert.equal((await listComponents(f.instanceRoot))[installed.id].version, "1.0.0");
    assert.deepEqual(await readFile(join(f.instanceRoot, "plugins/meta-demo.jar")), f.v1);
    const dir = join(dataDir, "components-journal", instanceId);
    const phases = (await readdir(dir)).filter((n) => n.endsWith(".json")).map((n) => n);
    const records = await Promise.all(phases.map(async (n) => JSON.parse(await readFile(join(dir, n), "utf8"))));
    assert.ok(records.some((r) => r.phase === "intent"));
    assert.ok(!records.some((r) => r.phase === "committed"));
    await assert.rejects(assertComponentJournalClear({ dataDir, instanceId }), (e) => e.code === "COMPONENT_JOURNAL_INCOMPLETE");
  } finally { await rm(f.base, { recursive: true, force: true }); }
});

test("sequential double rollback fails before any archive/index/journal write", async () => {
  const f = await fixture("double-rollback");
  const dataDir = join(f.base, "data");
  const instanceId = randomUUID();
  const componentId = "local:meta-demo";
  try {
    await mkdir(dataDir, { recursive: true });
    const d1 = await inspectJar(f.v1Path);
    const d2 = await inspectJar(f.v2Path);
    const installed = await installV1({ ...f, descriptor: d1, source: "local" });
    await upgradeV2({ ...f, descriptor: d2 });
    const journal = {
      intent: (record) => writeJournal({ dataDir, journal: { ...record, instanceId, componentId, kind: "plugin", operationId: "diag-double", phase: "intent" } }),
      committed: (record) => writeJournal({ dataDir, journal: { ...record, instanceId, componentId, kind: "plugin", operationId: "diag-double", phase: "committed" } }),
    };
    await rollbackComponent({ instanceRoot: f.instanceRoot, id: installed.id, journal });
    const indexBefore = await readFile(join(f.instanceRoot, ".mc-components/index.json"), "utf8");
    const bytesBefore = await readFile(join(f.instanceRoot, "plugins/meta-demo.jar"));
    const archivesBefore = (await readdir(join(f.instanceRoot, ".mc-backups", "components"))).sort();
    const journalDir = join(dataDir, "components-journal", instanceId);
    const journalBefore = (await readdir(journalDir)).filter((n) => n.endsWith(".json")).sort();
    await assert.rejects(
      rollbackComponent({ instanceRoot: f.instanceRoot, id: installed.id, journal }),
      (e) => e.code === "COMPONENT_NO_BACKUP",
    );
    assert.equal(await readFile(join(f.instanceRoot, ".mc-components/index.json"), "utf8"), indexBefore);
    assert.deepEqual(await readFile(join(f.instanceRoot, "plugins/meta-demo.jar")), bytesBefore);
    assert.deepEqual((await readdir(join(f.instanceRoot, ".mc-backups", "components"))).sort(), archivesBefore);
    assert.deepEqual((await readdir(journalDir)).filter((n) => n.endsWith(".json")).sort(), journalBefore);
  } finally { await rm(f.base, { recursive: true, force: true }); }
});

test("enable after rollback still rejected; fresh upgrade after rollback is allowed", async () => {
  const f = await fixture("fresh-upgrade");
  try {
    const d1 = await inspectJar(f.v1Path);
    const d2 = await inspectJar(f.v2Path);
    const installed = await installV1({ ...f, descriptor: d1, source: "local" });
    await upgradeV2({ ...f, descriptor: d2 });
    await setComponentEnabled({ instanceRoot: f.instanceRoot, id: installed.id, enabled: false });
    const first = await rollbackComponent({ instanceRoot: f.instanceRoot, id: installed.id });
    assert.equal(first.version, "1.0.0");
    assert.equal(first.enabled, false);
    // enable is a deployment event, not a new artifact checkpoint; consumed rollback remains consumed.
    await setComponentEnabled({ instanceRoot: f.instanceRoot, id: installed.id, enabled: true });
    await assert.rejects(rollbackComponent({ instanceRoot: f.instanceRoot, id: installed.id }), (e) => e.code === "COMPONENT_NO_BACKUP");
    // A fresh upgrade creates a new checkpoint and can be rolled back.
    const up = await upgradeV2({ ...f, descriptor: d2 });
    assert.equal(up.version, "2.0.0");
    const second = await rollbackComponent({ instanceRoot: f.instanceRoot, id: installed.id });
    assert.equal(second.version, "1.0.0");
    assert.equal(second.enabled, true);
    assert.deepEqual(await readFile(join(f.instanceRoot, "plugins/meta-demo.jar")), f.v1);
  } finally { await rm(f.base, { recursive: true, force: true }); }
});

test("stale current descriptor metadata (same identity) fails closed without writes", async () => {
  const f = await fixture("stale-current-descriptor");
  try {
    const d1 = await inspectJar(f.v1Path);
    const d2 = await inspectJar(f.v2Path);
    const installed = await installV1({ ...f, descriptor: d1, source: "local" });
    await upgradeV2({ ...f, descriptor: d2 });
    const index = await readIndex(f.instanceRoot);
    index.components[installed.id].descriptor.version = "9.9.9";
    await writeIndex(f.instanceRoot, index);
    const indexBefore = await readFile(join(f.instanceRoot, ".mc-components/index.json"), "utf8");
    const bytesBefore = await readFile(join(f.instanceRoot, "plugins/meta-demo.jar"));
    const archivesBefore = (await readdir(join(f.instanceRoot, ".mc-backups", "components"))).sort();
    await assert.rejects(
      rollbackComponent({ instanceRoot: f.instanceRoot, id: installed.id }),
      (e) => e.code === "COMPONENT_STATE_DRIFT",
    );
    assert.equal(await readFile(join(f.instanceRoot, ".mc-components/index.json"), "utf8"), indexBefore);
    assert.deepEqual(await readFile(join(f.instanceRoot, "plugins/meta-demo.jar")), bytesBefore);
    assert.deepEqual((await readdir(join(f.instanceRoot, ".mc-backups", "components"))).sort(), archivesBefore);
  } finally { await rm(f.base, { recursive: true, force: true }); }
});

test("stale current descriptor logical identity mismatch fails closed before archive/journal", async () => {
  const f = await fixture("stale-current-identity");
  try {
    const d1 = await inspectJar(f.v1Path);
    const d2 = await inspectJar(f.v2Path);
    const installed = await installV1({ ...f, descriptor: d1, source: "local" });
    await upgradeV2({ ...f, descriptor: d2 });
    const index = await readIndex(f.instanceRoot);
    index.components[installed.id].descriptor.name = "DifferentLogicalIdentity";
    await writeIndex(f.instanceRoot, index);
    const indexBefore = await readFile(join(f.instanceRoot, ".mc-components/index.json"), "utf8");
    const bytesBefore = await readFile(join(f.instanceRoot, "plugins/meta-demo.jar"));
    const archivesBefore = (await readdir(join(f.instanceRoot, ".mc-backups", "components"))).sort();
    await assert.rejects(
      rollbackComponent({ instanceRoot: f.instanceRoot, id: installed.id }),
      (e) => e.code === "COMPONENT_STATE_DRIFT",
    );
    assert.equal(await readFile(join(f.instanceRoot, ".mc-components/index.json"), "utf8"), indexBefore);
    assert.deepEqual(await readFile(join(f.instanceRoot, "plugins/meta-demo.jar")), bytesBefore);
    assert.deepEqual((await readdir(join(f.instanceRoot, ".mc-backups", "components"))).sort(), archivesBefore);
  } finally { await rm(f.base, { recursive: true, force: true }); }
});
