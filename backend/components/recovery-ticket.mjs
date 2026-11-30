/**
 * Internal, memory-only recovery ticket (task65).
 *
 * A ticket is issued only when a unique journal chain plus FULL cryptographic
 * attestation (index file SHA-256, current component file SHA-256, and for a
 * restore candidate the manager backup SHA-256) proves exactly one safe
 * candidate. It never applies/restores/starts anything and never exposes
 * filesystem paths or hashes in its public result. Target lock/auth binding is
 * intentionally future work.
 */

import { createHash, randomBytes, randomUUID } from "node:crypto";
import { constants as fsConstants } from "node:fs";
import { lstat, open, realpath } from "node:fs/promises";
import { isAbsolute, join, relative, resolve } from "node:path";

import { listJournals } from "./crash-journal.mjs";

const SHA_RE = /^[0-9a-f]{64}$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const INDEX = ".mc-components/index.json";
const COMPONENT_PATH_RE = /^(mods|plugins|world\/datapacks)\/[A-Za-z0-9._-]+(?:\.disabled)?$/;
const BACKUP_RE = /^\.mc-backups\/components\/[^/]+\/[A-Za-z0-9._-]+$/;
const DEFAULT_TTL_MS = 60_000;
const MAX_TTL_MS = 5 * 60_000;
const MAX_TICKETS = 32;
const tickets = new Map();
let clockNow = () => Date.now();

/** Test-only clock injection; production callers cannot supply `now`. */
export function __setRecoveryTicketClockForTests(fn) { clockNow = typeof fn === "function" ? fn : () => Date.now(); }
export function __recoveryTicketCountForTests() { return tickets.size; }

export class RecoveryTicketError extends Error {
  constructor(code, message) {
    super(message);
    this.name = "RecoveryTicketError";
    this.code = code;
  }
}
const fail = (code, message) => { throw new RecoveryTicketError(code, message); };

function inside(root, target) {
  const rel = relative(resolve(root), resolve(target));
  return rel !== "" && !rel.startsWith("..") && !isAbsolute(rel);
}

async function assertNoSymlinkAncestors(base, target) {
  const rel = relative(resolve(base), resolve(target));
  if (!rel || rel.startsWith("..") || isAbsolute(rel)) fail("RECOVERY_TICKET_UNSAFE_PATH", "attested path outside manager root");
  let cur = resolve(base);
  for (const part of rel.split("/").filter(Boolean)) {
    cur = join(cur, part);
    const st = await lstat(cur).catch((e) => {
      if (e.code === "ENOENT") fail("RECOVERY_TICKET_ATTESTATION_MISSING", "attested ancestor missing");
      throw e;
    });
    if (st.isSymbolicLink()) fail("RECOVERY_TICKET_UNSAFE_PATH", "symlink in attested ancestors");
  }
}

async function noFollowHash(path, maxBytes = 4 * 1024 * 1024, wantBytes = false) {
  const st = await lstat(path).catch((e) => {
    if (e.code === "ENOENT") fail("RECOVERY_TICKET_ATTESTATION_MISSING", "attested file missing");
    throw e;
  });
  if (st.isSymbolicLink()) fail("RECOVERY_TICKET_UNSAFE_PATH", "symlink in attested path");
  if (!st.isFile() || st.nlink !== 1) fail("RECOVERY_TICKET_UNSAFE_PATH", "attested file is not single-link regular");
  if (st.size > maxBytes) fail("RECOVERY_TICKET_ATTESTATION_MISSING", "attested file too large");
  let fh;
  try { fh = await open(path, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW); }
  catch { fail("RECOVERY_TICKET_UNSAFE_PATH", "attested file open rejected"); }
  try {
    const fst = await fh.stat();
    if (fst.dev !== st.dev || fst.ino !== st.ino || fst.nlink !== 1) fail("RECOVERY_TICKET_UNSAFE_PATH", "attested identity changed");
    const h = createHash("sha256");
    let total = 0;
    const bufChunks = [];
    const stream = fh.createReadStream({ autoClose: false, highWaterMark: 1024 * 1024 });
    for await (const chunk of stream) {
      total += chunk.length;
      if (total > maxBytes) fail("RECOVERY_TICKET_ATTESTATION_MISSING", "attested file growing");
      h.update(chunk);
      if (wantBytes) bufChunks.push(chunk);
    }
    if (total !== fst.size) fail("RECOVERY_TICKET_UNSAFE_PATH", "attested file changed");
    return { sha256: h.digest("hex"), size: total, ...(wantBytes ? { bytes: Buffer.concat(bufChunks) } : {}) };
  } finally { await fh.close().catch(() => {}); }
}

async function canonicalContext({ dataDir, instanceRoot, instanceId }) {
  if (typeof instanceId !== "string" || !UUID_RE.test(instanceId)) fail("RECOVERY_TICKET_ARGUMENT_INVALID", "bad instanceId");
  const data = await realpath(resolve(dataDir)).catch(() => fail("RECOVERY_TICKET_ROOT_UNTRUSTED", "dataDir missing"));
  const expected = join(data, "instances", instanceId);
  const root = await realpath(resolve(instanceRoot)).catch(() => fail("RECOVERY_TICKET_ROOT_UNTRUSTED", "root missing"));
  if (root !== expected) fail("RECOVERY_TICKET_ROOT_UNTRUSTED", "root is not manager instances/<id>");
  await assertNoSymlinkAncestors(data, root).catch((e) => {
    if (e instanceof RecoveryTicketError) throw e;
    fail("RECOVERY_TICKET_UNSAFE_PATH", "symlink in manager root ancestors");
  });
  return { dataDir: data, root, instanceId, storeKey: `${data}\u0000${root}\u0000${instanceId}` };
}

async function snapshot(ctx) {
  const { dataDir, root, instanceId } = ctx;
  try {
    return await snapshotUnsafe({ dataDir, root, instanceId });
  } catch (e) {
    if (e instanceof RecoveryTicketError) throw e;
    fail("RECOVERY_TICKET_UNAVAILABLE", "recovery snapshot failed safely");
  }
}

async function snapshotUnsafe({ dataDir, root, instanceId }) {
  await assertNoSymlinkAncestors(root, join(root, INDEX)).catch((e) => {
    if (e.code === "RECOVERY_TICKET_ATTESTATION_MISSING") fail("RECOVERY_TICKET_INDEX_MISSING", "manager index missing");
    throw e;
  });
  const index = await noFollowHash(join(root, INDEX), 4 * 1024 * 1024, true).catch((e) => {
    if (e.code === "RECOVERY_TICKET_ATTESTATION_MISSING") fail("RECOVERY_TICKET_INDEX_MISSING", "manager index missing");
    throw e;
  });
  let parsed;
  try { parsed = JSON.parse(index.bytes.toString("utf8")); }
  catch { fail("RECOVERY_TICKET_INDEX_INVALID", "index is not valid JSON"); }
  const journals = await listJournals({ dataDir, instanceId }).catch((e) => {
    fail("RECOVERY_TICKET_JOURNAL_UNAVAILABLE", e.code || "journal unavailable");
  });
  if (journals.invalid.length) fail("RECOVERY_TICKET_JOURNAL_INVALID", "journal contains invalid entries");
  const allowedPhases = new Set(["intent", "committed", "index_applied"]);
  for (const j of journals.journals) {
    if (!allowedPhases.has(j.phase)) fail("RECOVERY_TICKET_CHAIN_INVALID", "unrecognized checkpoint phase");
    if (j.instanceId !== instanceId) fail("RECOVERY_TICKET_CHAIN_INVALID", "journal membership mismatch");
  }
  const intents = journals.journals.filter((j) => j.phase === "intent");
  const terminals = journals.journals.filter((j) => ["committed", "index_applied"].includes(j.phase));
  if (intents.length !== 1) fail("RECOVERY_TICKET_CHAIN_NOT_UNIQUE", "requires exactly one intent");
  if (terminals.length > 1) fail("RECOVERY_TICKET_CHAIN_NOT_UNIQUE", "multiple terminals");
  const intent = intents[0];
  if (terminals.length === 1) {
    const t = terminals[0];
    if (t.intentTxnId !== intent.txnId || t.instanceId !== intent.instanceId ||
        t.operationId !== intent.operationId || t.componentId !== intent.componentId ||
        JSON.stringify(t.old) !== JSON.stringify(intent.old) ||
        JSON.stringify(t.new) !== JSON.stringify(intent.new)) {
      fail("RECOVERY_TICKET_CHAIN_INVALID", "terminal does not match intent");
    }
  }
  const entry = parsed.components?.[intent.componentId];
  if (!entry || typeof entry.path !== "string" || !COMPONENT_PATH_RE.test(entry.path) ||
      isAbsolute(entry.path) || entry.path.includes("..") || !inside(root, join(root, entry.path)) ||
      entry.id !== intent.componentId || entry.kind !== intent.kind) {
    fail("RECOVERY_TICKET_INDEX_INVALID", "component index entry unsafe/mismatched");
  }
  if (typeof entry.sha256 !== "string" || !SHA_RE.test(entry.sha256)) fail("RECOVERY_TICKET_INDEX_INVALID", "entry sha invalid");
  await assertNoSymlinkAncestors(root, join(root, entry.path));
  const current = await noFollowHash(join(root, entry.path));
  const fileMatchesOld = current.sha256 === intent.old?.sha256;
  const fileMatchesNew = current.sha256 === intent.new?.sha256;
  if (!fileMatchesOld && !fileMatchesNew) fail("RECOVERY_TICKET_NO_SAFE_CANDIDATE", "current file is neither declared old nor new");
  const indexMatchesBefore = Boolean(intent.indexBeforeSha256 && intent.indexBeforeSha256 === index.sha256);
  const terminal = terminals[0] ?? null;
  const indexMatchesAfter = Boolean(terminal?.indexAfterSha256 && terminal.indexAfterSha256 === index.sha256);

  let action = null;
  let backupSha256 = null;
  if (fileMatchesOld && indexMatchesBefore) {
    const lastBackup = [...(entry.history || [])].reverse().find((h) => h.backupPath);
    if (!lastBackup || typeof lastBackup.backupPath !== "string" || !BACKUP_RE.test(lastBackup.backupPath) ||
        isAbsolute(lastBackup.backupPath) || lastBackup.backupPath.includes("..")) {
      fail("RECOVERY_TICKET_NO_SAFE_CANDIDATE", "old candidate requires manager backup");
    }
    const backupAbs = join(root, lastBackup.backupPath);
    if (!inside(root, backupAbs)) fail("RECOVERY_TICKET_UNSAFE_PATH", "backup escapes root");
    await assertNoSymlinkAncestors(root, backupAbs);
    const b = await noFollowHash(backupAbs);
    if (!intent.old?.sha256 || b.sha256 !== intent.old.sha256) {
      fail("RECOVERY_TICKET_NO_SAFE_CANDIDATE", "backup bytes do not match intent old");
    }
    backupSha256 = b.sha256;
    action = "restore-old";
  } else if (fileMatchesNew && terminal && indexMatchesAfter) {
    action = "keep-new";
  } else {
    fail("RECOVERY_TICKET_NO_SAFE_CANDIDATE", "no unique fully-attested candidate");
  }
  return {
    instanceId, action,
    attestation: {
      indexSha256: index.sha256,
      fileSha256: current.sha256,
      fileSize: current.size,
      backupSha256,
      indexBeforeSha256: intent.indexBeforeSha256 ?? null,
      indexAfterSha256: terminal?.indexAfterSha256 ?? null,
      intentTxnId: intent.txnId,
      terminalTxnId: terminal?.txnId ?? null,
      componentId: intent.componentId,
    },
  };
}

/** Create an opaque in-memory ticket; returns no paths/hashes. */
export async function createRecoveryTicket({ dataDir, instanceRoot, instanceId, ttlMs = DEFAULT_TTL_MS } = {}) {
  const ctx = await canonicalContext({ dataDir, instanceRoot, instanceId });
  const now = clockNow();
  pruneTickets(now);
  if (tickets.size >= MAX_TICKETS) fail("RECOVERY_TICKET_STORE_FULL", "ticket store is full");
  const snap = await snapshot(ctx);
  const ticketId = randomUUID();
  const verifier = randomBytes(32).toString("hex");
  const expiresAtMs = now + Math.max(1, Math.min(Number(ttlMs) || DEFAULT_TTL_MS, MAX_TTL_MS));
  tickets.set(ticketId, {
    ...snap, storeKey: ctx.storeKey, verifier, expiresAtMs,
    consumed: false, inFlight: null, createdAtMs: now,
  });
  return {
    schemaVersion: 1,
    ticketId, verifier, instanceId, action: snap.action,
    expiresAtMs, confirmationRequired: true,
    applied: false,
    note: "manual confirmation required; target lock/auth binding is future work",
  };
}

function pruneTickets(now) {
  for (const [id, ticket] of tickets) {
    if (now >= ticket.expiresAtMs) tickets.delete(id);
  }
}

export async function consumeRecoveryTicket({ ticketId, verifier, dataDir, instanceRoot, instanceId } = {}) {
  const ctx = await canonicalContext({ dataDir, instanceRoot, instanceId });
  const ticket = tickets.get(ticketId);
  if (!ticket) fail("RECOVERY_TICKET_NOT_FOUND", "ticket not found");
  if (ticket.storeKey !== ctx.storeKey) fail("RECOVERY_TICKET_STORE_MISMATCH", "ticket belongs to another manager dataDir/root");
  if (ticket.instanceId !== instanceId) fail("RECOVERY_TICKET_INSTANCE_MISMATCH", "ticket targets another instance");
  if (ticket.consumed) fail("RECOVERY_TICKET_ALREADY_CONSUMED", "ticket already consumed");
  if (typeof verifier !== "string" || verifier !== ticket.verifier) fail("RECOVERY_TICKET_VERIFIER_MISMATCH", "ticket verifier mismatch");
  if (ticket.inFlight) fail("RECOVERY_TICKET_IN_FLIGHT", "ticket is being consumed");
  const now = clockNow();
  if (now >= ticket.expiresAtMs) fail("RECOVERY_TICKET_EXPIRED", "ticket expired");
  const claim = randomUUID();
  ticket.inFlight = claim; // synchronous claim before any await
  try {
    const snap = await snapshot(ctx);
    // Post-await CAS/rechecks: no second consumer can pass the synchronous claim.
    if (ticket.inFlight !== claim) fail("RECOVERY_TICKET_IN_FLIGHT", "ticket claim changed");
    if (ticket.consumed) fail("RECOVERY_TICKET_ALREADY_CONSUMED", "ticket already consumed");
    if (clockNow() >= ticket.expiresAtMs) fail("RECOVERY_TICKET_EXPIRED", "ticket expired");
    if (snap.action !== ticket.action ||
        JSON.stringify(snap.attestation) !== JSON.stringify(ticket.attestation)) {
      fail("RECOVERY_TICKET_ATTESTATION_CHANGED", "current bytes/index no longer match ticket");
    }
    ticket.consumed = true;
    ticket.inFlight = null;
    return { ok: true, instanceId, action: ticket.action, applied: false, confirmationRequired: true };
  } catch (e) {
    ticket.inFlight = null;
    if (e instanceof RecoveryTicketError) throw e;
    fail("RECOVERY_TICKET_UNAVAILABLE", "recovery ticket verification failed safely");
  }
}

/** Test/ops helper: drop in-memory tickets; does not touch files. */
export function clearRecoveryTickets() { tickets.clear(); }
