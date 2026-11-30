/**
 * Read-only component recovery diagnosis (task61).
 *
 * It reads the manager-owned component index, the crash journal, and hashes the
 * current file / last manager backup. It NEVER writes, applies recovery, starts
 * anything, or reads a path named by a journal. Paths come only from the
 * validated manager index; journals contribute hashes/ids only.
 */

import { createHash } from "node:crypto";
import { constants as fsConstants } from "node:fs";
import { lstat, open, realpath } from "node:fs/promises";
import { isAbsolute, join, relative, resolve, sep } from "node:path";

import { listJournals } from "./crash-journal.mjs";

const SHA_RE = /^[0-9a-f]{64}$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const INDEX = join(".mc-components", "index.json");
const COMPONENT_DIR_RE = /^(mods|plugins|world\/datapacks)\/[A-Za-z0-9._-]+(?:\.disabled)?$/;
const BACKUP_RE = /^\.mc-backups\/components\/[^/]+\/[A-Za-z0-9._-]+$/;

function inside(root, target) {
  const rel = relative(resolve(root), resolve(target));
  return rel !== "" && !rel.startsWith("..") && !isAbsolute(rel);
}

async function assertNoSymlinkAncestors(base, target) {
  const rel = relative(resolve(base), resolve(target));
  if (!rel || rel.startsWith("..") || isAbsolute(rel)) {
    throw Object.assign(new Error("outside root"), { code: "RECOVERY_UNSAFE_PATH" });
  }
  let cur = resolve(base);
  for (const part of rel.split(sep).filter(Boolean)) {
    cur = join(cur, part);
    const st = await lstat(cur).catch((e) => {
      if (e.code === "ENOENT") return null;
      throw e;
    });
    if (!st) return;
    if (st.isSymbolicLink()) throw Object.assign(new Error("symlink ancestor"), { code: "RECOVERY_UNSAFE_PATH" });
  }
}

async function readBoundedNoFollow(path, maxBytes) {
  const st = await lstat(path).catch((e) => {
    if (e.code === "ENOENT") throw Object.assign(new Error("missing"), { code: "RECOVERY_FILE_MISSING" });
    throw e;
  });
  if (st.isSymbolicLink()) throw Object.assign(new Error("symlink"), { code: "RECOVERY_UNSAFE_PATH" });
  if (!st.isFile() || st.nlink !== 1) throw Object.assign(new Error("unsafe file"), { code: "RECOVERY_UNSAFE_PATH" });
  if (st.size > maxBytes) throw Object.assign(new Error("too large"), { code: "RECOVERY_TOO_LARGE" });
  let fh;
  try { fh = await open(path, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW); }
  catch (e) { throw Object.assign(new Error("unsafe open"), { code: "RECOVERY_UNSAFE_PATH", cause: e }); }
  try {
    const fst = await fh.stat();
    if (fst.dev !== st.dev || fst.ino !== st.ino || fst.nlink !== 1) {
      throw Object.assign(new Error("identity changed"), { code: "RECOVERY_UNSAFE_PATH" });
    }
    const buf = await fh.readFile();
    if (buf.length > maxBytes || buf.length !== fst.size) {
      throw Object.assign(new Error("file changed/growing"), { code: "RECOVERY_UNSAFE_PATH" });
    }
    return buf;
  } finally { await fh.close().catch(() => {}); }
}

async function sha256NoFollow(path, maxBytes = 64 * 1024 * 1024) {
  const st = await lstat(path).catch((e) => {
    if (e.code === "ENOENT") throw Object.assign(new Error("missing"), { code: "RECOVERY_FILE_MISSING" });
    throw e;
  });
  if (st.isSymbolicLink()) throw Object.assign(new Error("symlink"), { code: "RECOVERY_UNSAFE_PATH" });
  if (!st.isFile() || st.nlink !== 1) throw Object.assign(new Error("unsafe file"), { code: "RECOVERY_UNSAFE_PATH" });
  if (st.size > maxBytes) throw Object.assign(new Error("too large"), { code: "RECOVERY_TOO_LARGE" });
  let fh;
  try { fh = await open(path, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW); }
  catch (e) { throw Object.assign(new Error("unsafe open"), { code: "RECOVERY_UNSAFE_PATH", cause: e }); }
  try {
    const fst = await fh.stat();
    if (fst.dev !== st.dev || fst.ino !== st.ino || fst.nlink !== 1) {
      throw Object.assign(new Error("identity changed"), { code: "RECOVERY_UNSAFE_PATH" });
    }
    const h = createHash("sha256");
    let total = 0;
    const stream = fh.createReadStream({ autoClose: false, highWaterMark: 1024 * 1024 });
    for await (const chunk of stream) {
      total += chunk.length;
      if (total > maxBytes) throw Object.assign(new Error("file growing"), { code: "RECOVERY_TOO_LARGE" });
      h.update(chunk);
    }
    if (total !== fst.size) throw Object.assign(new Error("file grew/changed"), { code: "RECOVERY_UNSAFE_PATH" });
    return { sha256: h.digest("hex"), size: total };
  } finally { await fh.close().catch(() => {}); }
}

function cleanEntry(root, entry) {
  if (!entry || typeof entry !== "object") return null;
  const path = String(entry.path ?? "");
  if (isAbsolute(path) || path.includes("..") || !COMPONENT_DIR_RE.test(path)) {
    throw Object.assign(new Error("unsafe component path"), { code: "RECOVERY_UNSAFE_INDEX" });
  }
  if (!inside(root, join(root, path))) throw Object.assign(new Error("escape"), { code: "RECOVERY_UNSAFE_INDEX" });
  if (typeof entry.sha256 !== "string" || !SHA_RE.test(entry.sha256)) {
    throw Object.assign(new Error("bad component sha"), { code: "RECOVERY_UNSAFE_INDEX" });
  }
  if (typeof entry.id !== "string" || !/^[A-Za-z0-9:._-]{1,200}$/.test(entry.id)) {
    throw Object.assign(new Error("bad component id"), { code: "RECOVERY_UNSAFE_INDEX" });
  }
  return entry;
}

function cleanBackup(root, backupPath) {
  if (backupPath == null) return null;
  const path = String(backupPath);
  if (isAbsolute(path) || path.includes("..") || !BACKUP_RE.test(path)) {
    throw Object.assign(new Error("unsafe backup path"), { code: "RECOVERY_UNSAFE_INDEX" });
  }
  const abs = join(root, path);
  if (!inside(root, abs)) throw Object.assign(new Error("backup escape"), { code: "RECOVERY_UNSAFE_INDEX" });
  return abs;
}

async function readIndex(root) {
  const path = join(root, INDEX);
  await assertNoSymlinkAncestors(root, path);
  const st = await lstat(path).catch((e) => {
    if (e.code === "ENOENT") return null;
    throw e;
  });
  if (!st) return { components: {} };
  if (st.isSymbolicLink()) throw Object.assign(new Error("index symlink"), { code: "RECOVERY_UNSAFE_INDEX" });
  if (!st.isFile() || st.nlink !== 1) throw Object.assign(new Error("index unsafe"), { code: "RECOVERY_UNSAFE_INDEX" });
  let parsed;
  let buf;
  try { buf = await readBoundedNoFollow(path, 4 * 1024 * 1024); parsed = JSON.parse(buf.toString("utf8")); }
  catch { throw Object.assign(new Error("index invalid"), { code: "RECOVERY_UNSAFE_INDEX" }); }
  if (!parsed || typeof parsed !== "object" || !parsed.components || typeof parsed.components !== "object") {
    throw Object.assign(new Error("index schema"), { code: "RECOVERY_UNSAFE_INDEX" });
  }
  return { components: parsed.components, sha256: createHash("sha256").update(buf).digest("hex") };
}

function action(status) {
  return status === "healthy" || status === "committed" ? [] : ["MANUAL_REVIEW"];
}

/**
 * @returns compact diagnosis: no paths, no automatic apply/recommendation beyond
 * a manual-review marker. Unknown/ambiguous evidence fails closed.
 */
async function trustedManagerRoot(dataDir, instanceRoot, instanceId) {
  let data;
  try { data = await realpath(resolve(dataDir)); }
  catch { throw Object.assign(new Error("dataDir missing"), { code: "RECOVERY_ROOT_UNTRUSTED" }); }
  const expected = join(data, "instances", instanceId);
  let expectedReal;
  let rootReal;
  try {
    expectedReal = await realpath(expected);
    rootReal = await realpath(resolve(instanceRoot));
  } catch { throw Object.assign(new Error("root missing"), { code: "RECOVERY_ROOT_UNTRUSTED" }); }
  if (rootReal !== expectedReal) throw Object.assign(new Error("root not manager-owned"), { code: "RECOVERY_ROOT_UNTRUSTED" });
  // Reject symlinked ancestors from manager dataDir down to the instance root.
  await assertNoSymlinkAncestors(data, rootReal);
  return rootReal;
}

export async function inspectRecoveryPlan({ dataDir, instanceRoot, instanceId, txnId = null } = {}) {
  if (typeof instanceId !== "string" || !UUID_RE.test(instanceId)) {
    throw Object.assign(new Error("bad instanceId"), { code: "RECOVERY_ARGUMENT_INVALID" });
  }
  let root;
  try { root = await trustedManagerRoot(dataDir, instanceRoot, instanceId); }
  catch (e) { return { status: "blocked", reason: e.code || "RECOVERY_ROOT_UNTRUSTED", componentId: null, actions: ["MANUAL_REVIEW"] }; }
  let index;
  try { index = await readIndex(root); }
  catch (e) { return { status: "blocked", reason: e.code, componentId: null, actions: ["MANUAL_REVIEW"] }; }
  let journals;
  try {
    const listed = await listJournals({ dataDir, instanceId });
    if (listed.invalid.length) return { status: "blocked", reason: "JOURNAL_INVALID", componentId: null, actions: ["MANUAL_REVIEW"] };
    journals = listed.journals;
  } catch (e) {
    if (e.code === "JOURNAL_MISSING") journals = [];
    else return { status: "blocked", reason: e.code || "JOURNAL_UNSAFE", componentId: null, actions: ["MANUAL_REVIEW"] };
  }
  if (journals.length === 0) {
    // No manager journal: healthy old/no mutation, but do not rehash every
    // historical component just to claim more.
    return { status: "healthy", reason: "NO_JOURNAL", componentId: null, actions: [] };
  }
  const intents = new Map();
  const terminals = [];
  for (const j of journals) {
    if (j.phase === "intent") intents.set(j.txnId, j);
    else if (["committed", "index_applied"].includes(j.phase)) terminals.push(j);
    else return { status: "blocked", reason: "JOURNAL_INCOMPLETE", componentId: null, actions: ["MANUAL_REVIEW"] };
  }
  if (intents.size !== 1 || terminals.length > 1) {
    return { status: "ambiguous", reason: "MULTIPLE_OR_MISSING_INTENTS", componentId: null, actions: ["MANUAL_REVIEW"] };
  }
  const intent = [...intents.values()][0];
  if (txnId && txnId !== intent.txnId) {
    return { status: "ambiguous", reason: "TXN_NOT_FOUND", componentId: null, actions: ["MANUAL_REVIEW"] };
  }
  let entry;
  try { entry = cleanEntry(root, index.components?.[intent.componentId]); }
  catch (e) { return { status: "blocked", reason: e.code || "RECOVERY_UNSAFE_INDEX", componentId: null, actions: ["MANUAL_REVIEW"] }; }
  if (!entry) return { status: "blocked", reason: "COMPONENT_INDEX_MISSING", componentId: intent.componentId, actions: ["MANUAL_REVIEW"] };
  const currentPath = join(root, entry.path);
  try { await assertNoSymlinkAncestors(root, currentPath); }
  catch (e) { return { status: "blocked", reason: e.code || "RECOVERY_UNSAFE_PATH", componentId: entry.id, actions: ["MANUAL_REVIEW"] }; }
  let current;
  try { current = await sha256NoFollow(currentPath); }
  catch (e) { return { status: "blocked", reason: e.code || "CURRENT_FILE_UNSAFE", componentId: entry.id, actions: ["MANUAL_REVIEW"] }; }
  const indexNew = entry.sha256 === intent.new?.sha256;
  const indexOld = entry.sha256 === intent.old?.sha256;
  const indexBeforeMatches = Boolean(intent.indexBeforeSha256 && index.sha256 === intent.indexBeforeSha256);
  const terminalIndexAfterSha256 = terminals[0]?.indexAfterSha256 ?? null;
  const currentNew = current.sha256 === intent.new?.sha256;
  const currentOld = current.sha256 === intent.old?.sha256;
  const fileState = currentNew ? "new" : currentOld ? "old" : "unknown";
  const indexState = indexNew ? "new" : indexOld ? "old" : "unknown";
  let backupState = "absent";
  const lastBackup = [...(entry.history || [])].reverse().find((h) => h.backupPath);
  if (lastBackup) {
    let backupAbs;
    try {
      backupAbs = cleanBackup(root, lastBackup.backupPath);
      await assertNoSymlinkAncestors(root, backupAbs);
    } catch (e) {
      return { status: "blocked", reason: e.code || "RECOVERY_UNSAFE_INDEX", componentId: entry.id, actions: ["MANUAL_REVIEW"] };
    }
    try {
      const b = await sha256NoFollow(backupAbs);
      backupState = b.sha256 === intent.old?.sha256 ? "old" : "unknown";
    } catch (e) { backupState = e.code === "RECOVERY_FILE_MISSING" ? "missing" : "unsafe"; }
  }
  let terminal = null;
  if (terminals.length === 1 && terminals[0].intentTxnId === intent.txnId) {
    const t = terminals[0];
    if (t.instanceId !== intent.instanceId || t.operationId !== intent.operationId ||
        t.componentId !== intent.componentId || t.kind !== intent.kind ||
        JSON.stringify(t.old) !== JSON.stringify(intent.old) ||
        JSON.stringify(t.new) !== JSON.stringify(intent.new)) {
      return { status: "blocked", reason: "TERMINAL_MISMATCH", componentId: entry.id, actions: ["MANUAL_REVIEW"] };
    }
    terminal = t;
  } else if (terminals.length === 1) {
    return { status: "blocked", reason: "ORPHAN_TERMINAL", componentId: entry.id, actions: ["MANUAL_REVIEW"] };
  }
  const indexAfterMatches = Boolean(terminalIndexAfterSha256 && index.sha256 === terminalIndexAfterSha256);
  if (terminal && !terminal.indexAfterSha256) {
    return { status: "ambiguous", reason: "TERMINAL_INDEX_DIGEST_MISSING", componentId: entry.id, fileState, indexState, backupState, actions: ["MANUAL_REVIEW"] };
  }
  if (terminal && fileState === "new" && indexAfterMatches) {
    return {
      status: "committed", reason: null, componentId: entry.id,
      fileState, indexState, backupState, indexBeforeMatches, indexAfterMatches, actions: [],
    };
  }
  if (terminal && fileState === "new" && !indexAfterMatches) {
    return { status: "mixed", reason: "INDEX_DIGEST_MISMATCH", componentId: entry.id, fileState, indexState, backupState, actions: ["MANUAL_REVIEW"] };
  }
  if (fileState === "old" && indexState === "old" && indexBeforeMatches && backupState === "old") {
    return { status: "old", reason: "INTENT_NOT_COMMITTED", componentId: entry.id, fileState, indexState, backupState, actions: ["MANUAL_REVIEW"] };
  }
  if (fileState === "new" && indexState === "old") {
    return { status: "mixed", reason: "FILE_NEW_INDEX_OLD", componentId: entry.id, fileState, indexState, backupState, actions: ["MANUAL_REVIEW"] };
  }
  if (fileState === "old" && indexState === "new") {
    return { status: "mixed", reason: "FILE_OLD_INDEX_NEW", componentId: entry.id, fileState, indexState, backupState, actions: ["MANUAL_REVIEW"] };
  }
  return {
    status: "ambiguous", reason: "FILE_OR_INDEX_UNKNOWN",
    componentId: entry.id, fileState, indexState, backupState, actions: ["MANUAL_REVIEW"],
  };
}
