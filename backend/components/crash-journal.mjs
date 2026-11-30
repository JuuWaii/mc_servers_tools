/**
 * Component mutation journal and pending removal checkpoint.
 *
 * Component writers and startup consult evidence stored under caller-trusted
 * dataDir. Records carry identities and digests; this module derives all paths.
 */

import { randomUUID } from "node:crypto";
import { constants as fsConstants } from "node:fs";
import { open, lstat, link, mkdir, readdir, realpath, rename, rm, unlink } from "node:fs/promises";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { fsyncDir, writeFileDurable } from "../imports/durable.mjs";

export const JOURNAL_SCHEMA = 1;
export const JOURNAL_PHASES = new Set([
  "intent", "staged", "backup_ready", "file_swapped", "index_applied",
  "committed", "failed", "recovery_required",
]);
const KIND = new Set(["mod", "plugin", "datapack"]);
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const COMPONENT_ID_RE = /^[A-Za-z0-9:._-]{1,200}$/;
const SHA_RE = /^[0-9a-f]{64}$/;
const MAX_JOURNAL_BYTES = 256 * 1024;

export class JournalError extends Error {
  constructor(code, message, detail = undefined) {
    super(message);
    this.name = "JournalError";
    this.code = code;
    this.detail = detail;
  }
}

function fail(code, message, detail) { return new JournalError(code, message, detail); }
function isPlainObject(v) {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}
function safeDataDir(dataDir) {
  if (typeof dataDir !== "string" || !dataDir || !isAbsolute(dataDir)) {
    throw fail("JOURNAL_DATADIR_INVALID", "dataDir must be a caller-trusted absolute path");
  }
  return resolve(dataDir);
}
async function canonicalDataDir(dataDir) {
  const abs = safeDataDir(dataDir);
  const st = await lstatOrNull(abs);
  if (!st || st.isSymbolicLink() || !st.isDirectory()) {
    throw fail("JOURNAL_DATADIR_INVALID", "dataDir must be an existing directory");
  }
  return realpath(abs);
}
function rootDir(dataDir) { return join(dataDir, "components-journal"); }
function instanceDir(dataDir, instanceId) { return join(rootDir(dataDir), instanceId); }
function journalPath(dataDir, instanceId, txnId) {
  return join(instanceDir(dataDir, instanceId), `${txnId}.json`);
}

async function lstatOrNull(path) {
  try { return await lstat(path); } catch (e) {
    if (e.code === "ENOENT") return null;
    throw e;
  }
}

async function assertSafeDir(path, { create = false } = {}) {
  const st = await lstatOrNull(path);
  if (st?.isSymbolicLink()) throw fail("JOURNAL_UNSAFE", "journal directory is a symlink");
  if (st && !st.isDirectory()) throw fail("JOURNAL_UNSAFE", "journal path is not a directory");
  if (!st) {
    if (!create) throw fail("JOURNAL_MISSING", "journal directory missing");
    await mkdir(path, { recursive: false, mode: 0o700 });
  }
  const real = await realpath(path);
  if (real !== resolve(path)) throw fail("JOURNAL_UNSAFE", "journal directory resolves outside the expected path");
}

function validateId(kind, value) {
  if (typeof value !== "string" || !UUID_RE.test(value)) {
    throw fail("JOURNAL_ID_INVALID", `${kind} id must be lowercase UUID-shaped`);
  }
  return value;
}

const ALLOWED_KEYS = new Set([
  "schemaVersion", "txnId", "intentTxnId", "instanceId", "componentId", "kind", "operationId",
  "phase", "old", "new", "indexBeforeSha256", "indexAfterSha256",
  "createdAt", "updatedAt",
]);
const ALLOWED_FILE_KEYS = new Set(["sha256", "size", "indexGeneration"]);

export function validateJournal(record) {
  if (!isPlainObject(record)) throw fail("JOURNAL_INVALID", "journal must be an object");
  for (const key of Object.keys(record)) {
    if (!ALLOWED_KEYS.has(key)) throw fail("JOURNAL_INVALID", `unknown journal key: ${key}`);
  }
  if (record.schemaVersion !== JOURNAL_SCHEMA) throw fail("JOURNAL_INVALID", "unsupported schemaVersion");
  validateId("txn", record.txnId);
  if (record.intentTxnId != null) validateId("intent", record.intentTxnId);
  if (["committed", "index_applied"].includes(record.phase) && record.intentTxnId == null) {
    throw fail("JOURNAL_INVALID", "committed checkpoint must link intentTxnId");
  }
  if (!["committed", "index_applied"].includes(record.phase) && record.intentTxnId != null) {
    throw fail("JOURNAL_INVALID", "only terminal checkpoints may link intentTxnId");
  }
  validateId("instance", record.instanceId);
  if (typeof record.componentId !== "string" || !COMPONENT_ID_RE.test(record.componentId)) {
    throw fail("JOURNAL_INVALID", "invalid componentId");
  }
  if (!KIND.has(record.kind)) throw fail("JOURNAL_INVALID", "invalid kind");
  if (!JOURNAL_PHASES.has(record.phase)) throw fail("JOURNAL_INVALID", "invalid phase");
  if (record.operationId != null && (typeof record.operationId !== "string" || record.operationId.length > 200)) {
    throw fail("JOURNAL_INVALID", "invalid operationId");
  }
  const checkFile = (value, name) => {
    if (value == null) return;
    if (!isPlainObject(value)) throw fail("JOURNAL_INVALID", `${name} must be an object`);
    for (const key of Object.keys(value)) {
      if (!ALLOWED_FILE_KEYS.has(key)) throw fail("JOURNAL_INVALID", `${name} has unknown key: ${key}`);
    }
    if (typeof value.sha256 !== "string" || !SHA_RE.test(value.sha256)) {
      throw fail("JOURNAL_INVALID", `${name}.sha256 invalid`);
    }
    if (!Number.isInteger(value.size) || value.size < 0) throw fail("JOURNAL_INVALID", `${name}.size invalid`);
    if (!Number.isInteger(value.indexGeneration) || value.indexGeneration < 0) {
      throw fail("JOURNAL_INVALID", `${name}.indexGeneration invalid`);
    }
  };
  checkFile(record.old, "old");
  checkFile(record.new, "new");
  for (const name of ["indexBeforeSha256", "indexAfterSha256"]) {
    if (record[name] != null && !SHA_RE.test(String(record[name]))) {
      throw fail("JOURNAL_INVALID", `${name} invalid`);
    }
  }
  for (const name of ["createdAt", "updatedAt"]) {
    if (record[name] != null && Number.isNaN(Date.parse(record[name]))) {
      throw fail("JOURNAL_INVALID", `${name} invalid`);
    }
  }
  return record;
}

function normalize(record) {
  if (!isPlainObject(record)) throw fail("JOURNAL_INVALID", "journal must be an object");
  for (const key of Object.keys(record)) {
    if (!ALLOWED_KEYS.has(key)) throw fail("JOURNAL_INVALID", `unknown journal key: ${key}`);
  }
  const out = {
    schemaVersion: JOURNAL_SCHEMA,
    txnId: record.txnId,
    intentTxnId: record.intentTxnId ?? null,
    instanceId: record.instanceId,
    componentId: record.componentId,
    kind: record.kind,
    operationId: record.operationId ?? null,
    phase: record.phase,
    old: record.old ?? null,
    new: record.new ?? null,
    indexBeforeSha256: record.indexBeforeSha256 ?? null,
    indexAfterSha256: record.indexAfterSha256 ?? null,
    createdAt: record.createdAt ?? new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  };
  return validateJournal(out);
}

async function safeLock(path) {
  let fh;
  try {
    fh = await open(path, "wx", 0o600);
    return { release: async () => { await fh.close().catch(() => {}); await rm(path, { force: true }); } };
  } catch (e) {
    if (e.code === "EEXIST") throw fail("JOURNAL_LOCKED", "journal writer is already locked");
    throw e;
  }
}

/** Write a new journal; never overwrite/deletely remove prior evidence. */
export async function writeJournal({ dataDir, journal, fsyncDirImpl = undefined } = {}) {
  const record = normalize(journal);
  const data = await canonicalDataDir(dataDir);
  const root = rootDir(data);
  await assertSafeDir(root, { create: true });
  const idir = instanceDir(data, record.instanceId);
  await assertSafeDir(idir, { create: true });
  const stageDir = join(idir, ".staging");
  await assertSafeDir(stageDir, { create: true });
  const finalPath = journalPath(data, record.instanceId, record.txnId);

  // Acquire only after all directory checks; any later failure releases in finally.
  const lock = await safeLock(join(idir, ".writer.lock"));
  const stage = join(stageDir, `${record.txnId}-${randomUUID()}.json`);
  let fh;
  let linked = false;
  try {
    fh = await open(stage, "wx", 0o600);
    await fh.writeFile(JSON.stringify(record, null, 2) + "\n");
    await fh.sync();
    await fh.close(); fh = undefined;

    // POSIX same-device hardlink is the no-overwrite publication primitive:
    // link() fails EEXIST atomically; then unlink the staging name. During the
    // tiny window the final path has nlink=2 and is rejected by readers.
    try {
      await link(stage, finalPath);
    } catch (e) {
      if (e.code === "EEXIST") throw fail("JOURNAL_EXISTS", "journal already exists; refusing to overwrite evidence");
      throw e;
    }
    linked = true;
    const idirFh = await open(idir, "r");
    try { await idirFh.sync(); } finally { await idirFh.close().catch(() => {}); }
    try {
      await unlink(stage);
      linked = false;
    } catch (e) {
      throw fail("JOURNAL_PUBLISH_INCOMPLETE", "journal has two links; evidence left for diagnostics", {
        code: e.code || "UNLINK_FAILED",
      });
    }
    try {
      if (fsyncDirImpl) await fsyncDirImpl(idir);
      else { const f = await open(idir, "r"); try { await f.sync(); } finally { await f.close().catch(() => {}); } }
    } catch {
      record.durabilityWarning = { code: "JOURNAL_DIR_FSYNC_FAILED" };
    }
    return record;
  } finally {
    if (fh) await fh.close().catch(() => {});
    if (!linked) await rm(stage, { force: true }).catch(() => {});
    await lock.release().catch(() => {});
  }
}

export async function readJournal({ dataDir, instanceId, txnId } = {}) {
  validateId("instance", instanceId);
  validateId("txn", txnId);
  const data = await canonicalDataDir(dataDir);
  const root = rootDir(data);
  await assertSafeDir(root, { create: false });
  const idir = instanceDir(data, instanceId);
  await assertSafeDir(idir, { create: false });
  const record = validateJournal(await readJournalJson(journalPath(data, instanceId, txnId)));
  if (record.instanceId !== instanceId || record.txnId !== txnId) {
    throw fail("JOURNAL_BINDING_MISMATCH", "journal ids do not match requested path");
  }
  return record;
}

async function readJournalJson(path) {
  const lst = await lstatOrNull(path);
  if (!lst) throw fail("JOURNAL_NOT_FOUND", "journal not found");
  if (lst.isSymbolicLink()) throw fail("JOURNAL_UNSAFE", "journal final path is a symlink");
  if (!lst.isFile() || lst.nlink !== 1) throw fail("JOURNAL_UNSAFE", "journal must be a single-link regular file");
  let fh;
  try {
    fh = await open(path, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK);
  } catch (e) {
    if (e.code === "ENOENT") throw fail("JOURNAL_NOT_FOUND", "journal not found");
    if (e.code === "ELOOP") throw fail("JOURNAL_UNSAFE", "journal final path is a symlink");
    throw e;
  }
  try {
    const st = await fh.stat();
    if (!st.isFile() || st.nlink !== 1) throw fail("JOURNAL_UNSAFE", "journal must be a single-link regular file");
    if (st.dev !== lst.dev || st.ino !== lst.ino) {
      throw fail("JOURNAL_UNSAFE", "journal identity changed between lstat and open");
    }
    if (st.size > MAX_JOURNAL_BYTES) throw fail("JOURNAL_TOO_LARGE", "journal exceeds size limit");
    const text = await fh.readFile("utf8");
    let parsed;
    try { parsed = JSON.parse(text); } catch { throw fail("JOURNAL_INVALID", "journal is not valid JSON"); }
    return parsed;
  } finally {
    await fh.close().catch(() => {});
  }
}

async function removalJournalPath(dataDir, instanceId, create = false) {
  validateId("instance", instanceId);
  const data = await canonicalDataDir(dataDir);
  const root = rootDir(data);
  const dir = instanceDir(data, instanceId);
  await assertSafeDir(root, { create });
  await assertSafeDir(dir, { create });
  return join(dir, "pending-removal.json");
}

function validateRemoval(record, instanceId) {
  if (!isPlainObject(record) || record.schemaVersion !== JOURNAL_SCHEMA || record.instanceId !== instanceId ||
      typeof record.txnId !== "string" || !UUID_RE.test(record.txnId) ||
      typeof record.componentId !== "string" || !COMPONENT_ID_RE.test(record.componentId) ||
      !SHA_RE.test(record.indexBeforeSha256 ?? "") || !SHA_RE.test(record.indexAfterSha256 ?? "") ||
      typeof record.rootDevice !== "string" || !/^\d+$/.test(record.rootDevice) ||
      typeof record.rootInode !== "string" || !/^\d+$/.test(record.rootInode) ||
      typeof record.createdAt !== "string" || Number.isNaN(Date.parse(record.createdAt))) {
    throw fail("JOURNAL_UNSAFE", "invalid component removal checkpoint");
  }
  return record;
}

export async function readPendingRemoval({ dataDir, instanceId }) {
  try {
    const path = await removalJournalPath(dataDir, instanceId);
    return validateRemoval(await readJournalJson(path), instanceId);
  } catch (e) {
    if (["JOURNAL_MISSING", "JOURNAL_NOT_FOUND"].includes(e.code)) return null;
    if (e.code?.startsWith("JOURNAL_")) {
      throw fail("COMPONENT_JOURNAL_UNSAFE", "component removal checkpoint cannot be read safely");
    }
    throw e;
  }
}

// The caller holds the durable instance lock throughout marker and instance writes.
export async function writePendingRemoval({ dataDir, instanceId, record }) {
  const path = await removalJournalPath(dataDir, instanceId, true);
  const checkpoint = validateRemoval({ schemaVersion: JOURNAL_SCHEMA, ...record }, instanceId);
  const dir = dirname(path);
  if (await lstatOrNull(path)) {
    if (JSON.stringify(await readJournalJson(path)) !== JSON.stringify(checkpoint)) {
      throw fail("COMPONENT_JOURNAL_INCOMPLETE", "another component removal is already pending");
    }
  } else {
    const stage = join(dir, ".pending-removal.tmp");
    try {
      await rm(stage, { force: true });
      await writeFileDurable(stage, JSON.stringify(checkpoint) + "\n", { mode: 0o600 });
      await rename(stage, path);
    } finally {
      await rm(stage, { force: true });
    }
  }
  await fsyncDir(dir);
  await fsyncDir(dirname(dir));
  await fsyncDir(dirname(dirname(dir)));
}

export async function clearPendingRemoval({ dataDir, instanceId }) {
  const path = await removalJournalPath(dataDir, instanceId);
  await unlink(path);
  await fsyncDir(dirname(path));
}

export async function listJournals({ dataDir, instanceId } = {}) {
  validateId("instance", instanceId);
  const data = await canonicalDataDir(dataDir);
  const root = rootDir(data);
  await assertSafeDir(root, { create: false });
  const idir = instanceDir(data, instanceId);
  await assertSafeDir(idir, { create: false });
  const names = await readdir(idir);
  const journals = [];
  const invalid = [];
  for (const name of names.sort()) {
    const m = /^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.json$/.exec(name);
    if (!m) continue;
    try {
      journals.push(await readJournal({ dataDir: data, instanceId, txnId: m[1] }));
    } catch (e) {
      invalid.push({ name, code: e.code || "JOURNAL_INVALID", reason: e.message });
    }
  }
  return { journals, invalid };
}

/**
 * Classify from declared checkpoints only; caller may pass observed hashes/index
 * generation (values, not paths). Never reads a journal-named path.
 */
export function classifyJournal(record, observed = null) {
  validateJournal(record);
  const obs = observed && isPlainObject(observed) ? observed : null;
  for (const key of Object.keys(obs ?? {})) {
    if (!["fileSha256", "indexSha256", "indexGeneration"].includes(key)) {
      throw fail("JOURNAL_INVALID", `unknown observed key: ${key}`);
    }
  }
  if (obs?.fileSha256 && !SHA_RE.test(String(obs.fileSha256))) throw fail("JOURNAL_INVALID", "observed file hash invalid");
  if (obs?.indexSha256 && !SHA_RE.test(String(obs.indexSha256))) throw fail("JOURNAL_INVALID", "observed index hash invalid");
  if (obs?.indexGeneration != null && (!Number.isInteger(obs.indexGeneration) || obs.indexGeneration < 0)) {
    throw fail("JOURNAL_INVALID", "observed indexGeneration invalid");
  }
  const matchesNew = Boolean(obs?.fileSha256 && record.new?.sha256 === obs.fileSha256);
  const matchesIndex = Boolean(obs?.indexSha256 && record.indexAfterSha256 === obs.indexSha256);
  if (record.phase === "committed") {
    if (!matchesNew || !matchesIndex) {
      return { status: "needs_reconciliation", reason: "committed requires observed new file AND index hashes" };
    }
    return { status: "committed", reason: null };
  }
  if (record.phase === "recovery_required") return { status: "needs_reconciliation", reason: "journal marked recovery_required" };
  if (["intent", "staged", "backup_ready"].includes(record.phase)) {
    return { status: "incomplete", reason: "no file publication checkpoint" };
  }
  if (record.phase === "file_swapped") {
    return { status: "needs_reconciliation", reason: "file may be new while index is still old" };
  }
  if (record.phase === "index_applied") {
    if (!matchesNew || !matchesIndex) {
      return { status: "needs_reconciliation", reason: "index_applied requires observed new file AND index hashes" };
    }
    return { status: "committed", reason: null };
  }
  return { status: "unknown", reason: `phase ${record.phase}` };
}

/**
 * Gate startup and new component writes on an incomplete/undecodable
 * checkpoint. Only the original removal action may resume its own marker.
 */
export async function assertComponentJournalClear({ dataDir, instanceId, resumeRemovalFor = null } = {}) {
  const removal = await readPendingRemoval({ dataDir, instanceId });
  if (removal && removal.componentId !== resumeRemovalFor) {
    throw fail("COMPONENT_JOURNAL_INCOMPLETE", "component removal is pending; retry the confirmed removal", {
      pending: [{ txnId: removal.txnId, phase: "removing", componentId: removal.componentId }],
    });
  }
  validateId("instance", instanceId);
  let listed;
  try {
    listed = await listJournals({ dataDir, instanceId });
  } catch (e) {
    if (e.code === "JOURNAL_MISSING") return { ok: true, journals: 0, pending: [] };
    if (e.code === "JOURNAL_UNSAFE") {
      throw fail("COMPONENT_JOURNAL_UNSAFE", "component journal directory is unsafe", { cause: e.code });
    }
    throw e;
  }
  if (listed.invalid.length > 0) {
    throw fail("COMPONENT_JOURNAL_UNSAFE", "component journal contains undecodable entries", {
      invalid: listed.invalid.map((x) => ({ name: x.name, code: x.code })),
    });
  }
  if (listed.journals.length === 0) return { ok: true, journals: 0, pending: [], ...(removal ? { removal } : {}) };

  const intents = new Map();
  const terminals = [];
  for (const journal of listed.journals) {
    if (journal.phase === "intent") {
      if (intents.has(journal.txnId)) {
        throw fail("COMPONENT_JOURNAL_AMBIGUOUS", "duplicate intent txnId", { txnId: journal.txnId });
      }
      intents.set(journal.txnId, journal);
    } else if (["committed", "index_applied"].includes(journal.phase)) {
      terminals.push(journal);
    } else {
      throw fail("COMPONENT_JOURNAL_INCOMPLETE", "component journal has an incomplete operation; manual recovery required", {
        pending: [{ txnId: journal.txnId, operationId: journal.operationId, phase: journal.phase, componentId: journal.componentId }],
      });
    }
  }

  const byIntent = new Map();
  for (const terminal of terminals) {
    if (!intents.has(terminal.intentTxnId)) {
      throw fail("COMPONENT_JOURNAL_UNSAFE", "terminal checkpoint references unknown intent", {
        txnId: terminal.txnId, intentTxnId: terminal.intentTxnId,
      });
    }
    const list = byIntent.get(terminal.intentTxnId) ?? [];
    list.push(terminal);
    byIntent.set(terminal.intentTxnId, list);
  }

  const pending = [];
  for (const [intentId, intent] of intents) {
    const linked = byIntent.get(intentId) ?? [];
    if (linked.length > 1) {
      throw fail("COMPONENT_JOURNAL_AMBIGUOUS", "multiple terminal checkpoints for one intent", {
        intentTxnId: intentId, terminals: linked.map((x) => x.txnId),
      });
    }
    if (linked.length === 0) {
      pending.push({ txnId: intent.txnId, operationId: intent.operationId, phase: intent.phase, componentId: intent.componentId });
      continue;
    }
    const terminal = linked[0];
    const sameBinding = terminal.instanceId === intent.instanceId
      && terminal.operationId === intent.operationId
      && terminal.componentId === intent.componentId
      && terminal.kind === intent.kind;
    const sameDeclared = JSON.stringify(terminal.old) === JSON.stringify(intent.old)
      && JSON.stringify(terminal.new) === JSON.stringify(intent.new)
      && terminal.indexBeforeSha256 === intent.indexBeforeSha256;
    if (!sameBinding || !sameDeclared) {
      throw fail("COMPONENT_JOURNAL_UNSAFE", "terminal checkpoint does not match its intent", {
        intentTxnId: intentId, terminalTxnId: terminal.txnId,
      });
    }
  }
  for (const terminal of terminals) {
    if (!byIntent.has(terminal.intentTxnId)) {
      throw fail("COMPONENT_JOURNAL_UNSAFE", "orphan terminal checkpoint", { txnId: terminal.txnId });
    }
  }
  if (pending.length) {
    throw fail("COMPONENT_JOURNAL_INCOMPLETE", "component journal has an incomplete operation; manual recovery required", { pending });
  }
  return { ok: true, journals: listed.journals.length, pending: [], ...(removal ? { removal } : {}) };
}
