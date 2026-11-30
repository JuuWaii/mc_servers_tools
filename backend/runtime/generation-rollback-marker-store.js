// R95 private test-only durable no-clobber rollback marker store. It persists
// exactly one runtime R95 rollback-completion record at:
//   <dataDir>/generation-bindings/<instanceId>/<nonce>.rollback.json
// Separate minimal helpers; original generation-binding-record store is untouched.
// No production callers/startup/lifecycle wiring; no authorization.
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID, createHash } from 'node:crypto';
import {
  decodeManagedRollbackCompletion,
  encodeManagedRollbackCompletion,
} from './generation-managed-rollback-completion.js';
import { readGenerationBindingRecord } from './generation-binding-record-store.js';

const O_NOFOLLOW = fs.constants.O_NOFOLLOW ?? 0;
const O_DIRECTORY = fs.constants.O_DIRECTORY ?? 0;
const O_NONBLOCK = fs.constants.O_NONBLOCK ?? 0;
const MAX_BYTES = 64 * 1024;
const TMP_PREFIX = '.rollback-tmp-';
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const LOCK_PURPOSES = new Set(['core-write', 'migration']);

function fail(code, message, details = {}) { const e = new Error(message); e.code = code; Object.assign(e, details); throw e; }
function sha(buf) { return createHash('sha256').update(buf).digest('hex'); }
function same(a, b) { return a.dev === b.dev && a.ino === b.ino && a.mode === b.mode && a.nlink === b.nlink && a.size === b.size && a.mtimeMs === b.mtimeMs && a.ctimeMs === b.ctimeMs; }
function sameDir(a, b) { return Boolean(a && b && a.dev === b.dev && a.ino === b.ino && a.mode === b.mode); }
function uuid(v, label) { if (typeof v !== 'string' || !UUID_RE.test(v)) fail('ROLLBACK_MARKER_ID_INVALID', `${label} 必须 UUID`); }
function canonicalAbs(v, label) {
  if (typeof v !== 'string' || !path.isAbsolute(v) || path.normalize(v) !== v || v.includes('\0')) fail('ROLLBACK_MARKER_ROOT_INVALID', `${label} 必须是 canonical 绝对路径`);
  return v;
}
function dirIdentity(st) { return { dev: st.dev, ino: st.ino, mode: st.mode, nlink: st.nlink }; }
function rootDirIdentity(dir, label) {
  canonicalAbs(dir, label);
  let st;
  try { st = fs.lstatSync(dir); } catch (e) { if (e.code === 'ENOENT') fail('ROLLBACK_MARKER_ROOT_ABSENT', `${label} 不存在`); fail('ROLLBACK_MARKER_ROOT_UNSAFE', `${label} 不可读`); }
  if (!st.isDirectory() || st.isSymbolicLink() || fs.realpathSync(dir) !== dir) fail('ROLLBACK_MARKER_ROOT_UNSAFE', `${label} 必须是 canonical 真实目录`);
  return dirIdentity(st);
}
function fsyncDir(dir, label) {
  const lst = fs.lstatSync(dir);
  if (!lst.isDirectory() || lst.isSymbolicLink() || fs.realpathSync(dir) !== dir) fail('ROLLBACK_MARKER_PARENT_UNSAFE', `${label} 目录不安全`);
  let fd = null;
  try {
    fd = fs.openSync(dir, fs.constants.O_RDONLY | O_DIRECTORY | O_NOFOLLOW);
    const st = fs.fstatSync(fd);
    if (!st.isDirectory() || st.dev !== lst.dev || st.ino !== lst.ino || st.mode !== lst.mode) fail('ROLLBACK_MARKER_PARENT_UNSAFE', `${label} fd 身份不一致`);
    fs.fsyncSync(fd);
  } catch (e) {
    if (e?.code?.startsWith('ROLLBACK_MARKER_')) throw e;
    fail('ROLLBACK_MARKER_FSYNC_FAILED', `${label} fsync 失败`);
  } finally { if (fd !== null) { try { fs.closeSync(fd); } catch { /* ignore */ } } }
}
function validateLock(lock, record) {
  if (!lock || typeof lock !== 'object' || typeof lock.operationId !== 'string' || !lock.operationId || !LOCK_PURPOSES.has(lock.purpose)) {
    fail('ROLLBACK_MARKER_LOCK_FACTS_INVALID', '需要 lock:{operationId,purpose}');
  }
  if (record && lock.operationId !== record.terminalRollbackOperationId) {
    fail('ROLLBACK_MARKER_TERMINAL_OPERATION_MISMATCH', 'lock.operationId 必须等于 marker terminalRollbackOperationId');
  }
  return lock;
}
function assertLease(locks, instanceId, token, lock, phase) {
  if (!locks || typeof locks.assertOwned !== 'function' || typeof token !== 'string' || !token) fail('ROLLBACK_MARKER_LOCK_REQUIRED', '需要活 lease/assertOwned + lockToken');
  let details;
  try { details = locks.assertOwned(instanceId, token, { purpose: lock.purpose }); }
  catch { fail('ROLLBACK_MARKER_LOCK_LOST', `${phase} lease 不可用`); }
  if (!details || details.holderPurpose !== lock.purpose || details.holderOperationId !== lock.operationId) fail('ROLLBACK_MARKER_LOCK_BINDING_MISMATCH', `${phase} lease operation/purpose 与 caller lock 不一致`);
}
function bindingsPath(dataDir) { return path.join(dataDir, 'generation-bindings'); }
function instancePath(dataDir, instanceId) { return path.join(bindingsPath(dataDir), instanceId); }
function finalPath(dataDir, instanceId, nonce) { return path.join(instancePath(dataDir, instanceId), `${nonce}.rollback.json`); }
function relativePath(instanceId, nonce) { return `generation-bindings/${instanceId}/${nonce}.rollback.json`; }
function normalizeCompletion(completion) {
  if (!completion || typeof completion !== 'object') fail('ROLLBACK_MARKER_COMPLETION_REQUIRED', '需要 completion');
  if (completion.bytes !== undefined) {
    const bytes = Buffer.from(completion.bytes);
    if (bytes.length <= 0 || bytes.length > MAX_BYTES) fail('ROLLBACK_MARKER_LIMIT', 'completion bytes 越界');
    const decoded = decodeManagedRollbackCompletion(bytes);
    if (completion.digest !== undefined && completion.digest !== decoded.digest) fail('ROLLBACK_MARKER_COMPLETION_DIGEST_MISMATCH', 'completion digest 不匹配');
    return { record: decoded.record, digest: decoded.digest, bytes };
  }
  if (completion.record !== undefined) {
    const encoded = encodeManagedRollbackCompletion(completion.record);
    if (completion.digest !== undefined && completion.digest !== encoded.digest) fail('ROLLBACK_MARKER_COMPLETION_DIGEST_MISMATCH', 'completion digest 不匹配');
    return { record: encoded.record ?? completion.record, digest: encoded.digest, bytes: encoded.bytes };
  }
  fail('ROLLBACK_MARKER_COMPLETION_REQUIRED', '需要 completion.bytes 或 completion.record');
}
function ensureParent(parent, label, { create, fsyncParent }) {
  let st;
  try { st = fs.lstatSync(parent); } catch (e) {
    if (e.code !== 'ENOENT') fail('ROLLBACK_MARKER_PARENT_UNSAFE', `${label} 不可读`);
    if (!create) fail('ROLLBACK_MARKER_PARENT_ABSENT', `${label} 缺失；需显式 createParents:true`);
    try { fs.mkdirSync(parent, { mode: 0o700 }); } catch (err) { if (err.code === 'EEXIST') fail('ROLLBACK_MARKER_PARENT_UNSAFE', `${label} 竞态出现`); throw err; }
    fsyncParent(); st = fs.lstatSync(parent);
  }
  if (!st.isDirectory() || st.isSymbolicLink() || fs.realpathSync(parent) !== parent) fail('ROLLBACK_MARKER_PARENT_UNSAFE', `${label} 必须是 canonical 真实目录`);
  return dirIdentity(st);
}
function readExisting(file, { allowLinked = false } = {}) {
  let st;
  try { st = fs.lstatSync(file); } catch (e) { if (e.code === 'ENOENT') return null; fail('ROLLBACK_MARKER_UNAVAILABLE', 'final lstat 不可读（仅 ENOENT absent）'); }
  if (!st.isFile() || st.isSymbolicLink() || (st.nlink !== 1 && !(allowLinked && st.nlink === 2))) fail('ROLLBACK_MARKER_CORRUPT', 'final 不是 regular single-link');
  if ((st.mode & 0o777) !== 0o444 || st.size <= 0 || st.size > MAX_BYTES) fail('ROLLBACK_MARKER_CORRUPT', 'final metadata 非法');
  let fd = null;
  try {
    fd = fs.openSync(file, fs.constants.O_RDONLY | O_NOFOLLOW | O_NONBLOCK);
    const pre = fs.fstatSync(fd);
    if (!pre.isFile() || pre.dev !== st.dev || pre.ino !== st.ino || pre.size !== st.size) fail('ROLLBACK_MARKER_CORRUPT', 'final 身份不一致');
    const buf = Buffer.allocUnsafe(pre.size); let pos = 0;
    while (pos < pre.size) { const n = fs.readSync(fd, buf, pos, pre.size - pos, pos); if (n <= 0) fail('ROLLBACK_MARKER_CORRUPT', 'final EOF'); pos += n; }
    const post = fs.fstatSync(fd); if (!same(post, pre)) fail('ROLLBACK_MARKER_CORRUPT', 'final 读取期间变化');
    return buf;
  } finally { if (fd !== null) { try { fs.closeSync(fd); } catch { /* ignore */ } } }
}

export function persistManagedRollbackMarker({ dataDir, completion, locks, lockToken, lock, createParents = false } = {}) {
  if (typeof createParents !== 'boolean') fail('ROLLBACK_MARKER_SCHEMA_INVALID', 'createParents 必须 boolean');
  const normalized = normalizeCompletion(completion);
  const record = normalized.record;
  const instanceId = record.instanceId; const nonce = record.nonce;
  uuid(instanceId, 'record.instanceId'); uuid(nonce, 'record.nonce');
  const lockFacts = validateLock(lock, record);
  const data = canonicalAbs(dataDir, 'dataDir'); const dataBefore = rootDirIdentity(data, 'dataDir');
  assertLease(locks, instanceId, lockToken, lockFacts, 'before');
  let previousBinding;
  try { previousBinding = readGenerationBindingRecord({ dataDir: data, instanceId, nonce }); }
  catch (e) {
    if (e.code === 'BINDING_STORE_PARENT_UNSAFE' || e.code === 'BINDING_STORE_ROOT_UNSAFE' || e.code === 'BINDING_STORE_ROOT_ABSENT') fail('ROLLBACK_MARKER_PARENT_UNSAFE', 'previous binding parent 不安全/不可用');
    fail('ROLLBACK_MARKER_PREVIOUS_BINDING_UNREADABLE', 'previous binding record 不可读');
  }
  if (previousBinding.status === 'not_found') fail('ROLLBACK_MARKER_PREVIOUS_BINDING_MISSING', '同目录 previous binding record 缺失');
  if (previousBinding.status !== 'binding_record_read') fail('ROLLBACK_MARKER_PREVIOUS_BINDING_UNREADABLE', 'previous binding record 不可读');
  if (previousBinding.recordSha256 !== record.recordSha256) fail('ROLLBACK_MARKER_PREVIOUS_BINDING_SHA_MISMATCH', 'previous binding record 实际 sha 与 marker 不一致');
  if (previousBinding.record.intentSha256 !== record.intentSha256 || previousBinding.record.migrationId !== record.migrationId) {
    fail('ROLLBACK_MARKER_PREVIOUS_BINDING_BINDING_MISMATCH', 'previous binding 的 intent/migration 与 marker 不一致');
  }
  const previousPlan = previousBinding.record.envelope.plan;
  if (previousPlan.lock.operationId !== record.terminalRollbackOperationId) {
    fail('ROLLBACK_MARKER_TERMINAL_PLAN_LOCK_MISMATCH', 'terminalRollbackOperationId 与 previous binding plan.lock.operationId 不一致');
  }
  if (previousPlan.lock.purpose !== lockFacts.purpose) {
    fail('ROLLBACK_MARKER_PURPOSE_MISMATCH', 'lock.purpose 与 previous binding plan.lock.purpose 不一致');
  }
  const bindings = bindingsPath(data); const instanceDir = instancePath(data, instanceId);
  const bindingsBefore = ensureParent(bindings, 'generation-bindings', { create: createParents, fsyncParent: () => fsyncDir(data, 'dataDir') });
  ensureParent(instanceDir, 'generation-bindings instance', { create: createParents, fsyncParent: () => fsyncDir(bindings, 'generation-bindings') });
  const final = finalPath(data, instanceId, nonce);
  const dir = fs.opendirSync(instanceDir);
  let count = 0; let leftover = false;
  try { for (let ent = dir.readSync(); ent; ent = dir.readSync()) { if (++count > 4096) fail('ROLLBACK_MARKER_LIMIT', 'directory entries overflow'); if (ent.name.startsWith(TMP_PREFIX)) leftover = true; } }
  finally { dir.closeSync(); }
  if (leftover) fail('ROLLBACK_MARKER_CRASH_LEFTOVER', '存在 crash leftover temp；不替换/不清理');
  const existing = readExisting(final);
  if (existing) {
    if (!existing.equals(normalized.bytes)) fail('ROLLBACK_MARKER_NO_CLOBBER', '已存在不同 marker；绝不替换', { relativePath: relativePath(instanceId, nonce) });
    assertLease(locks, instanceId, lockToken, lockFacts, 'after-existing');
    const dataAfter = rootDirIdentity(data, 'dataDir');
    if (!sameDir(dataBefore, dataAfter) || !sameDir(bindingsBefore, dirIdentity(fs.lstatSync(bindings)))) fail('ROLLBACK_MARKER_PARENT_CHANGED', 'parent 变化');
    return Object.freeze({ status: 'already_persisted', relativePath: relativePath(instanceId, nonce), markerSha256: sha(existing), digest: normalized.digest, replaced: false, authorization: false, publicationAuthorized: false, startAuthorized: false, noWrites: true });
  }
  const tmp = path.join(instanceDir, `${TMP_PREFIX}${randomUUID()}.tmp`);
  let fd = null;
  try {
    fd = fs.openSync(tmp, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | O_NOFOLLOW, 0o600);
    let pos = 0;
    while (pos < normalized.bytes.length) { const n = fs.writeSync(fd, normalized.bytes, pos, normalized.bytes.length - pos, pos); if (n <= 0) fail('ROLLBACK_MARKER_WRITE_FAILED', '写入无进展'); pos += n; }
    fs.fchmodSync(fd, 0o444); fs.fsyncSync(fd); fs.closeSync(fd); fd = null;
    const tmpSt = fs.lstatSync(tmp);
    if (!tmpSt.isFile() || tmpSt.isSymbolicLink() || tmpSt.nlink !== 1 || tmpSt.size !== normalized.bytes.length || (tmpSt.mode & 0o777) !== 0o444) fail('ROLLBACK_MARKER_METADATA_FAILED', 'temp metadata 不安全');
    try { fs.linkSync(tmp, final); } catch (e) { if (e.code === 'EEXIST') fail('ROLLBACK_MARKER_FINAL_EXISTS', 'final 已存在；绝不替换'); throw e; }
    fsyncDir(instanceDir, 'generation-bindings instance'); fsyncDir(bindings, 'generation-bindings'); fsyncDir(data, 'dataDir');
    const finalSt = fs.lstatSync(final);
    if (!finalSt.isFile() || finalSt.isSymbolicLink() || finalSt.size !== normalized.bytes.length || (finalSt.mode & 0o777) !== 0o444) fail('ROLLBACK_MARKER_METADATA_FAILED', 'final metadata 不安全');
    const after = readExisting(final, { allowLinked: true });
    if (!after || !after.equals(normalized.bytes)) fail('ROLLBACK_MARKER_READBACK_FAILED', 'final readback 不一致');
    try { assertLease(locks, instanceId, lockToken, lockFacts, 'after'); }
    catch (leaseError) {
      if (leaseError.code === 'ROLLBACK_MARKER_LOCK_LOST' || leaseError.code === 'ROLLBACK_MARKER_LOCK_BINDING_MISMATCH') {
        const residual = new Error('final 已 durable link；lease 在 after 检查丢失，final retained');
        residual.code = 'ROLLBACK_MARKER_LEASE_LOST_FINAL_RETAINED'; residual.finalRetained = true;
        residual.relativePath = relativePath(instanceId, nonce); residual.cause = leaseError;
        try { fs.unlinkSync(tmp); fsyncDir(instanceDir, 'generation-bindings instance'); residual.tempCleaned = true; } catch { residual.tempCleaned = false; }
        throw residual;
      }
      throw leaseError;
    }
    try { fs.unlinkSync(tmp); } catch { /* own temp only */ }
    fsyncDir(instanceDir, 'generation-bindings instance');
    const finalAfter = fs.lstatSync(final);
    if (!finalAfter.isFile() || finalAfter.isSymbolicLink() || finalAfter.nlink !== 1) fail('ROLLBACK_MARKER_METADATA_FAILED', 'final 不是 single-link');
    const dataAfter = rootDirIdentity(data, 'dataDir');
    if (!sameDir(dataBefore, dataAfter) || !sameDir(bindingsBefore, dirIdentity(fs.lstatSync(bindings)))) fail('ROLLBACK_MARKER_PARENT_CHANGED', 'parent 变化');
    return Object.freeze({ status: 'persisted', relativePath: relativePath(instanceId, nonce), markerSha256: sha(normalized.bytes), digest: normalized.digest, replaced: false, fsyncFile: true, fsyncDir: true, authorization: false, publicationAuthorized: false, startAuthorized: false, noWrites: false });
  } catch (error) {
    if (fd !== null) { try { fs.closeSync(fd); } catch { /* ignore */ } }
    throw error;
  }
}

export function readManagedRollbackMarker({ dataDir, instanceId, nonce, locks = null, lockToken = null, lock = null } = {}) {
  uuid(instanceId, 'instanceId'); uuid(nonce, 'nonce');
  const data = canonicalAbs(dataDir, 'dataDir'); const dataBefore = rootDirIdentity(data, 'dataDir');
  const cold = locks === null && lockToken === null && lock === null;
  if (!cold) {
    const lockFacts = validateLock(lock);
    assertLease(locks, instanceId, lockToken, lockFacts, 'before');
  }
  const result = (extra) => Object.freeze({ schemaVersion: 1, ...extra, bindingVerified: false, authority: false, authorization: false, publicationAuthorized: false, startAuthorized: false, noWrites: true });
  const bindings = bindingsPath(data); const instanceDir = instancePath(data, instanceId);
  for (const [p, label] of [[bindings, 'generation-bindings'], [instanceDir, 'instance binding dir']]) {
    let st;
    try { st = fs.lstatSync(p); } catch (e) { if (e.code === 'ENOENT') return result({ status: 'not_found', relativePath: relativePath(instanceId, nonce), leaseHeld: !cold }); fail('ROLLBACK_MARKER_PARENT_UNSAFE', `${label} 不可读`); }
    if (!st.isDirectory() || st.isSymbolicLink() || fs.realpathSync(p) !== p) fail('ROLLBACK_MARKER_PARENT_UNSAFE', `${label} 不安全`);
  }
  const final = finalPath(data, instanceId, nonce);
  let st;
  try { st = fs.lstatSync(final); } catch (e) { if (e.code === 'ENOENT') return result({ status: 'not_found', relativePath: relativePath(instanceId, nonce), leaseHeld: !cold }); fail('ROLLBACK_MARKER_UNAVAILABLE', 'final lstat 不可读（仅 ENOENT absent）'); }
  if (!st.isFile() || st.isSymbolicLink() || st.nlink !== 1) fail('ROLLBACK_MARKER_CORRUPT', 'final 不是 regular single-link');
  if ((st.mode & 0o777) !== 0o444 || st.size <= 0 || st.size > MAX_BYTES) fail('ROLLBACK_MARKER_CORRUPT', 'final metadata 非法');
  const bytes = readExisting(final);
  const decoded = decodeManagedRollbackCompletion(bytes);
  if (decoded.record.instanceId !== instanceId || decoded.record.nonce !== nonce) fail('ROLLBACK_MARKER_PAIR_MISMATCH', 'marker 与路径 instance/nonce 不一致');
  if (!cold) { const lockFacts = validateLock(lock, decoded.record); assertLease(locks, instanceId, lockToken, lockFacts, 'after'); }
  const dataAfter = rootDirIdentity(data, 'dataDir'); if (!sameDir(dataBefore, dataAfter)) fail('ROLLBACK_MARKER_PARENT_CHANGED', 'dataDir 变化');
  return result({ status: 'rollback_marker_read', relativePath: relativePath(instanceId, nonce), markerSha256: sha(bytes), digest: decoded.digest, record: decoded.record, leaseHeld: !cold, previousBinding: { expectedRecordSha256: decoded.record.recordSha256, verified: false }, diagnostics: { coldRead: cold, canonical: true } });
}

export const GENERATION_ROLLBACK_MARKER_SCHEMA = Object.freeze({
  schemaVersion: 1,
  relativeTemplate: 'generation-bindings/<instanceId>/<nonce>.rollback.json',
  maxBytes: MAX_BYTES,
  tmpPrefix: TMP_PREFIX,
});
