import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { ERRORS } from '../core/errors.js';
import { reserveLoopbackPort } from './isolation.js';

const PROPERTIES = 'server.properties';
const NONCE = /^[a-f0-9-]{36}$/;
const RECOVERY_CODE = 'INSTANCE_PORT_RECOVERY_REQUIRED';
const stoppedError = () => ERRORS.CONFLICT('请先停止实例，再修改服务器端口', { code: 'INSTANCE_PORT_REQUIRES_STOP' });
const recoveryError = () => ERRORS.CONFLICT('端口修改存在未完成的配置记录，需要先恢复', { code: RECOVERY_CODE });

function syncDir(root) {
  const fd = fs.openSync(root, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW);
  try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
}

function writeStage(file, bytes) {
  const fd = fs.openSync(file, 'wx', 0o600);
  try { fs.writeFileSync(fd, bytes); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
}

function sameInode(left, right) {
  return left.dev === right.dev && left.ino === right.ino;
}

function localFiles(root, change) {
  if (!NONCE.test(change.nonce)) throw recoveryError();
  const stat = fs.lstatSync(root, { throwIfNoEntry: false });
  if (!stat?.isDirectory() || !sameInode(stat, { dev: change.rootDev, ino: change.rootIno })) throw recoveryError();
  const stem = path.join(root, `.mc-port-${change.nonce}`);
  return { file: path.join(root, PROPERTIES), backup: `${stem}.before`, stage: `${stem}.after` };
}

function withDurableDatabase(db, work) {
  const level = db.prepare('PRAGMA synchronous').get().synchronous;
  db.exec('PRAGMA synchronous = FULL');
  try { return work(); }
  finally { db.exec(`PRAGMA synchronous = ${level}`); }
}

export function assertPortStopped(instance, ports) {
  if (instance.state !== 'stopped' || ports.hasProcess(instance.id)) throw stoppedError();
}

export async function holdTargetPort(instances, instance, target) {
  const owner = instances.findByPort(target);
  if (owner && owner.id !== instance.id) throw ERRORS.INSTANCE_PORT_CONFLICT(target, 'existing-instance');
  try { return await reserveLoopbackPort(target); }
  catch (error) {
    if (['EADDRINUSE', 'EACCES'].includes(error.code)) throw ERRORS.INSTANCE_PORT_BUSY(target);
    throw ERRORS.CONFLICT('无法在本机预留实例端口', { code: 'INSTANCE_PORT_UNAVAILABLE' });
  }
}

function removeOperationFiles(root, files, ports, change) {
  fs.rmSync(files.stage, { force: true });
  fs.rmSync(files.backup, { force: true });
  syncDir(root);
  ports.clear(change);
}

export function recoverPortChange({ instance, ports, readSnapshot, readBytes }) {
  const change = ports.pending(instance.id);
  if (!change) return;
  assertPortStopped(instance, ports);
  const root = instance.rootDir;
  const files = localFiles(root, change);
  const target = fs.lstatSync(files.file, { throwIfNoEntry: false });
  const stage = fs.lstatSync(files.stage, { throwIfNoEntry: false });
  // Creating a previously absent file uses link to avoid overwriting a racing
  // writer. A crash between link and unlink leaves the two private names.
  if (target?.isFile() && stage?.isFile() && target.nlink === 2 && sameInode(target, stage) && change.previousEtag === null) {
    fs.unlinkSync(files.stage);
  }
  const latest = readSnapshot(instance).original?.etag ?? null;
  if (instance.port === change.previousPort) {
    if (latest !== change.previousEtag) {
      if (latest !== change.targetEtag) throw recoveryError();
      if (change.previousEtag === null) fs.unlinkSync(files.file);
      else {
        const backup = fs.lstatSync(files.backup, { throwIfNoEntry: false });
        if (!backup?.isFile() || backup.nlink !== 1 || readBytes(files.backup).etag !== change.previousEtag) throw recoveryError();
        fs.renameSync(files.backup, files.file);
      }
      syncDir(root);
    }
  } else if (instance.port !== change.targetPort || latest !== change.targetEtag) throw recoveryError();
  removeOperationFiles(root, files, ports, change);
}

// The journal is durable before the file can move. If SQLite has the old
// assignment, the original file wins on recovery. If SQLite has the new
// assignment, only the matching replacement is accepted.
export function commitPortChange({ instance, targetPort, original, bytes, targetEtag, instances, ports, audit, actor, requestId, readSnapshot, readBytes }) {
  const root = instance.rootDir;
  const stat = fs.lstatSync(root);
  const change = { instanceId: instance.id, nonce: randomUUID(), previousPort: instance.port, targetPort,
    previousEtag: original?.etag ?? null, targetEtag, rootDev: stat.dev, rootIno: stat.ino };
  const files = localFiles(root, change);
  const db = instances.db;
  let published = false;
  try {
    withDurableDatabase(db, () => {
      ports.prepare(change);
      try {
        if (original) writeStage(files.backup, original.bytes);
        writeStage(files.stage, bytes);
        syncDir(root);
        db.exec('BEGIN IMMEDIATE');
        try {
          const owner = instances.findByPort(targetPort);
          if (owner && owner.id !== instance.id) throw ERRORS.INSTANCE_PORT_CONFLICT(targetPort, 'existing-instance');
          if (!ports.updateStopped(instance.id, instance.port, targetPort, Date.now())) throw stoppedError();
          audit.append({ instanceId: instance.id, actor, action: 'instance.port.change', detail: { from: instance.port, to: targetPort }, requestId });
          localFiles(root, change);
          const latest = readSnapshot(instance).original;
          if (original ? !latest || !sameInode(original.stat, latest.stat) || original.etag !== latest.etag : latest) {
            throw ERRORS.PRECONDITION_FAILED('服务器属性已变化，请重新读取');
          }
          if (original) {
            fs.renameSync(files.stage, files.file);
            published = true;
          }
          else {
            try { fs.linkSync(files.stage, files.file); }
            catch (error) { if (error.code === 'EEXIST') throw ERRORS.PRECONDITION_FAILED('服务器属性已创建，请重新读取'); throw error; }
            published = true;
            fs.unlinkSync(files.stage);
          }
          syncDir(root);
          db.exec('COMMIT');
        } catch (error) {
          try { db.exec('ROLLBACK'); } catch { /* Recovery inspects the durable row. */ }
          throw error;
        }
      } finally {
        // Never overwrite unrecognized bytes on recovery.
        if (published) recoverPortChange({ instance: instances.get(instance.id), ports, readSnapshot, readBytes });
        else removeOperationFiles(root, files, ports, change);
      }
    });
  } catch (error) {
    if (ports.pending(instance.id)) throw recoveryError();
    // COMMIT can be acknowledged late. Recovery has already checked both
    // sides and cleared the journal if the durable new assignment won.
    if (published && instances.get(instance.id)?.port === targetPort) return;
    throw error;
  }
}
