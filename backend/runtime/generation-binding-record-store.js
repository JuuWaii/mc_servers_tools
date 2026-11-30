// R93 private durable no-clobber precommit record store. It persists exactly one
// R92 managed-baseline envelope at:
//   <dataDir>/generation-bindings/<instanceId>/<nonce>.json
// No production callers, no lifecycle/startup wiring, no authorization.
// The write path mirrors generation-pre-first-write-journal-writer: bounded
// canonical bytes, lease before/after, O_EXCL temp + hard-link no-clobber final,
// fsync file/parent, and never replaces existing data.
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID, createHash } from 'node:crypto';
import {
  decodeGenerationBindingRecord,
  encodeGenerationBindingRecord,
  validateGenerationBindingRecord,
} from './generation-binding-record-codec.js';

const O_NOFOLLOW = fs.constants.O_NOFOLLOW ?? 0;
const O_DIRECTORY = fs.constants.O_DIRECTORY ?? 0;
const O_NONBLOCK = fs.constants.O_NONBLOCK ?? 0;
const MAX_RECORD_BYTES = 64 * 1024;
const TMP_PREFIX = '.binding-tmp-';
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

function fail(code, message, details = {}) { const e = new Error(message); e.code = code; Object.assign(e, details); throw e; }
function sha(buf) { return createHash('sha256').update(buf).digest('hex'); }
function same(a, b) { return a.dev === b.dev && a.ino === b.ino && a.mode === b.mode && a.nlink === b.nlink && a.size === b.size && a.mtimeMs === b.mtimeMs && a.ctimeMs === b.ctimeMs; }
function assertUuid(v, label) { if (typeof v !== 'string' || !UUID_RE.test(v)) fail('BINDING_STORE_ID_INVALID', `${label} 必须 UUID`); }
function canonicalAbsolute(value, label) {
  if (typeof value !== 'string' || !path.isAbsolute(value) || path.normalize(value) !== value || value.includes('\0')) fail('BINDING_STORE_ROOT_INVALID', `${label} 必须是 canonical 绝对路径`);
  return value;
}
function rootDirIdentity(dir, label) {
  canonicalAbsolute(dir, label);
  let lst;
  try { lst = fs.lstatSync(dir); } catch (e) { if (e.code === 'ENOENT') fail('BINDING_STORE_ROOT_ABSENT', `${label} 不存在`); fail('BINDING_STORE_ROOT_UNSAFE', `${label} 不可读`); }
  if (!lst.isDirectory() || lst.isSymbolicLink() || fs.realpathSync(dir) !== dir) fail('BINDING_STORE_ROOT_UNSAFE', `${label} 必须是 canonical 真实目录`);
  return dirIdentity(lst);
}
function dirIdentity(st) { return { dev: st.dev, ino: st.ino, mode: st.mode, nlink: st.nlink }; }
function sameDir(a, b) { return Boolean(a && b && a.dev === b.dev && a.ino === b.ino && a.mode === b.mode); }
function fsyncDirIdentity(dir, label) {
  const lst = fs.lstatSync(dir);
  if (!lst.isDirectory() || lst.isSymbolicLink() || fs.realpathSync(dir) !== dir) fail('BINDING_STORE_PARENT_UNSAFE', `${label} 目录不安全`);
  let fd = null;
  try {
    fd = fs.openSync(dir, fs.constants.O_RDONLY | O_DIRECTORY | O_NOFOLLOW);
    const st = fs.fstatSync(fd);
    if (!st.isDirectory() || st.dev !== lst.dev || st.ino !== lst.ino || st.mode !== lst.mode) fail('BINDING_STORE_PARENT_UNSAFE', `${label} fd 身份不一致`);
    fs.fsyncSync(fd);
  } catch (e) {
    if (e?.code?.startsWith('BINDING_STORE_')) throw e;
    fail('BINDING_STORE_FSYNC_FAILED', `${label} fsync 失败`);
  } finally { if (fd !== null) { try { fs.closeSync(fd); } catch { /* ignore */ } } }
}
function assertLease(locks, plan, token, phase) {
  if (!locks || typeof locks.assertOwned !== 'function') fail('BINDING_STORE_LOCK_REQUIRED', '需要 lease/assertOwned');
  if (typeof token !== 'string' || !token) fail('BINDING_STORE_LOCK_REQUIRED', '需要 lockToken');
  let details;
  try { details = locks.assertOwned(plan.instanceId, token, { purpose: plan.lock.purpose }); }
  catch { fail('BINDING_STORE_LOCK_LOST', `${phase} lease 不可用`); }
  if (!details || details.holderPurpose !== plan.lock.purpose || details.holderOperationId !== plan.lock.operationId) {
    fail('BINDING_STORE_LOCK_BINDING_MISMATCH', `${phase} lease operation/purpose 与 envelope.plan.lock 不一致`);
  }
}
function bindingsPath(dataDir) { return path.join(dataDir, 'generation-bindings'); }
function instancePath(dataDir, instanceId) { return path.join(bindingsPath(dataDir), instanceId); }
function finalPath(dataDir, instanceId, nonce) { return path.join(instancePath(dataDir, instanceId), `${nonce}.json`); }
function relativePath(instanceId, nonce) { return `generation-bindings/${instanceId}/${nonce}.json`; }
function ensureParentDirectory(parent, label, { create, fsyncParent }) {
  let lst;
  try { lst = fs.lstatSync(parent); } catch (e) {
    if (e.code !== 'ENOENT') fail('BINDING_STORE_PARENT_UNSAFE', `${label} 不可读`);
    if (!create) fail('BINDING_STORE_PARENT_ABSENT', `${label} 缺失；需显式 createParents:true 安全创建`);
    try { fs.mkdirSync(parent, { mode: 0o700 }); } catch (err) { if (err.code === 'EEXIST') fail('BINDING_STORE_PARENT_UNSAFE', `${label} 竞态出现`); throw err; }
    fsyncParent();
    lst = fs.lstatSync(parent);
  }
  if (!lst.isDirectory() || lst.isSymbolicLink() || fs.realpathSync(parent) !== parent) fail('BINDING_STORE_PARENT_UNSAFE', `${label} 必须是 canonical 真实目录`);
  return dirIdentity(lst);
}
function readExisting(final, { allowLinked = false } = {}) {
  let lst;
  try { lst = fs.lstatSync(final); } catch (e) {
    if (e.code === 'ENOENT') return null;
    fail('BINDING_STORE_UNAVAILABLE', 'final lstat 不可读（仅 ENOENT 视为 absent）');
  }
  if (!lst.isFile() || lst.isSymbolicLink() || (lst.nlink !== 1 && !(allowLinked && lst.nlink === 2))) fail('BINDING_STORE_CORRUPT', 'final 不是 regular single-link');
  if ((lst.mode & 0o777) !== 0o444 || lst.size <= 0 || lst.size > MAX_RECORD_BYTES) fail('BINDING_STORE_CORRUPT', 'final metadata 非法');
  let fd = null;
  try {
    fd = fs.openSync(final, fs.constants.O_RDONLY | O_NOFOLLOW | O_NONBLOCK);
    const pre = fs.fstatSync(fd);
    if (!pre.isFile() || pre.dev !== lst.dev || pre.ino !== lst.ino || pre.size !== lst.size) fail('BINDING_STORE_CORRUPT', 'final 身份不一致');
    const buf = Buffer.allocUnsafe(pre.size); let pos = 0;
    while (pos < pre.size) { const n = fs.readSync(fd, buf, pos, pre.size - pos, pos); if (n <= 0) fail('BINDING_STORE_CORRUPT', 'final EOF'); pos += n; }
    const post = fs.fstatSync(fd); if (!same(post, pre)) fail('BINDING_STORE_CORRUPT', 'final 读取期间变化');
    return buf;
  } finally { if (fd !== null) { try { fs.closeSync(fd); } catch { /* ignore */ } } }
}

export function persistGenerationBindingRecord({ dataDir, record, locks, lockToken, createParents = false } = {}) {
  if (typeof createParents !== 'boolean') fail('BINDING_STORE_SCHEMA_INVALID', 'createParents 必须 boolean');
  const validation = validateGenerationBindingRecord({ record });
  if (validation.authorization || validation.publicationAuthorized || validation.startAuthorized) fail('BINDING_STORE_AUTH_FORBIDDEN', 'codec 不得授权');
  const bytes = encodeGenerationBindingRecord(record);
  if (bytes.length <= 0 || bytes.length > MAX_RECORD_BYTES) fail('BINDING_STORE_LIMIT', 'record 超限');
  const plan = record.envelope.plan;
  const data = canonicalAbsolute(dataDir, 'dataDir');
  const dataBefore = rootDirIdentity(data, 'dataDir');
  assertLease(locks, plan, lockToken, 'before');
  const bindings = bindingsPath(data);
  const instanceDir = instancePath(data, plan.instanceId);
  const bindingsBefore = ensureParentDirectory(bindings, 'generation-bindings', {
    create: createParents, fsyncParent: () => fsyncDirIdentity(data, 'dataDir'),
  });
  const instanceBefore = ensureParentDirectory(instanceDir, 'generation-bindings instance', {
    create: createParents, fsyncParent: () => fsyncDirIdentity(bindings, 'generation-bindings'),
  });
  const final = finalPath(data, plan.instanceId, plan.nonce);
  const verifyParents = () => {
    if (!sameDir(dataBefore,rootDirIdentity(data,'dataDir')) || !sameDir(bindingsBefore,rootDirIdentity(bindings,'bindings')) || !sameDir(instanceBefore,rootDirIdentity(instanceDir,'instance bindings'))) {
      fail('BINDING_STORE_PARENT_CHANGED','parent changed');
    }
  };
  const dir = fs.opendirSync(instanceDir);
  let count=0; let leftover=false;
  try {
    for(let ent=dir.readSync();ent;ent=dir.readSync()) {
      if(++count>4096)fail('BINDING_STORE_LIMIT','binding directory entries overflow');
      if(ent.name.startsWith(TMP_PREFIX))leftover=true;
    }
  } finally { dir.closeSync(); }
  if(leftover)fail('BINDING_STORE_CRASH_LEFTOVER','存在 crash leftover temp；不替换/不清理');
  const existing = readExisting(final);
  if (existing) {
    const expected = bytes.toString('utf8');
    if (existing.toString('utf8') !== expected || sha(existing) !== sha(bytes)) {
      fail('BINDING_STORE_NO_CLOBBER', '已存在不同 record；绝不替换', { relativePath: relativePath(plan.instanceId, plan.nonce) });
    }
    assertLease(locks, plan, lockToken, 'after-existing');
    verifyParents();
    if(!readExisting(final)?.equals(bytes))fail('BINDING_STORE_READBACK_FAILED','existing final changed');
    return Object.freeze({
      status: 'already_persisted',
      relativePath: relativePath(plan.instanceId, plan.nonce), recordSha256: sha(existing),
      migrationId: record.migrationId, intentSha256: record.intentSha256, replaced: false,
      crashLeftover: false, fsyncFile: false, fsyncDir: false,
      authorization: false, publicationAuthorized: false, startAuthorized: false, noWrites: true,
    });
  }
  // leftover temp was rejected above before any final read/link; never replace.
  const tmp = path.join(instanceDir, `${TMP_PREFIX}${randomUUID()}.tmp`);
  let fd = null;
  try {
    fd = fs.openSync(tmp, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | O_NOFOLLOW, 0o600);
    let pos = 0;
    while (pos < bytes.length) { const n = fs.writeSync(fd, bytes, pos, bytes.length - pos, pos); if (n <= 0) fail('BINDING_STORE_WRITE_FAILED', '写入无进展'); pos += n; }
    fs.fchmodSync(fd, 0o444);
    fs.fsyncSync(fd);
    fs.closeSync(fd); fd = null;
    const tmpSt = fs.lstatSync(tmp);
    if (!tmpSt.isFile() || tmpSt.isSymbolicLink() || tmpSt.nlink !== 1 || tmpSt.size !== bytes.length || (tmpSt.mode & 0o777) !== 0o444) fail('BINDING_STORE_METADATA_FAILED', 'temp metadata 不安全');
    try { fs.linkSync(tmp, final); } catch (e) { if (e.code === 'EEXIST') fail('BINDING_STORE_FINAL_EXISTS', 'final 已存在；绝不替换'); throw e; }
    fsyncDirIdentity(instanceDir, 'generation-bindings instance');
    fsyncDirIdentity(bindings, 'generation-bindings');
    fsyncDirIdentity(data, 'dataDir');
    const finalLstat = fs.lstatSync(final);
    if (!finalLstat.isFile() || finalLstat.isSymbolicLink() || finalLstat.size !== bytes.length || (finalLstat.mode & 0o777) !== 0o444) fail('BINDING_STORE_METADATA_FAILED', 'final metadata 不安全');
    const afterBytes = readExisting(final, { allowLinked: true });
    if (!afterBytes || !afterBytes.equals(bytes)) fail('BINDING_STORE_READBACK_FAILED', 'final readback 不一致');
    try { assertLease(locks, plan, lockToken, 'after'); }
    catch (leaseError) {
      if (leaseError.code === 'BINDING_STORE_LOCK_LOST' || leaseError.code === 'BINDING_STORE_LOCK_BINDING_MISMATCH') {
        const residual = new Error('final 已 durable link；lease 在 after 检查丢失，final retained');
        residual.code = 'BINDING_STORE_LEASE_LOST_FINAL_RETAINED';
        residual.finalRetained = true;
        residual.relativePath = relativePath(plan.instanceId, plan.nonce);
        // Only our own temp hardlink is removed; the durably linked final is
        // never removed. This leaves the retained final as a single-link file.
        try { fs.unlinkSync(tmp); fsyncDirIdentity(instanceDir, 'generation-bindings instance'); residual.tempCleaned = true; }
        catch { residual.tempCleaned = false; }
        residual.cause = leaseError;
        throw residual;
      }
      throw leaseError;
    }
    try { fs.unlinkSync(tmp); } catch { /* leftover is evidence; never delete other paths */ }
    fsyncDirIdentity(instanceDir, 'generation-bindings instance');
    const finalAfterUnlink = fs.lstatSync(final);
    if (!finalAfterUnlink.isFile() || finalAfterUnlink.isSymbolicLink() || finalAfterUnlink.nlink !== 1) fail('BINDING_STORE_METADATA_FAILED', 'final 不是 single-link');
    verifyParents();
    if(!readExisting(final)?.equals(bytes))fail('BINDING_STORE_READBACK_FAILED','final changed after temporary link removal');
    return Object.freeze({
      status: 'persisted', relativePath: relativePath(plan.instanceId, plan.nonce), recordSha256: sha(bytes),
      migrationId: record.migrationId, intentSha256: record.intentSha256, replaced: false,
      crashLeftover: false, fsyncFile: true, fsyncDir: true,
      authorization: false, publicationAuthorized: false, startAuthorized: false, noWrites: false,
    });
  } catch (error) {
    if (fd !== null) { try { fs.closeSync(fd); } catch { /* ignore */ } }
    throw error;
  }
}

export function readGenerationBindingRecord({ dataDir, instanceId, nonce, expectedMigrationId = null, expectedIntentSha256 = null, expectedPlan = null, locks = null, lockToken = null } = {}) {
  assertUuid(instanceId, 'instanceId');
  assertUuid(nonce, 'nonce');
  const data = canonicalAbsolute(dataDir, 'dataDir');
  const dataBefore = rootDirIdentity(data, 'dataDir');
  const cold = locks === null && lockToken === null;
  if (!cold) {
    if (!locks || typeof locks.assertOwned !== 'function' || typeof lockToken !== 'string' || !lockToken) fail('BINDING_STORE_LOCK_REQUIRED', '需要完整 lease/lockToken 或省略二者进行 cold read');
    const planForLease = expectedPlan;
    if (!planForLease) fail('BINDING_STORE_PLAN_REQUIRED', 'lease read 需要 expectedPlan 绑定 lease');
    assertLease(locks, planForLease, lockToken, 'before');
  }
  const result = (extra) => Object.freeze({
    schemaVersion: 1, ...extra, authorization: false, publicationAuthorized: false, startAuthorized: false, noWrites: true,
  });
  const bindings = bindingsPath(data);
  let bindingsLst;
  try { bindingsLst = fs.lstatSync(bindings); } catch (e) {
    if (e.code === 'ENOENT') return result({ status: 'not_found', relativePath: relativePath(instanceId, nonce), leaseHeld: !cold });
    fail('BINDING_STORE_PARENT_UNSAFE', 'generation-bindings 不可读');
  }
  if (!bindingsLst.isDirectory() || bindingsLst.isSymbolicLink() || fs.realpathSync(bindings) !== bindings) fail('BINDING_STORE_PARENT_UNSAFE', 'generation-bindings 不安全');
  const instanceDir = instancePath(data, instanceId);
  let instanceLst;
  try { instanceLst = fs.lstatSync(instanceDir); } catch (e) {
    if (e.code === 'ENOENT') return result({ status: 'not_found', relativePath: relativePath(instanceId, nonce), leaseHeld: !cold });
    fail('BINDING_STORE_PARENT_UNSAFE', 'instance binding dir 不可读');
  }
  if (!instanceLst.isDirectory() || instanceLst.isSymbolicLink() || fs.realpathSync(instanceDir) !== instanceDir) fail('BINDING_STORE_PARENT_UNSAFE', 'instance binding dir 不安全');
  const final = finalPath(data, instanceId, nonce);
  let lst;
  try { lst = fs.lstatSync(final); } catch (e) {
    if (e.code === 'ENOENT') return result({ status: 'not_found', relativePath: relativePath(instanceId, nonce), leaseHeld: !cold });
    fail('BINDING_STORE_UNAVAILABLE', 'final lstat 不可读（仅 ENOENT 视为 absent）');
  }
  if (!lst.isFile() || lst.isSymbolicLink() || lst.nlink !== 1) fail('BINDING_STORE_CORRUPT', 'final 不是 regular single-link');
  if ((lst.mode & 0o777) !== 0o444 || lst.size <= 0 || lst.size > MAX_RECORD_BYTES) fail('BINDING_STORE_CORRUPT', 'final metadata 非法');
  let fd = null; let buf;
  try {
    fd = fs.openSync(final, fs.constants.O_RDONLY | O_NOFOLLOW | O_NONBLOCK);
    const pre = fs.fstatSync(fd);
    if (!pre.isFile() || pre.dev !== lst.dev || pre.ino !== lst.ino || pre.size !== lst.size) fail('BINDING_STORE_CORRUPT', 'final 身份不一致');
    buf = Buffer.allocUnsafe(pre.size); let pos = 0;
    while (pos < pre.size) { const n = fs.readSync(fd, buf, pos, pre.size - pos, pos); if (n <= 0) fail('BINDING_STORE_CORRUPT', 'final EOF'); pos += n; }
    const post = fs.fstatSync(fd); if (!same(post, pre)) fail('BINDING_STORE_CORRUPT', 'final 读取期间变化');
    fs.closeSync(fd); fd = null;
    const after = fs.lstatSync(final);
    if (!after.isFile() || after.isSymbolicLink() || !same(after, post)) fail('BINDING_STORE_CORRUPT', 'final 读取后变化');
  } finally { if (fd !== null) { try { fs.closeSync(fd); } catch { /* ignore */ } } }
  const record = decodeGenerationBindingRecord(buf, { expectedMigrationId, expectedIntentSha256, expectedPlan });
  const envelope = record.envelope;
  if (envelope.plan.instanceId !== instanceId || envelope.plan.nonce !== nonce) fail('BINDING_STORE_PAIR_MISMATCH', 'record plan 与路径 instance/nonce 不一致');
  if (!cold) assertLease(locks, envelope.plan, lockToken, 'after');
  const dataAfter = rootDirIdentity(data, 'dataDir');
  if (!sameDir(dataBefore,dataAfter)||!sameDir(bindingsLst,rootDirIdentity(bindings,'bindings'))||!sameDir(instanceLst,rootDirIdentity(instanceDir,'instance bindings'))) fail('BINDING_STORE_PARENT_CHANGED','parent changed');
  if(!readExisting(final)?.equals(buf))fail('BINDING_STORE_READBACK_FAILED','final changed after decode');
  return result({
    status: 'binding_record_read', relativePath: relativePath(instanceId, nonce), recordSha256: sha(buf),
    record, migrationId: record.migrationId, intentSha256: record.intentSha256, leaseHeld: !cold,
    diagnostics: { coldRead: cold, canonical: true, nlink: lst.nlink, mode0444: true },
  });
}

export const GENERATION_BINDING_STORE_SCHEMA = Object.freeze({
  schemaVersion: 1,
  relativeTemplate: 'generation-bindings/<instanceId>/<nonce>.json',
  recordSchema: 'mc001.generation-binding-precommit-record.v1',
  maxRecordBytes: MAX_RECORD_BYTES,
  tmpPrefix: TMP_PREFIX,
});
