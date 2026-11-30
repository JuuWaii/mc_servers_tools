import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { inspectRecoveryPlan } from "../../../backend/components/recovery-plan.mjs";
import { writeJournal } from "../../../backend/components/crash-journal.mjs";

const oldBody = "OLD-PLUGIN";
const newBody = "NEW-PLUGIN";
const oldSha = createHash("sha256").update(oldBody).digest("hex");
async function indexSha(root) {
  return createHash("sha256").update(await import("node:fs/promises").then(({ readFile }) => readFile(join(root, ".mc-components/index.json")))).digest("hex");
}
const newSha = createHash("sha256").update(newBody).digest("hex");

async function setup({ old = true, newFile = false, backup = true } = {}) {
  const dataDir = await mkdtemp(join(tmpdir(), "mc-recovery-"));
  const instanceId = randomUUID();
  const root = join(dataDir, "instances", instanceId);
  const componentId = "local:demo";
  const pluginDir = join(root, "plugins");
  await mkdir(pluginDir, { recursive: true });
  await mkdir(join(root, ".mc-components"), { recursive: true });
  const current = join(pluginDir, "demo.jar");
  const backupRel = ".mc-backups/components/2026-11-18T00-00-00-000Z/demo.jar";
  const backupAbs = join(root, backupRel);
  if (backup) { await mkdir(join(root, ".mc-backups/components/2026-11-18T00-00-00-000Z"), { recursive: true }); await writeFile(backupAbs, oldBody); }
  if (newFile) await writeFile(current, newBody);
  else if (old) await writeFile(current, oldBody);
  const entry = {
    id: componentId, kind: "plugin", file: "demo.jar", path: "plugins/demo.jar",
    sha256: newFile ? newSha : oldSha, size: (newFile ? newBody : oldBody).length,
    enabled: true, history: [
      { action: "install", sha256: oldSha, file: "demo.jar", at: new Date().toISOString(), backupPath: null },
      { action: "upgrade", sha256: newFile ? newSha : oldSha, file: "demo.jar", at: new Date().toISOString(), backupPath: backupRel },
    ],
  };
  await writeFile(join(root, ".mc-components/index.json"), JSON.stringify({ schemaVersion: 1, components: { [componentId]: entry } }));
  return { dataDir, root, instanceId, componentId, entry, backupAbs };
}

const intent = (instanceId, componentId, extra = {}) => ({
  schemaVersion: 1, txnId: randomUUID(), intentTxnId: null, instanceId, componentId,
  kind: "plugin", operationId: "op-1", phase: "intent",
  old: { sha256: oldSha, size: oldBody.length, indexGeneration: 0 },
  new: { sha256: newSha, size: newBody.length, indexGeneration: 0 },
  ...extra,
});

test("no journal is healthy and returns no paths", async () => {
  const s = await setup();
  try {
    const p = await inspectRecoveryPlan({ dataDir: s.dataDir, instanceRoot: s.root, instanceId: s.instanceId });
    assert.equal(p.status, "healthy");
    assert.deepEqual(p.actions, []);
    assert.equal(JSON.stringify(p).includes(s.root), false);
  } finally { await rm(s.dataDir, { recursive: true, force: true }); }
});

test("intent + old file/index/backup is old, manual-review only", async () => {
  const s = await setup();
  try {
    const iid = s.instanceId;
    const indexBefore = await indexSha(s.root);
    await writeJournal({ dataDir: s.dataDir, journal: intent(iid, s.componentId, { indexBeforeSha256: indexBefore }) });
    const p = await inspectRecoveryPlan({ dataDir: s.dataDir, instanceRoot: s.root, instanceId: iid });
    assert.equal(p.status, "old");
    assert.equal(p.fileState, "old");
    assert.equal(p.indexState, "old");
    assert.equal(p.backupState, "old");
    assert.deepEqual(p.actions, ["MANUAL_REVIEW"]);
    assert.equal(JSON.stringify(p).includes(s.root), false);
  } finally { await rm(s.dataDir, { recursive: true, force: true }); }
});

test("matching committed terminal with new file/index is committed", async () => {
  const s = await setup({ newFile: true });
  try {
    const iid = s.instanceId;
    const indexDigest = await indexSha(s.root);
    const i = intent(iid, s.componentId, { indexBeforeSha256: indexDigest });
    await writeJournal({ dataDir: s.dataDir, journal: i });
    await writeJournal({ dataDir: s.dataDir, journal: {
      ...i, txnId: randomUUID(), intentTxnId: i.txnId, phase: "committed",
      new: { sha256: s.entry.sha256, size: s.entry.size, indexGeneration: 0 },
      indexAfterSha256: indexDigest,
    } });
    const p = await inspectRecoveryPlan({ dataDir: s.dataDir, instanceRoot: s.root, instanceId: iid });
    assert.equal(p.status, "committed");
    assert.deepEqual(p.actions, []);
  } finally { await rm(s.dataDir, { recursive: true, force: true }); }
});

test("new file with old index is mixed and never auto-recommended", async () => {
  const s = await setup({ newFile: true });
  try {
    const iid = s.instanceId;
    const i = intent(iid, s.componentId);
    // Force index to old sha while file is new.
    s.entry.sha256 = oldSha;
    await writeFile(join(s.root, ".mc-components/index.json"), JSON.stringify({ schemaVersion: 1, components: { [s.componentId]: s.entry } }));
    const indexBefore = await indexSha(s.root);
    const iOld = { ...i, indexBeforeSha256: indexBefore };
    await writeJournal({ dataDir: s.dataDir, journal: iOld });
    const p = await inspectRecoveryPlan({ dataDir: s.dataDir, instanceRoot: s.root, instanceId: iid });
    assert.equal(p.status, "mixed");
    assert.equal(p.fileState, "new");
    assert.equal(p.indexState, "old");
    assert.deepEqual(p.actions, ["MANUAL_REVIEW"]);
  } finally { await rm(s.dataDir, { recursive: true, force: true }); }
});

test("multiple intents and missing backup are ambiguous/blocked, no paths", async () => {
  const s = await setup({ backup: false });
  try {
    const iid = s.instanceId;
    s.entry.history = s.entry.history.filter((h) => !h.backupPath);
    await writeFile(join(s.root, ".mc-components/index.json"), JSON.stringify({ schemaVersion: 1, components: { [s.componentId]: s.entry } }));
    await writeJournal({ dataDir: s.dataDir, journal: intent(iid, s.componentId) });
    await writeJournal({ dataDir: s.dataDir, journal: intent(iid, s.componentId) });
    const p = await inspectRecoveryPlan({ dataDir: s.dataDir, instanceRoot: s.root, instanceId: iid });
    assert.equal(p.status, "ambiguous");
    assert.deepEqual(p.actions, ["MANUAL_REVIEW"]);
    assert.equal(JSON.stringify(p).includes(s.root), false);
  } finally { await rm(s.dataDir, { recursive: true, force: true }); }
});

test("index digest mismatch is mixed, never committed", async () => {
  const s = await setup({ newFile: true });
  try {
    const iid = s.instanceId;
    const indexDigest = await indexSha(s.root);
    const i = intent(iid, s.componentId, { indexBeforeSha256: indexDigest });
    await writeJournal({ dataDir: s.dataDir, journal: i });
    await writeJournal({ dataDir: s.dataDir, journal: {
      ...i, txnId: randomUUID(), intentTxnId: i.txnId, phase: "committed",
      new: { sha256: s.entry.sha256, size: s.entry.size, indexGeneration: 0 },
      indexAfterSha256: "f".repeat(64),
    } });
    const p = await inspectRecoveryPlan({ dataDir: s.dataDir, instanceRoot: s.root, instanceId: iid });
    assert.equal(p.status, "mixed");
    assert.equal(p.reason, "INDEX_DIGEST_MISMATCH");
    assert.deepEqual(p.actions, ["MANUAL_REVIEW"]);
  } finally { await rm(s.dataDir, { recursive: true, force: true }); }
});

test("arbitrary caller root is blocked even if it looks like an instance", async () => {
  const s = await setup();
  const arbitrary = await mkdtemp(join(tmpdir(), "mc-recovery-arbitrary-"));
  try {
    const p = await inspectRecoveryPlan({ dataDir: s.dataDir, instanceRoot: arbitrary, instanceId: s.instanceId });
    assert.equal(p.status, "blocked");
    assert.equal(p.reason, "RECOVERY_ROOT_UNTRUSTED");
    assert.equal(JSON.stringify(p).includes(arbitrary), false);
  } finally {
    await rm(arbitrary, { recursive: true, force: true });
    await rm(s.dataDir, { recursive: true, force: true });
  }
});

test("subfolder symlink under plugins is blocked", async () => {
  const s = await setup();
  const outside = await mkdtemp(join(tmpdir(), "mc-recovery-sub-"));
  try {
    const iid = s.instanceId;
    const indexBefore = await indexSha(s.root);
    await writeJournal({ dataDir: s.dataDir, journal: intent(iid, s.componentId, { indexBeforeSha256: indexBefore }) });
    await rm(join(s.root, "plugins"), { recursive: true, force: true });
    await symlink(outside, join(s.root, "plugins"));
    const p = await inspectRecoveryPlan({ dataDir: s.dataDir, instanceRoot: s.root, instanceId: iid });
    assert.equal(p.status, "blocked");
    assert.deepEqual(p.actions, ["MANUAL_REVIEW"]);
  } finally {
    await rm(outside, { recursive: true, force: true });
    await rm(s.dataDir, { recursive: true, force: true });
  }
});

test("unsafe index/backup type/path errors map to blocked, never throw", async () => {
  const s = await setup();
  try {
    const iid = s.instanceId;
    const indexBefore = await indexSha(s.root);
    await writeJournal({ dataDir: s.dataDir, journal: intent(iid, s.componentId, { indexBeforeSha256: indexBefore }) });
    const bad = structuredClone(s.entry);
    bad.path = "mods/sub/demo.jar";
    await writeFile(join(s.root, ".mc-components/index.json"), JSON.stringify({ schemaVersion: 1, components: { [s.componentId]: bad } }));
    const p1 = await inspectRecoveryPlan({ dataDir: s.dataDir, instanceRoot: s.root, instanceId: iid });
    assert.equal(p1.status, "blocked");
    assert.equal(p1.reason, "RECOVERY_UNSAFE_INDEX");

    const bad2 = structuredClone(s.entry);
    bad2.history = [...bad2.history, { action: "upgrade", sha256: newSha, backupPath: "../evil.jar" }];
    await writeFile(join(s.root, ".mc-components/index.json"), JSON.stringify({ schemaVersion: 1, components: { [s.componentId]: bad2 } }));
    const p2 = await inspectRecoveryPlan({ dataDir: s.dataDir, instanceRoot: s.root, instanceId: iid });
    assert.equal(p2.status, "blocked");
    assert.equal(p2.reason, "RECOVERY_UNSAFE_INDEX");
    assert.equal(JSON.stringify(p2).includes(s.root), false);
  } finally { await rm(s.dataDir, { recursive: true, force: true }); }
});

test("symlinked index/current file is blocked, other instance unaffected", async () => {
  const s = await setup();
  const outside = await mkdtemp(join(tmpdir(), "mc-recovery-out-"));
  try {
    const iid = s.instanceId;
    await writeJournal({ dataDir: s.dataDir, journal: intent(iid, s.componentId) });
    const index = join(s.root, ".mc-components/index.json");
    const tmp = join(outside, "index.json");
    await writeFile(tmp, JSON.stringify({ schemaVersion: 1, components: { [s.componentId]: s.entry } }));
    await rm(index);
    await symlink(tmp, index);
    const p = await inspectRecoveryPlan({ dataDir: s.dataDir, instanceRoot: s.root, instanceId: iid });
    assert.equal(p.status, "blocked");
    assert.deepEqual(p.actions, ["MANUAL_REVIEW"]);

    // Different instance/root with no journal is healthy even though A is unsafe.
    const otherId = randomUUID();
    const otherRoot = join(s.dataDir, "instances", otherId);
    await mkdir(join(otherRoot, "plugins"), { recursive: true });
    const other = await inspectRecoveryPlan({ dataDir: s.dataDir, instanceRoot: otherRoot, instanceId: otherId });
    assert.equal(other.status, "healthy");
    assert.equal(JSON.stringify(p).includes(outside), false);
  } finally {
    await rm(outside, { recursive: true, force: true });
    await rm(s.dataDir, { recursive: true, force: true });
  }
});
