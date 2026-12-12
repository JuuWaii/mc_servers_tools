// Loaded only by the isolated integration harness. No production fault switches.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { SqliteStorageRepository } from '../../../backend/storage/repo.js';

const data = fs.realpathSync(process.env.MC001_DATA_DIR);
assert.match(path.basename(data), /^restore-crash-[a-z-]+-\d+-/);
const fault = process.env.MC001_TEST_RESTORE_FAULT;
const rename = fs.renameSync;
let holding = false;
let copying = false;
let failSync = false;
const cut = () => process.kill(process.pid, 'SIGKILL');
fs.renameSync = (src, dest) => {
  const scoped = typeof src === 'string' && src.startsWith(path.join(data, 'instances') + path.sep);
  const fromWorkspace = scoped && path.basename(path.dirname(src)).startsWith('.mc001-restore-');
  const toWorkspace = scoped && path.basename(path.dirname(dest)).startsWith('.mc001-restore-');
  if (scoped && toWorkspace && path.basename(dest) === 'old') {
    if (fault === 'before-first') cut();
    if (fault === 'hold-between') holding = true;
  }
  if (fromWorkspace && path.basename(src) === 'data' && (fault === 'between' || fault === 'after-publish')) {
    if (fault === 'after-publish') rename(src, dest);
    cut();
  }
  if (fromWorkspace && path.basename(src) === 'data') {
    if (fault === 'second-rename-eio') throw Object.assign(Error('injected rename fault'), { code: 'EIO' });
    if (fault === 'post-rename-sync-eio') failSync = true;
  }
  if (fromWorkspace && path.basename(src) === 'old' && fault === 'during-recovery') {
    rename(src, dest);
    cut();
  }
  return rename(src, dest);
};

const open = fsp.open;
fsp.open = async (file, ...args) => {
  if (failSync && typeof file === 'string' && path.basename(file).startsWith('.mc001-restore-')) {
    failSync = false;
    throw Object.assign(Error('injected directory sync fault'), { code: 'EIO' });
  }
  if (holding && typeof file === 'string' && path.basename(file).startsWith('.mc001-restore-')) {
    holding = false;
    await delay(1500);
  }
  return open(file, ...args);
};

const mkdir = fs.mkdirSync;
fs.mkdirSync = (dir, ...args) => {
  if (typeof dir === 'string' && dir.startsWith(data + path.sep) && path.basename(dir).startsWith('.mc001-restore-')) {
    if (fault === 'before-intent') {
      mkdir(dir, ...args);
      cut();
    }
    if (fault === 'cancel-before-intent') copying = true;
  }
  return mkdir(dir, ...args);
};
const opendir = fsp.opendir;
fsp.opendir = async (dir, ...args) => {
  if (copying && typeof dir === 'string' && dir.startsWith(data + path.sep)) {
    copying = false;
    await delay(1500);
  }
  return opendir(dir, ...args);
};

const statfs = fs.statfsSync;
fs.statfsSync = (dir, ...args) => {
  if (fault === 'restore-space' && typeof dir === 'string' && dir.startsWith(path.join(data, 'instances') + path.sep) &&
      !dir.includes(path.sep + '.mc-tools' + path.sep)) {
    return { bavail: 1, bsize: 4096 };
  }
  return statfs(dir, ...args);
};

const finish = SqliteStorageRepository.prototype.finishRestore;
SqliteStorageRepository.prototype.finishRestore = function (job, patch) {
  const result = finish.call(this, job, patch);
  if (patch.state === 'done' && fault === 'after-job') cut();
  return result;
};
