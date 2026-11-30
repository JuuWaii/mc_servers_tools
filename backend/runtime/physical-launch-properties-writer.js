// R111 private physical launch-properties writer. It performs one in-place,
// no-gap atomic rename of server.properties under an inode-pinned instance root.
// It does not read/write the migration journal or DB and never launches a game.
// Test-only failure injections model uncertainty; after a rename it never rolls
// back or falls back automatically.
import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';

const O_NOFOLLOW = fs.constants.O_NOFOLLOW ?? 0;
const O_DIRECTORY = fs.constants.O_DIRECTORY ?? 0;
const O_NONBLOCK = fs.constants.O_NONBLOCK ?? 0;
const MAX_BYTES = 64 * 1024;
const SHA_RE = /^[0-9a-f]{64}$/;
const LOCK_PURPOSES = new Set(['core-write', 'migration']);
const FILE_NAME = 'server.properties';
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
export const LAUNCH_PROPERTIES_WRITER_FAILURES = Object.freeze({
  beforeRename: 'LAUNCH_CONFIG_TEST_FAIL_BEFORE_RENAME',
  afterRenameUncertain: 'LAUNCH_CONFIG_TEST_FAIL_AFTER_RENAME_UNCERTAIN',
});
function fail(code, message, details = {}) { const e = new Error(message); e.code = code; Object.assign(e, details); throw e; }
function sha(buf) { return createHash('sha256').update(buf).digest('hex'); }
function same(a, b) { return Boolean(a && b && a.dev === b.dev && a.ino === b.ino && a.mode === b.mode && a.nlink === b.nlink); }
function identity(st) { return { dev: st.dev, ino: st.ino, mode: st.mode, nlink: st.nlink }; }
function assertLease(locks, instanceId, lockToken, lock, phase) {
  if (!locks || typeof locks.assertOwned !== 'function') fail('LAUNCH_CONFIG_LOCK_REQUIRED', '需要 live locks');
  if (typeof lockToken !== 'string' || !lockToken) fail('LAUNCH_CONFIG_LOCK_REQUIRED', '需要 lockToken');
  let details;
  try { details = locks.assertOwned(instanceId, lockToken, { purpose: lock.purpose }); }
  catch { fail('LAUNCH_CONFIG_LOCK_LOST', `${phase} lease 不可用`); }
  if (!details || details.holderPurpose !== lock.purpose || details.holderOperationId !== lock.operationId) fail('LAUNCH_CONFIG_LOCK_MISMATCH', `${phase} lease operation/purpose 不一致`);
}
function readFinal(file, expectedSha) {
  let st;
  try { st = fs.lstatSync(file); } catch (e) { if (e.code === 'ENOENT') fail('LAUNCH_CONFIG_CURRENT_MISSING', 'current server.properties 缺失'); fail('LAUNCH_CONFIG_CURRENT_UNSAFE', 'current 不可读'); }
  if (!st.isFile() || st.isSymbolicLink() || st.nlink !== 1 || st.size <= 0 || st.size > MAX_BYTES) fail('LAUNCH_CONFIG_CURRENT_UNSAFE', 'current 必须 regular single-link bounded');
  let fd = null;
  try {
    fd = fs.openSync(file, fs.constants.O_RDONLY | O_NOFOLLOW | O_NONBLOCK);
    const pre = fs.fstatSync(fd);
    if (!pre.isFile() || pre.dev !== st.dev || pre.ino !== st.ino || pre.size !== st.size || pre.nlink !== 1) fail('LAUNCH_CONFIG_CURRENT_UNSAFE', 'current identity 不一致');
    const buf = Buffer.allocUnsafe(pre.size); let pos = 0;
    while (pos < pre.size) { const n = fs.readSync(fd, buf, pos, pre.size - pos, pos); if (n <= 0) fail('LAUNCH_CONFIG_CURRENT_UNSAFE', 'current EOF'); pos += n; }
    const post = fs.fstatSync(fd); if (post.size !== pre.size || post.mtimeMs !== pre.mtimeMs || post.ctimeMs !== pre.ctimeMs) fail('LAUNCH_CONFIG_CURRENT_UNSAFE', 'current 读取期间变化');
    const h = sha(buf); if (h !== expectedSha) fail('LAUNCH_CONFIG_CAS_MISMATCH', 'current server.properties sha 与 CAS 期望不一致', { actual: h, expected: expectedSha });
    return { bytes: buf, sha256: h, identity: identity(st) };
  } finally { if (fd !== null) { try { fs.closeSync(fd); } catch { /* ignore */ } } }
}
function fsyncRoot(rootFd) { fs.fsyncSync(rootFd); }
function verifyRootPin(root, rootFd, expectedDev, expectedIno) {
  if (!fs.fstatSync(rootFd).isDirectory()) fail('LAUNCH_CONFIG_ROOT_UNSAFE', 'root fd 非目录');
  const st = fs.lstatSync(root);
  if (!st.isDirectory() || st.isSymbolicLink() || st.dev !== expectedDev || st.ino !== expectedIno || fs.realpathSync(root) !== root) fail('LAUNCH_CONFIG_ROOT_UNSAFE', 'root 身份/路径变化');
  const fdSt = fs.fstatSync(rootFd);
  if (fdSt.dev !== st.dev || fdSt.ino !== st.ino || fdSt.mode !== st.mode) fail('LAUNCH_CONFIG_ROOT_UNSAFE', 'root lstat/fd 身份不一致');
}

export function writePhysicalLaunchProperties({ dataDir, rootDir, expectedRootDev, expectedRootIno, instanceId, locks, lockToken, lock, bytes, expectedCurrentSha256, testFailBeforeRename = false, testFailAfterRename = false } = {}) {
  if (typeof dataDir !== 'string' || !path.isAbsolute(dataDir) || path.normalize(dataDir) !== dataDir || dataDir.includes('\0')) fail('LAUNCH_CONFIG_DATA_DIR_INVALID', 'dataDir 必须 canonical 绝对路径');
  if (typeof instanceId !== 'string' || !UUID_RE.test(instanceId)) fail('LAUNCH_CONFIG_INSTANCE_INVALID', 'instanceId 必须 UUID');
  const expectedRoot = path.join(dataDir, 'instances', instanceId);
  if (rootDir !== expectedRoot) fail('LAUNCH_CONFIG_ROOT_IDENTITY_MISMATCH', 'rootDir 必须 dataDir/instances/instanceId');
  if (typeof rootDir !== 'string' || !path.isAbsolute(rootDir) || path.normalize(rootDir) !== rootDir || rootDir.includes('\0')) fail('LAUNCH_CONFIG_ROOT_INVALID', 'rootDir 必须 canonical 绝对路径');
  if (!Number.isInteger(expectedRootDev) || !Number.isInteger(expectedRootIno)) fail('LAUNCH_CONFIG_ROOT_PIN_REQUIRED', 'expected root dev/ino 必填');
  if (!lock || typeof lock !== 'object' || typeof lock.operationId !== 'string' || !lock.operationId || !LOCK_PURPOSES.has(lock.purpose)) fail('LAUNCH_CONFIG_LOCK_FACTS_INVALID', 'lock facts 非法');
  if (typeof testFailBeforeRename !== 'boolean' || typeof testFailAfterRename !== 'boolean') fail('LAUNCH_CONFIG_SCHEMA_INVALID', 'test failure flags 必须 boolean');
  if (!SHA_RE.test(String(expectedCurrentSha256 ?? ''))) fail('LAUNCH_CONFIG_CAS_REQUIRED', 'expectedCurrentSha256 必须 64hex');
  let input;
  if (Buffer.isBuffer(bytes)) input = Buffer.from(bytes);
  else if (bytes instanceof Uint8Array) input = Buffer.from(bytes);
  else fail('LAUNCH_CONFIG_BYTES_REQUIRED', 'bytes 必须是 readonly Buffer/Uint8Array');
  if (input.length <= 0 || input.length > MAX_BYTES) fail('LAUNCH_CONFIG_LIMIT', 'config bytes 越界');
  const targetSha256 = sha(input);

  let rootFd = null; let tmp = null; let tmpIdentity=null; let replacementApplied=false;
  try {
    const rootLst = (() => { try { return fs.lstatSync(rootDir); } catch (e) { fail('LAUNCH_CONFIG_ROOT_UNAVAILABLE', 'root 不可读'); } })();
    if (!rootLst.isDirectory() || rootLst.isSymbolicLink()) fail('LAUNCH_CONFIG_ROOT_UNSAFE', 'root 必须 canonical real dir');
    if (rootLst.dev !== expectedRootDev || rootLst.ino !== expectedRootIno) fail('LAUNCH_CONFIG_ROOT_PIN_MISMATCH', 'root dev/ino 与 pinned 不一致');
    rootFd = fs.openSync(rootDir, fs.constants.O_RDONLY | O_DIRECTORY | O_NOFOLLOW);
    verifyRootPin(rootDir, rootFd, expectedRootDev, expectedRootIno);
    assertLease(locks, instanceId, lockToken, lock, 'before');

    const final = path.join(rootDir, FILE_NAME);
    const current = readFinal(final, expectedCurrentSha256);
    if (current.sha256 === targetSha256) {
      assertLease(locks, instanceId, lockToken, lock, 'after');
      verifyRootPin(rootDir, rootFd, expectedRootDev, expectedRootIno);
      return Object.freeze({ schemaVersion: 1, status: 'already_matches', replaced: false, previousSha256: current.sha256, targetSha256, sourceSha256: targetSha256, rootDev: expectedRootDev, rootIno: expectedRootIno, previousLeafIdentity: current.identity, renameAnchoring: 'path-not-fd', noFallback: true, fsyncFile: false, fsyncDir: false, leaseBefore: true, leaseAfter: true, noJournal: true, noDb: true, noGate: true, authorization: false, startAuthorized: false });
    }

    tmp = path.join(rootDir, `.${FILE_NAME}.r111-${randomUUID()}.tmp`);
    let fd = null;
    try {
      fd = fs.openSync(tmp, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | O_NOFOLLOW, 0o600);
      tmpIdentity=identity(fs.fstatSync(fd));
      let pos = 0;
      while (pos < input.length) { const n = fs.writeSync(fd, input, pos, input.length - pos, pos); if (n <= 0) fail('LAUNCH_CONFIG_WRITE_FAILED', '写入无进展'); pos += n; }
      fs.fchmodSync(fd, 0o600); fs.fsyncSync(fd); fs.closeSync(fd); fd = null;
      const witness=readFinal(tmp,targetSha256);
      if(!same(witness.identity,tmpIdentity)||(witness.identity.mode&0o777)!==0o600)fail('LAUNCH_CONFIG_TEMP_UNSAFE','temporary file identity changed');
    } finally { if (fd !== null) { try { fs.closeSync(fd); } catch { /* ignore */ } } }
    if (testFailBeforeRename) fail(LAUNCH_PROPERTIES_WRITER_FAILURES.beforeRename, 'injected failure before rename; original retained');
    // CAS re-check immediately before the atomic rename; only ENOENT is absent
    // for the target and the expected current identity/hash must still match.
    // macOS Node rename is path-based, not fd-anchored. Re-capture/compare the
    // exact old leaf inode/mode immediately before rename; never create a
    // missing target and never fall back after rename uncertainty.
    const currentAgain = readFinal(final, expectedCurrentSha256);
    if (currentAgain.sha256 !== current.sha256 || JSON.stringify(currentAgain.identity) !== JSON.stringify(current.identity)) fail('LAUNCH_CONFIG_CAS_MISMATCH', 'current 在 rename 前变化');
    const expectedLeaf = current.identity;
    verifyRootPin(rootDir, rootFd, expectedRootDev, expectedRootIno);
    assertLease(locks, instanceId, lockToken, lock, 'before-rename');

    if(!same(readFinal(tmp,targetSha256).identity,tmpIdentity))fail('LAUNCH_CONFIG_TEMP_UNSAFE','temporary file changed before rename');
    fs.renameSync(tmp, final); replacementApplied=true;tmp = null; // atomic in-place replacement
    if (testFailAfterRename) {
      fail(LAUNCH_PROPERTIES_WRITER_FAILURES.afterRenameUncertain, 'injected failure after rename; replacement retained, no fallback', { replacementApplied: true, targetSha256 });
    }
    try { fsyncRoot(rootFd); } catch (e) { fail('LAUNCH_CONFIG_FSYNC_AFTER_RENAME_UNCERTAIN', 'rename 后 root fsync 失败；不自动回滚', { replacementApplied: true, targetSha256 }); }
    const placed=readFinal(final,targetSha256);
    if(!same(placed.identity,tmpIdentity)||placed.bytes.length!==input.length)fail('LAUNCH_CONFIG_POSTCHECK_AFTER_RENAME_UNCERTAIN','replacement identity changed',{replacementApplied:true});
    try { assertLease(locks, instanceId, lockToken, lock, 'after'); } catch (e) { fail('LAUNCH_CONFIG_LEASE_LOST_AFTER_RENAME_UNCERTAIN', 'rename 后 lease 丢失；replacement retained', { replacementApplied: true, cause: e.code }); }
    verifyRootPin(rootDir, rootFd, expectedRootDev, expectedRootIno);
    return Object.freeze({ schemaVersion: 1, status: 'replaced', replaced: true, previousSha256: current.sha256, targetSha256, sourceSha256: targetSha256, rootDev: expectedRootDev, rootIno: expectedRootIno, previousLeafIdentity: expectedLeaf, renameAnchoring: 'path-not-fd', noFallback: true, fsyncFile: true, fsyncDir: true, leaseBefore: true, leaseAfter: true, noJournal: true, noDb: true, noGate: true, authorization: false, startAuthorized: false });
  } catch(error){
    if(replacementApplied&&error.replacementApplied!==true)fail('LAUNCH_CONFIG_POSTCHECK_AFTER_RENAME_UNCERTAIN','post-rename physical result unproven; no fallback',{replacementApplied:true,cause:error.code});
    throw error;
  } finally {
    if (tmp !== null&&tmpIdentity!==null) { try { verifyRootPin(rootDir,rootFd,expectedRootDev,expectedRootIno);if(same(fs.lstatSync(tmp),tmpIdentity))fs.unlinkSync(tmp); } catch { /* uncertain temp stays for inspection */ } }
    if (rootFd !== null) { try { fs.closeSync(rootFd); } catch { /* ignore */ } }
  }
}
