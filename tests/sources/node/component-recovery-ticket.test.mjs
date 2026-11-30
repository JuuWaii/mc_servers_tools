import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
  __recoveryTicketCountForTests, __setRecoveryTicketClockForTests,
  clearRecoveryTickets, consumeRecoveryTicket, createRecoveryTicket,
} from "../../../backend/components/recovery-ticket.mjs";
import { writeJournal } from "../../../backend/components/crash-journal.mjs";

const OLD = "OLD-BYTES"; const NEW = "NEW-BYTES";
const oldSha = createHash("sha256").update(OLD).digest("hex");
const newSha = createHash("sha256").update(NEW).digest("hex");
const backupRel = ".mc-backups/components/2026-11-18T00-00-00-000Z/demo.jar";

async function sha(path) {
  return createHash("sha256").update(await readFile(path)).digest("hex");
}

let clockMs = 1_000_000;
function setClock(ms) { clockMs = ms; __setRecoveryTicketClockForTests(() => clockMs); }

async function setup({ state = "old" } = {}) {
  clearRecoveryTickets();
  setClock(1_000_000);
  const dataDir = await mkdtemp(join(tmpdir(), "mc-ticket-"));
  const instanceId = randomUUID();
  const root = join(dataDir, "instances", instanceId);
  await mkdir(join(root, "plugins"), { recursive: true });
  await mkdir(join(root, ".mc-components"), { recursive: true });
  await writeFile(join(root, "plugins", "demo.jar"), state === "new" ? NEW : OLD);
  await mkdir(join(root, ".mc-backups/components/2026-11-18T00-00-00-000Z"), { recursive: true });
  await writeFile(join(root, backupRel), OLD);
  const componentId = "local:demo";
  const entry = {
    id: componentId, kind: "plugin", file: "demo.jar", path: "plugins/demo.jar",
    sha256: state === "new" ? newSha : oldSha,
    size: (state === "new" ? NEW : OLD).length,
    enabled: true,
    history: [{ action: "install", sha256: oldSha, backupPath: null },
      { action: "upgrade", sha256: state === "new" ? newSha : oldSha, backupPath: backupRel }],
  };
  await writeFile(join(root, ".mc-components/index.json"), JSON.stringify({ schemaVersion: 1, components: { [componentId]: entry } }));
  const indexSha = await sha(join(root, ".mc-components/index.json"));
  const base = {
    schemaVersion: 1, txnId: randomUUID(), intentTxnId: null, instanceId, componentId,
    kind: "plugin", operationId: "op-1", phase: "intent",
    old: { sha256: oldSha, size: OLD.length, indexGeneration: 0 },
    new: { sha256: newSha, size: NEW.length, indexGeneration: 0 },
    indexBeforeSha256: state === "old" ? indexSha : null,
  };
  await writeJournal({ dataDir, journal: base });
  if (state === "new") {
    await writeJournal({ dataDir, journal: {
      ...base, txnId: randomUUID(), intentTxnId: base.txnId, phase: "committed",
      indexBeforeSha256: null, indexAfterSha256: indexSha,
    } });
  }
  return { dataDir, instanceId, root, base, indexSha };
}

test("old candidate ticket is opaque, manual, and consume-once", async () => {
  const s = await setup();
  try {
    const t = await createRecoveryTicket({ dataDir: s.dataDir, instanceRoot: s.root, instanceId: s.instanceId, ttlMs: 5000 });
    assert.equal(t.action, "restore-old");
    assert.equal(t.confirmationRequired, true);
    assert.equal(t.applied, false);
    assert.equal(JSON.stringify(t).includes(s.root), false);
    assert.equal(JSON.stringify(t).includes(oldSha), false);
    const ok = await consumeRecoveryTicket({ ticketId: t.ticketId, verifier: t.verifier, dataDir: s.dataDir, instanceRoot: s.root, instanceId: s.instanceId,  });
    assert.equal(ok.ok, true);
    assert.equal(ok.applied, false);
    await assert.rejects(
      consumeRecoveryTicket({ ticketId: t.ticketId, verifier: t.verifier, dataDir: s.dataDir, instanceRoot: s.root, instanceId: s.instanceId,  }),
      (e) => e.code === "RECOVERY_TICKET_ALREADY_CONSUMED"
    );
  } finally { await rm(s.dataDir, { recursive: true, force: true }); }
});

test("wrong instance/verifier and expired ticket are rejected", async () => {
  const s = await setup();
  const other = await mkdtemp(join(tmpdir(), "mc-ticket-other-"));
  try {
    const t = await createRecoveryTicket({ dataDir: s.dataDir, instanceRoot: s.root, instanceId: s.instanceId, ttlMs: 1000 });
    await assert.rejects(
      consumeRecoveryTicket({ ticketId: t.ticketId, verifier: t.verifier, dataDir: s.dataDir, instanceRoot: s.root, instanceId: randomUUID(),  }),
      (e) => ["RECOVERY_TICKET_ROOT_UNTRUSTED", "RECOVERY_TICKET_STORE_MISMATCH", "RECOVERY_TICKET_INSTANCE_MISMATCH"].includes(e.code)
    );
    await assert.rejects(
      consumeRecoveryTicket({ ticketId: t.ticketId, verifier: "bad", dataDir: s.dataDir, instanceRoot: s.root, instanceId: s.instanceId,  }),
      (e) => e.code === "RECOVERY_TICKET_VERIFIER_MISMATCH"
    );
    setClock(2_000_000);
    await assert.rejects(
      consumeRecoveryTicket({ ticketId: t.ticketId, verifier: t.verifier, dataDir: s.dataDir, instanceRoot: s.root, instanceId: s.instanceId }),
      (e) => e.code === "RECOVERY_TICKET_EXPIRED"
    );
  } finally {
    await rm(other, { recursive: true, force: true });
    await rm(s.dataDir, { recursive: true, force: true });
  }
});

test("changing file/index after ticket invalidates attestation", async () => {
  const s = await setup();
  try {
    const t = await createRecoveryTicket({ dataDir: s.dataDir, instanceRoot: s.root, instanceId: s.instanceId });
    await writeFile(join(s.root, "plugins", "demo.jar"), NEW);
    await assert.rejects(
      consumeRecoveryTicket({ ticketId: t.ticketId, verifier: t.verifier, dataDir: s.dataDir, instanceRoot: s.root, instanceId: s.instanceId }),
      (e) => ["RECOVERY_TICKET_ATTESTATION_CHANGED", "RECOVERY_TICKET_NO_SAFE_CANDIDATE"].includes(e.code)
    );
  } finally { await rm(s.dataDir, { recursive: true, force: true }); }
});

test("missing full index/file attestation yields no ticket", async () => {
  const s = await setup();
  try {
    // Remove full indexBefore attestation from the only intent.
    const { listJournals } = await import("../../../backend/components/crash-journal.mjs");
    const listed = await listJournals({ dataDir: s.dataDir, instanceId: s.instanceId });
    const intent = listed.journals.find((j) => j.phase === "intent");
    assert.ok(intent);
    // Existing journal is immutable; create a fresh instance/journal without the
    // full index digest rather than rewriting evidence.
    const dataDir2 = await mkdtemp(join(tmpdir(), "mc-ticket-noatt-"));
    const iid = randomUUID();
    const root2 = join(dataDir2, "instances", iid);
    await mkdir(join(root2, "plugins"), { recursive: true });
    await mkdir(join(root2, ".mc-components"), { recursive: true });
    await writeFile(join(root2, "plugins", "demo.jar"), OLD);
    await writeFile(join(root2, ".mc-components/index.json"), JSON.stringify({ schemaVersion: 1, components: {
      "local:demo": { id: "local:demo", kind: "plugin", path: "plugins/demo.jar", file: "demo.jar", sha256: oldSha, size: OLD.length, enabled: true, history: [] },
    } }));
    await writeJournal({ dataDir: dataDir2, journal: {
      ...intent, txnId: randomUUID(), intentTxnId: null, instanceId: iid,
      indexBeforeSha256: null,
    } });
    await assert.rejects(
      createRecoveryTicket({ dataDir: dataDir2, instanceRoot: root2, instanceId: iid }),
      (e) => e.code === "RECOVERY_TICKET_NO_SAFE_CANDIDATE" || e.code === "RECOVERY_TICKET_ATTESTATION_MISSING"
    );
    await rm(dataDir2, { recursive: true, force: true });
  } finally { await rm(s.dataDir, { recursive: true, force: true }); }
});

test("new consistent state yields keep-new ticket", async () => {
  const s = await setup({ state: "new" });
  try {
    const t = await createRecoveryTicket({ dataDir: s.dataDir, instanceRoot: s.root, instanceId: s.instanceId });
    assert.equal(t.action, "keep-new");
    assert.equal(JSON.stringify(t).includes(newSha), false);
  } finally { await rm(s.dataDir, { recursive: true, force: true }); }
});

test("multiple journals or missing index yields no ticket", async () => {
  const s = await setup();
  try {
    await writeJournal({ dataDir: s.dataDir, journal: { ...s.base, txnId: randomUUID() } });
    await assert.rejects(
      createRecoveryTicket({ dataDir: s.dataDir, instanceRoot: s.root, instanceId: s.instanceId }),
      (e) => e.code === "RECOVERY_TICKET_CHAIN_NOT_UNIQUE"
    );
  } finally { await rm(s.dataDir, { recursive: true, force: true }); }
  const s2 = await setup();
  try {
    await rm(join(s2.root, ".mc-components/index.json"));
    await assert.rejects(
      createRecoveryTicket({ dataDir: s2.dataDir, instanceRoot: s2.root, instanceId: s2.instanceId }),
      (e) => e.code === "RECOVERY_TICKET_INDEX_MISSING"
    );
  } finally { await rm(s2.dataDir, { recursive: true, force: true }); }
});

test("root outside manager instances/<id> is rejected", async () => {
  const s = await setup();
  const outside = await mkdtemp(join(tmpdir(), "mc-ticket-out-"));
  try {
    await assert.rejects(
      createRecoveryTicket({ dataDir: s.dataDir, instanceRoot: outside, instanceId: s.instanceId }),
      (e) => e.code === "RECOVERY_TICKET_ROOT_UNTRUSTED"
    );
  } finally {
    await rm(outside, { recursive: true, force: true });
    await rm(s.dataDir, { recursive: true, force: true });
  }
});

test("concurrent consume is exactly-once under synchronous claim", async () => {
  const s = await setup();
  try {
    const t = await createRecoveryTicket({ dataDir: s.dataDir, instanceRoot: s.root, instanceId: s.instanceId });
    const args = { ticketId: t.ticketId, verifier: t.verifier, dataDir: s.dataDir, instanceRoot: s.root, instanceId: s.instanceId };
    const [a, b] = await Promise.allSettled([consumeRecoveryTicket(args), consumeRecoveryTicket(args)]);
    const ok = [a, b].filter((r) => r.status === "fulfilled");
    const bad = [a, b].filter((r) => r.status === "rejected");
    assert.equal(ok.length, 1);
    assert.equal(bad.length, 1);
    assert.ok(["RECOVERY_TICKET_IN_FLIGHT", "RECOVERY_TICKET_ALREADY_CONSUMED"].includes(bad[0].reason.code));
  } finally { await rm(s.dataDir, { recursive: true, force: true }); }
});

test("same instance id under a different manager dataDir/root cannot reuse a ticket", async () => {
  const s = await setup();
  const otherData = await mkdtemp(join(tmpdir(), "mc-ticket-alt-"));
  try {
    const t = await createRecoveryTicket({ dataDir: s.dataDir, instanceRoot: s.root, instanceId: s.instanceId });
    const otherRoot = join(otherData, "instances", s.instanceId);
    await mkdir(join(otherRoot, "plugins"), { recursive: true });
    await writeFile(join(otherRoot, "plugins", "demo.jar"), OLD);
    await assert.rejects(
      consumeRecoveryTicket({ ticketId: t.ticketId, verifier: t.verifier, dataDir: otherData, instanceRoot: otherRoot, instanceId: s.instanceId }),
      (e) => e.code === "RECOVERY_TICKET_STORE_MISMATCH"
    );
  } finally {
    await rm(otherData, { recursive: true, force: true });
    await rm(s.dataDir, { recursive: true, force: true });
  }
});

test("store is bounded and prunes expired tickets", async () => {
  const s = await setup();
  try {
    for (let i = 0; i < 32; i++) {
      await createRecoveryTicket({ dataDir: s.dataDir, instanceRoot: s.root, instanceId: s.instanceId, ttlMs: 50_000 });
    }
    await assert.rejects(
      createRecoveryTicket({ dataDir: s.dataDir, instanceRoot: s.root, instanceId: s.instanceId }),
      (e) => e.code === "RECOVERY_TICKET_STORE_FULL"
    );
    setClock(1_100_000);
    const t = await createRecoveryTicket({ dataDir: s.dataDir, instanceRoot: s.root, instanceId: s.instanceId });
    assert.ok(t.ticketId);
    assert.equal(__recoveryTicketCountForTests(), 1);
  } finally { await rm(s.dataDir, { recursive: true, force: true }); }
});

test("unrecognized checkpoint phase and kind mismatch are rejected before authority", async () => {
  const s = await setup();
  try {
    await writeJournal({ dataDir: s.dataDir, journal: { ...s.base, txnId: randomUUID(), phase: "failed" } });
    await assert.rejects(
      createRecoveryTicket({ dataDir: s.dataDir, instanceRoot: s.root, instanceId: s.instanceId }),
      (e) => e.code === "RECOVERY_TICKET_CHAIN_INVALID"
    );
  } finally { await rm(s.dataDir, { recursive: true, force: true }); }

  const s2 = await setup();
  try {
    const idx = JSON.parse(await readFile(join(s2.root, ".mc-components/index.json"), "utf8"));
    idx.components[s2.base.componentId].kind = "mod";
    await writeFile(join(s2.root, ".mc-components/index.json"), JSON.stringify(idx));
    await assert.rejects(
      createRecoveryTicket({ dataDir: s2.dataDir, instanceRoot: s2.root, instanceId: s2.instanceId }),
      (e) => e.code === "RECOVERY_TICKET_INDEX_INVALID"
    );
  } finally { await rm(s2.dataDir, { recursive: true, force: true }); }
});
