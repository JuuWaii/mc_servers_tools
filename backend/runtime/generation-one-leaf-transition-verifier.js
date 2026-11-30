// R112 private pure one-leaf transition verifier over R91 generation baselines.
// It verifies one config leaf changed while every non-config entry/identity is
// unchanged and both roots are identical. No mint/authorization/writes/game.
import { createHash } from 'node:crypto';
import path from 'node:path';

const SCHEMA = 1;
const SHA_RE = /^[0-9a-f]{64}$/;
const DOMAIN = 'mc001:one-leaf-nonconfig:v1';
export const ONE_LEAF_CONFIG_REL_PATH = 'server.properties';
function fail(code, message) { const e = new Error(message); e.code = code; throw e; }
function sha(b) { return createHash('sha256').update(b).digest('hex'); }
function deepFreeze(v) { if (v && typeof v === 'object') { for (const k of Object.keys(v)) deepFreeze(v[k]); if (!Object.isFrozen(v)) Object.freeze(v); } return v; }
function isObj(v) { return v !== null && typeof v === 'object' && !Array.isArray(v); }
function exact(obj, keys, label) {
  if (!isObj(obj)) fail('ONE_LEAF_SCHEMA_INVALID', `${label} 必须 object`);
  const actual = Object.keys(obj).sort(); const expected = [...keys].sort();
  if (JSON.stringify(actual) !== JSON.stringify(expected)) fail('ONE_LEAF_SCHEMA_INVALID', `${label} keys 非 exact`);
}
function safeRel(v, label) {
  if (typeof v !== 'string' || !v || v.length > 1024 || v.includes('\0') || v.includes('\\') || v.startsWith('/') || v.endsWith('/') || v.includes('//') || v.split('/').some((p) => !p || p === '.' || p === '..')) fail('ONE_LEAF_PATH_INVALID', `${label} 非法 relative path`);
  return v;
}
function validateBaseline(b, label) {
  exact(b, ['schemaVersion', 'kind', 'label', 'rootRealpath', 'rootIdentity', 'entries', 'fileCount', 'dirCount', 'emptyDirs', 'totalBytes', 'digest'], label);
  if (b.schemaVersion !== SCHEMA || b.kind !== 'generation-tree-rollback-baseline') fail('ONE_LEAF_SCHEMA_INVALID', `${label} schema/kind 非法`);
  if (typeof b.rootRealpath !== 'string' || !path.isAbsolute(b.rootRealpath) || path.normalize(b.rootRealpath) !== b.rootRealpath) fail('ONE_LEAF_SCHEMA_INVALID', `${label} rootRealpath 非法`);
  if (!isObj(b.rootIdentity) || !Number.isInteger(b.rootIdentity.dev) || !Number.isInteger(b.rootIdentity.ino) || b.rootIdentity.ino <= 0 || !Number.isInteger(b.rootIdentity.mode)) fail('ONE_LEAF_SCHEMA_INVALID', `${label} rootIdentity 非法`);
  if (!Array.isArray(b.entries) || !Number.isInteger(b.fileCount) || !Number.isInteger(b.dirCount) || !Number.isInteger(b.totalBytes)) fail('ONE_LEAF_SCHEMA_INVALID', `${label} entries/counts 非法`);
  let files = 0; let dirs = 0; let total = 0; let prev = null; const seen = new Set();
  for (const e of b.entries) {
    if (!isObj(e) || typeof e.rel !== 'string' || !safeRel(e.rel, label) || (e.type !== 'dir' && e.type !== 'file')) fail('ONE_LEAF_SCHEMA_INVALID', `${label} entry 非法`);
    if (prev !== null && e.rel <= prev) fail('ONE_LEAF_SCHEMA_INVALID', `${label} entries 非严格排序`); prev = e.rel;
    if (seen.has(e.rel)) fail('ONE_LEAF_SCHEMA_INVALID', `${label} duplicate entry`); seen.add(e.rel);
    if (!Number.isInteger(e.dev) || !Number.isInteger(e.ino) || e.ino <= 0 || !Number.isInteger(e.mode) || !Number.isInteger(e.nlink) || !Number.isFinite(e.mtimeMs) || !Number.isFinite(e.ctimeMs) || !Number.isInteger(e.size)) fail('ONE_LEAF_SCHEMA_INVALID', `${label} entry identity 非法`);
    if (e.type === 'file') { files += 1; total += e.size; if (e.nlink !== 1 || !SHA_RE.test(String(e.sha256 ?? ''))) fail('ONE_LEAF_SCHEMA_INVALID', `${label} file entry 非法`); }
    else dirs += 1;
  }
  if (files !== b.fileCount || dirs !== b.dirCount || total !== b.totalBytes) fail('ONE_LEAF_SCHEMA_INVALID', `${label} counts 不一致`);
  if (b.digest !== sha(JSON.stringify({ schemaVersion: SCHEMA, entries: b.entries }))) fail('ONE_LEAF_BASELINE_DIGEST_MISMATCH', `${label} baseline digest 不匹配`);
  return b;
}
function configEntry(b, rel, label) {
  const found = b.entries.filter((e) => e.rel === rel);
  if (found.length !== 1) fail('ONE_LEAF_CONFIG_MISSING', `${label} config entry 必须 exactly one`);
  const e = found[0];
  if (e.type !== 'file' || e.nlink !== 1) fail('ONE_LEAF_CONFIG_INVALID', `${label} config 必须 regular single-link file`);
  return e;
}
function nonConfigEntries(b, rel) { return b.entries.filter((e) => e.rel !== rel); }
function nonConfigDigest(entries) { return sha(Buffer.from(`${DOMAIN}\0${JSON.stringify(entries)}`)); }

export function verifyOneLeafTransition({ before, after, configRelPath = ONE_LEAF_CONFIG_REL_PATH, expectedBeforeConfigSha256, expectedAfterConfigSha256, expectedBeforeConfigSize, expectedAfterConfigSize } = {}) {
  validateBaseline(before, 'before'); validateBaseline(after, 'after');
  if (configRelPath !== ONE_LEAF_CONFIG_REL_PATH) fail('ONE_LEAF_CONFIG_PATH_FIXED', 'configRelPath 固定为 server.properties');
  const rel = ONE_LEAF_CONFIG_REL_PATH;
  if (!SHA_RE.test(String(expectedBeforeConfigSha256 ?? '')) || !SHA_RE.test(String(expectedAfterConfigSha256 ?? ''))) fail('ONE_LEAF_CONFIG_EXPECTED_INVALID', 'expected config sha256 必须 64hex');
  if (!Number.isInteger(expectedBeforeConfigSize) || expectedBeforeConfigSize < 0 || !Number.isInteger(expectedAfterConfigSize) || expectedAfterConfigSize < 0) fail('ONE_LEAF_CONFIG_EXPECTED_INVALID', 'expected config size 必须非负整数');
  if (before.rootRealpath !== after.rootRealpath) fail('ONE_LEAF_ROOT_MISMATCH', 'rootRealpath 不同');
  if (JSON.stringify(before.rootIdentity) !== JSON.stringify(after.rootIdentity)) fail('ONE_LEAF_ROOT_MISMATCH', 'rootIdentity 不同');
  const beforeConfig = configEntry(before, rel, 'before');
  const afterConfig = configEntry(after, rel, 'after');
  if (beforeConfig.sha256 !== expectedBeforeConfigSha256 || beforeConfig.size !== expectedBeforeConfigSize) fail('ONE_LEAF_BEFORE_CONFIG_MISMATCH', 'before config sha/size 与 expected 不一致');
  if (afterConfig.sha256 !== expectedAfterConfigSha256 || afterConfig.size !== expectedAfterConfigSize) fail('ONE_LEAF_AFTER_CONFIG_MISMATCH', 'after config sha/size 与 expected 不一致');
  const beforeNon = nonConfigEntries(before, rel); const afterNon = nonConfigEntries(after, rel);
  if (JSON.stringify(beforeNon) !== JSON.stringify(afterNon)) fail('ONE_LEAF_NONCONFIG_CHANGED', '非 config entries/identity 发生变化');
  const digest = nonConfigDigest(beforeNon);
  return deepFreeze({
    schemaVersion: 1,
    status: 'one_leaf_transition_verified',
    rootRealpath: before.rootRealpath,
    rootDev: before.rootIdentity.dev, rootIno: before.rootIdentity.ino, rootMode: before.rootIdentity.mode,
    configRelPath: rel,
    beforeConfig: Object.freeze({ ...beforeConfig }),
    afterConfig: Object.freeze({ ...afterConfig }),
    nonConfigDigest: digest,
    nonConfigEntryCount: beforeNon.length,
    sameRoot: true,
    configOnlyChange: true,
    noWrites: true,
    authorization: false, publicationAuthorized: false, startAuthorized: false,
  });
}

export function projectCurrentLaunchConfigBaseline(baseline) {
  validateBaseline(baseline, 'baseline');
  const config = configEntry(baseline, ONE_LEAF_CONFIG_REL_PATH, 'baseline');
  const non = nonConfigEntries(baseline, ONE_LEAF_CONFIG_REL_PATH);
  return deepFreeze({
    schemaVersion: 1,
    status: 'current_launch_config_baseline_projected',
    rootIdentity: Object.freeze({ dev: baseline.rootIdentity.dev, ino: baseline.rootIdentity.ino, mode: baseline.rootIdentity.mode }),
    configRelPath: ONE_LEAF_CONFIG_REL_PATH,
    targetConfig: Object.freeze({ sha256: config.sha256, size: config.size }),
    nonConfigDigest: nonConfigDigest(non),
    nonConfigEntryCount: non.length,
    noWrites: true, authorization: false, publicationAuthorized: false, startAuthorized: false,
  });
}

export function validateOneLeafTransitionProjection(projection, expected = null) {
  exact(projection, ['root', 'configRelPath', 'before', 'after', 'nonConfigDigest'], 'projection');
  exact(projection.root, ['realpath', 'dev', 'ino', 'mode'], 'projection.root');
  exact(projection.before, ['sha256', 'size'], 'projection.before');
  exact(projection.after, ['sha256', 'size'], 'projection.after');
  if (typeof projection.root.realpath !== 'string' || !path.isAbsolute(projection.root.realpath) || path.normalize(projection.root.realpath) !== projection.root.realpath) fail('ONE_LEAF_PROJECTION_INVALID', 'root.realpath 非法');
  if (!Number.isInteger(projection.root.dev) || !Number.isInteger(projection.root.ino) || projection.root.ino <= 0 || !Number.isInteger(projection.root.mode)) fail('ONE_LEAF_PROJECTION_INVALID', 'root identity 非法');
  const rel = safeRel(projection.configRelPath, 'projection.configRelPath');
  if (!SHA_RE.test(String(projection.before.sha256 ?? '')) || !SHA_RE.test(String(projection.after.sha256 ?? '')) || !Number.isInteger(projection.before.size) || projection.before.size < 0 || !Number.isInteger(projection.after.size) || projection.after.size < 0) fail('ONE_LEAF_PROJECTION_INVALID', 'before/after config invalid');
  if (!SHA_RE.test(String(projection.nonConfigDigest ?? ''))) fail('ONE_LEAF_PROJECTION_INVALID', 'nonConfigDigest 非法');
  if (projection.before.sha256 === projection.after.sha256 && projection.before.size === projection.after.size) fail('ONE_LEAF_PROJECTION_NO_CHANGE', 'config leaf 未变化');
  if (expected !== null) {
    if (!isObj(expected)) fail('ONE_LEAF_PROJECTION_INVALID', 'expected 必须 object');
    const allowed = ['beforeSha256', 'beforeSize', 'afterSha256', 'afterSize', 'nonConfigDigest'];
    for (const k of Object.keys(expected)) if (!allowed.includes(k)) fail('ONE_LEAF_PROJECTION_INVALID', `unknown expected ${k}`);
    if (expected.beforeSha256 !== undefined && expected.beforeSha256 !== projection.before.sha256) fail('ONE_LEAF_EXPECTED_MISMATCH', 'beforeSha256 mismatch');
    if (expected.beforeSize !== undefined && expected.beforeSize !== projection.before.size) fail('ONE_LEAF_EXPECTED_MISMATCH', 'beforeSize mismatch');
    if (expected.afterSha256 !== undefined && expected.afterSha256 !== projection.after.sha256) fail('ONE_LEAF_EXPECTED_MISMATCH', 'afterSha256 mismatch');
    if (expected.afterSize !== undefined && expected.afterSize !== projection.after.size) fail('ONE_LEAF_EXPECTED_MISMATCH', 'afterSize mismatch');
    if (expected.nonConfigDigest !== undefined && expected.nonConfigDigest !== projection.nonConfigDigest) fail('ONE_LEAF_EXPECTED_MISMATCH', 'nonConfigDigest mismatch');
  }
  return deepFreeze({ schemaVersion: 1, status: 'one_leaf_projection_valid', rootRealpath: projection.root.realpath, configRelPath: rel, nonConfigDigest: projection.nonConfigDigest, noWrites: true, authorization: false, startAuthorized: false });
}
