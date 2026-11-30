import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import {
  lstat, link, mkdir, mkdtemp, readFile, readdir, rename, rm, symlink, writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
  assertComponentJournalClear, classifyJournal, listJournals, readJournal, writeJournal,
} from "../../../backend/components/crash-journal.mjs";

function record(overrides = {}) {
  return {
    schemaVersion: 1,
    txnId: randomUUID(),
    instanceId: randomUUID(),
    componentId: "local:demo",
    kind: "plugin",
    operationId: "op-1",
    intentTxnId: null,
    phase: "intent",
    old: { sha256: "a".repeat(64), size: 10, indexGeneration: 3 },
    new: { sha256: "b".repeat(64), size: 20, indexGeneration: 4 },
    indexBeforeSha256: "c".repeat(64),
    indexAfterSha256: "d".repeat(64),
    ...overrides,
  };
}

async function base() {
  return mkdtemp(join(tmpdir(), "mc-crash-journal-"));
}

test("journal roundtrip is atomic, bounded and leaves no staging file", async () => {
  const dataDir = await base();
  try {
    const r = record();
    const written = await writeJournal({ dataDir, journal: r });
    assert.equal(written.txnId, r.txnId);
    const read = await readJournal({ dataDir, instanceId: r.instanceId, txnId: r.txnId });
    assert.equal(read.componentId, "local:demo");
    const file = join(dataDir, "components-journal", r.instanceId, `${r.txnId}.json`);
    assert.equal((await lstat(file)).mode & 0o777, 0o600);
    const names = await readdir(join(dataDir, "components-journal", r.instanceId, ".staging"));
    assert.deepEqual(names, []);
    const list = await listJournals({ dataDir, instanceId: r.instanceId });
    assert.equal(list.journals.length, 1);
    assert.deepEqual(list.invalid, []);
  } finally { await rm(dataDir, { recursive: true, force: true }); }
});

test("strict ids/schema reject unknown path keys and relative dataDir", async () => {
  const dataDir = await base();
  try {
    await assert.rejects(
      writeJournal({ dataDir: "relative", journal: record() }),
      (e) => e.code === "JOURNAL_DATADIR_INVALID"
    );
    await assert.rejects(
      writeJournal({ dataDir, journal: record({ instanceId: "../escape" }) }),
      (e) => e.code === "JOURNAL_ID_INVALID"
    );
    await assert.rejects(
      writeJournal({ dataDir, journal: { ...record(), path: "/etc/passwd" } }),
      (e) => e.code === "JOURNAL_INVALID"
    );
    await assert.rejects(
      writeJournal({ dataDir, journal: record({ new: { sha256: "short", size: 1, indexGeneration: 1 } }) }),
      (e) => e.code === "JOURNAL_INVALID"
    );
  } finally { await rm(dataDir, { recursive: true, force: true }); }
});

test("same-txn journal is never overwritten and previous evidence remains", async () => {
  const dataDir = await base();
  try {
    const r = record();
    await writeJournal({ dataDir, journal: r });
    const file = join(dataDir, "components-journal", r.instanceId, `${r.txnId}.json`);
    const before = await readFile(file, "utf8");
    await assert.rejects(
      writeJournal({ dataDir, journal: record({ ...r }) }),
      (e) => e.code === "JOURNAL_EXISTS"
    );
    assert.equal(await readFile(file, "utf8"), before);
  } finally { await rm(dataDir, { recursive: true, force: true }); }
});

test("exclusive writer lock fails closed", async () => {
  const dataDir = await base();
  try {
    const r = record();
    await writeJournal({ dataDir, journal: r });
    const lock = join(dataDir, "components-journal", r.instanceId, ".writer.lock");
    await writeFile(lock, "held");
    await assert.rejects(
      writeJournal({ dataDir, journal: record({ instanceId: r.instanceId }) }),
      (e) => e.code === "JOURNAL_LOCKED"
    );
  } finally { await rm(dataDir, { recursive: true, force: true }); }
});

test("symlink and hardlink journal evidence is rejected on read/write", async () => {
  const dataDir = await base();
  try {
    const r = record();
    const outside = await mkdtemp(join(tmpdir(), "mc-journal-outside-"));
    try {
      const idir = join(dataDir, "components-journal", r.instanceId);
      await mkdir(join(dataDir, "components-journal"), { recursive: true });
      await symlink(outside, idir);
      await assert.rejects(
        writeJournal({ dataDir, journal: r }),
        (e) => e.code === "JOURNAL_UNSAFE"
      );
    } finally { await rm(outside, { recursive: true, force: true }); }
    const dataDir2 = await base();
    try {
      const r2 = record();
      await writeJournal({ dataDir: dataDir2, journal: r2 });
      const file = join(dataDir2, "components-journal", r2.instanceId, `${r2.txnId}.json`);
      const alias = join(dataDir2, "alias.json");
      await link(file, alias);
      await assert.rejects(
        readJournal({ dataDir: dataDir2, instanceId: r2.instanceId, txnId: r2.txnId }),
        (e) => e.code === "JOURNAL_UNSAFE"
      );
    } finally { await rm(dataDir2, { recursive: true, force: true }); }
  } finally { await rm(dataDir, { recursive: true, force: true }); }
});

test("classifier requires observed file AND index hashes for committed; never assertion-only", () => {
  const r = record({ phase: "file_swapped" });
  assert.equal(classifyJournal(r).status, "needs_reconciliation");
  assert.equal(classifyJournal({ ...r, phase: "intent" }).status, "incomplete");
  assert.equal(classifyJournal({ ...r, phase: "committed", intentTxnId: r.txnId }).status, "needs_reconciliation");
  assert.equal(classifyJournal({ ...r, phase: "committed", intentTxnId: r.txnId }, {
    fileSha256: "b".repeat(64),
  }).status, "needs_reconciliation");
  assert.equal(classifyJournal({ ...r, phase: "committed", intentTxnId: r.txnId }, {
    fileSha256: "b".repeat(64), indexSha256: "d".repeat(64),
  }).status, "committed");
  assert.equal(classifyJournal({ ...r, phase: "committed", intentTxnId: r.txnId }, {
    fileSha256: "b".repeat(64), indexSha256: "c".repeat(64),
  }).status, "needs_reconciliation");
  assert.equal(classifyJournal({ ...r, phase: "index_applied", intentTxnId: r.txnId }, {
    fileSha256: "b".repeat(64), indexSha256: "d".repeat(64),
  }).status, "committed");
});

test("parent symlink, id binding and uppercase ids are rejected", async () => {
  const dataDir = await base();
  try {
    const r = record();
    await writeJournal({ dataDir, journal: r });
    const idir = join(dataDir, "components-journal", r.instanceId);
    const file = join(idir, `${r.txnId}.json`);
    const wrong = randomUUID();
    await rename(file, join(idir, `${wrong}.json`));
    await assert.rejects(
      readJournal({ dataDir, instanceId: r.instanceId, txnId: wrong }),
      (e) => e.code === "JOURNAL_BINDING_MISMATCH"
    );
    await assert.rejects(
      writeJournal({ dataDir, journal: record({ instanceId: r.instanceId.toUpperCase() }) }),
      (e) => e.code === "JOURNAL_ID_INVALID"
    );
  } finally { await rm(dataDir, { recursive: true, force: true }); }
  const dataDir2 = await base();
  try {
    const r = record();
    await writeJournal({ dataDir: dataDir2, journal: r });
    const idir = join(dataDir2, "components-journal", r.instanceId);
    const outside = await mkdtemp(join(tmpdir(), "mc-journal-parent-"));
    try {
      await rename(idir, join(outside, "moved"));
      await symlink(join(outside, "moved"), idir);
      await assert.rejects(
        readJournal({ dataDir: dataDir2, instanceId: r.instanceId, txnId: r.txnId }),
        (e) => e.code === "JOURNAL_UNSAFE"
      );
      await assert.rejects(
        listJournals({ dataDir: dataDir2, instanceId: r.instanceId }),
        (e) => e.code === "JOURNAL_UNSAFE"
      );
    } finally { await rm(outside, { recursive: true, force: true }); }
  } finally { await rm(dataDir2, { recursive: true, force: true }); }
});

test("staging directory check failure does not leak the writer lock", async () => {
  const dataDir = await base();
  try {
    const r = record();
    const idir = join(dataDir, "components-journal", r.instanceId);
    await mkdir(idir, { recursive: true });
    await writeFile(join(idir, ".staging"), "not-a-directory");
    await assert.rejects(
      writeJournal({ dataDir, journal: r }),
      (e) => e.code === "JOURNAL_UNSAFE"
    );
    await rm(join(idir, ".staging"), { force: true });
    await writeJournal({ dataDir, journal: r });
    const list = await listJournals({ dataDir, instanceId: r.instanceId });
    assert.equal(list.journals.length, 1);
  } finally { await rm(dataDir, { recursive: true, force: true }); }
});

test("gate blocks on incomplete journal and clears only with newer committed checkpoint", async () => {
  const dataDir = await base();
  try {
    const r = record({ phase: "intent", operationId: "op-gate", createdAt: "2026-11-18T00:00:00.000Z" });
    await writeJournal({ dataDir, journal: r });
    await assert.rejects(
      assertComponentJournalClear({ dataDir, instanceId: r.instanceId }),
      (e) => e.code === "COMPONENT_JOURNAL_INCOMPLETE" && e.detail.pending[0].phase === "intent"
    );
    const done = record({
      ...r, txnId: randomUUID(), intentTxnId: r.txnId, phase: "committed", operationId: "op-gate",
      createdAt: "2026-11-18T00:00:01.000Z",
    });
    await writeJournal({ dataDir, journal: done });
    const clear = await assertComponentJournalClear({ dataDir, instanceId: r.instanceId });
    assert.equal(clear.ok, true);
    // A different instance is not blocked by A's journal.
    const other = record({ instanceId: randomUUID() });
    const otherClear = await assertComponentJournalClear({ dataDir, instanceId: other.instanceId });
    assert.equal(otherClear.ok, true);
  } finally { await rm(dataDir, { recursive: true, force: true }); }
});

test("gate refuses undecodable journal entries", async () => {
  const dataDir = await base();
  try {
    const r = record();
    await writeJournal({ dataDir, journal: r });
    const idir = join(dataDir, "components-journal", r.instanceId);
    const badId = randomUUID();
    await writeFile(join(idir, `${badId}.json`), "{not-json");
    await assert.rejects(
      assertComponentJournalClear({ dataDir, instanceId: r.instanceId }),
      (e) => e.code === "COMPONENT_JOURNAL_UNSAFE"
    );
  } finally { await rm(dataDir, { recursive: true, force: true }); }
});

test("final journal symlink to a valid external journal is rejected", async () => {
  const dataDir = await base();
  const outside = await mkdtemp(join(tmpdir(), "mc-journal-final-out-"));
  try {
    const r = record();
    await writeJournal({ dataDir, journal: r });
    const idir = join(dataDir, "components-journal", r.instanceId);
    const file = join(idir, `${r.txnId}.json`);
    const external = join(outside, "journal.json");
    await rename(file, external);
    await symlink(external, file);
    await assert.rejects(
      readJournal({ dataDir, instanceId: r.instanceId, txnId: r.txnId }),
      (e) => e.code === "JOURNAL_UNSAFE"
    );
  } finally {
    await rm(outside, { recursive: true, force: true });
    await rm(dataDir, { recursive: true, force: true });
  }
});

test("multiple committed terminals for one intent are ambiguous, never selected by timestamp/phase", async () => {
  const dataDir = await base();
  try {
    const instanceId = randomUUID();
    const intent = record({ instanceId, operationId: "op-dup", phase: "intent" });
    await writeJournal({ dataDir, journal: intent });
    await writeJournal({ dataDir, journal: {
      ...intent, txnId: "00000000-0000-4000-8000-000000000001", intentTxnId: intent.txnId,
      phase: "committed", createdAt: "2026-11-18T00:00:00.000Z",
    } });
    await writeJournal({ dataDir, journal: {
      ...intent, txnId: "00000000-0000-4000-8000-000000000002", intentTxnId: intent.txnId,
      phase: "committed", createdAt: "2026-11-18T00:00:01.000Z",
    } });
    await assert.rejects(
      assertComponentJournalClear({ dataDir, instanceId }),
      (e) => e.code === "COMPONENT_JOURNAL_AMBIGUOUS"
    );
  } finally { await rm(dataDir, { recursive: true, force: true }); }
});

test("terminal binding/hash mismatch is unsafe", async () => {
  const dataDir = await base();
  try {
    const intent = record({ phase: "intent", operationId: "op-mismatch" });
    await writeJournal({ dataDir, journal: intent });
    const bad = record({
      ...intent, txnId: randomUUID(), intentTxnId: intent.txnId,
      operationId: "other-op", phase: "committed",
    });
    await writeJournal({ dataDir, journal: bad });
    await assert.rejects(
      assertComponentJournalClear({ dataDir, instanceId: intent.instanceId }),
      (e) => e.code === "COMPONENT_JOURNAL_UNSAFE"
    );
  } finally { await rm(dataDir, { recursive: true, force: true }); }
});

test("list reports invalid entries instead of silently healthy", async () => {
  const dataDir = await base();
  try {
    const r = record();
    await writeJournal({ dataDir, journal: r });
    const idir = join(dataDir, "components-journal", r.instanceId);
    const badId = randomUUID();
    await writeFile(join(idir, `${badId}.json`), JSON.stringify({ schemaVersion: 1, txnId: badId }));
    const list = await listJournals({ dataDir, instanceId: r.instanceId });
    assert.equal(list.journals.length, 1);
    assert.equal(list.invalid.length, 1);
    assert.equal(list.invalid[0].name, `${badId}.json`);
    assert.equal(typeof list.invalid[0].code, "string");
  } finally { await rm(dataDir, { recursive: true, force: true }); }
});
