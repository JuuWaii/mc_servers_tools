// R109 private READ-ONLY classifier for a published trial scratch
// server.properties vs the expected durable live config. It writes nothing,
// starts nothing, and cannot bypass a launch gate. The exact standalone trial
// key set is produced by MigrationService.buildMigrationTrialProperties.
import fs from 'node:fs';
import path from 'node:path';

export const TRIAL_MANAGED_PROPERTIES = Object.freeze({
  'server-ip': '127.0.0.1',
  'level-name': 'world',
  'level-type': 'flat',
  'online-mode': 'false',
  'enable-rcon': 'false',
  'enable-query': 'false',
  'enable-jmx-monitoring': 'false',
  'enable-command-block': 'false',
  'max-players': '1',
  'view-distance': '4',
  'simulation-distance': '4',
});
const MANAGED_KEYS = Object.freeze(['server-port', ...Object.keys(TRIAL_MANAGED_PROPERTIES)]);
const MAX_BYTES = 64 * 1024;
const MAX_LINES = 512;
function fail(code, message) { const e = new Error(message); e.code = code; throw e; }
function deepFreeze(v) { if (v && typeof v === 'object') { for (const k of Object.keys(v)) deepFreeze(v[k]); if (!Object.isFrozen(v)) Object.freeze(v); } return v; }
function readBounded(file, label) {
  if (typeof file !== 'string' || !path.isAbsolute(file) || path.normalize(file) !== file || file.includes('\0')) fail('TRIAL_CONFIG_PATH_INVALID', `${label} 必须 canonical 绝对路径`);
  let st;
  try { st = fs.lstatSync(file); } catch (e) { fail('TRIAL_CONFIG_UNAVAILABLE', `${label} 不可读`); }
  if (!st.isFile() || st.isSymbolicLink() || st.nlink !== 1 || st.size <= 0 || st.size > MAX_BYTES) fail('TRIAL_CONFIG_UNSAFE', `${label} 必须 regular single-link ≤64KiB`);
  let fd = null;
  try {
    fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0));
    const pre = fs.fstatSync(fd);
    if (!pre.isFile() || pre.dev !== st.dev || pre.ino !== st.ino || pre.size !== st.size) fail('TRIAL_CONFIG_UNSAFE', `${label} identity 不一致`);
    const buf = Buffer.allocUnsafe(pre.size); let pos = 0;
    while (pos < pre.size) { const n = fs.readSync(fd, buf, pos, pre.size - pos, pos); if (n <= 0) fail('TRIAL_CONFIG_UNSAFE', `${label} EOF`); pos += n; }
    const post = fs.fstatSync(fd); const after = fs.lstatSync(file);
    if (!after.isFile() || after.isSymbolicLink() || after.nlink !== 1 || post.size !== pre.size || post.mtimeMs !== pre.mtimeMs || post.ctimeMs !== pre.ctimeMs || after.ino !== st.ino || after.dev !== st.dev) fail('TRIAL_CONFIG_UNSAFE', `${label} 读取期间变化`);
    if(fs.realpathSync(file)!==file)fail('TRIAL_CONFIG_UNSAFE',`${label} 路径不受管`);
    let text;
    try{text=new TextDecoder('utf-8',{fatal:true,ignoreBOM:true}).decode(buf);}catch{fail('TRIAL_CONFIG_INVALID',`${label} 不是有效 UTF-8`);}
    return { text, before: { dev: st.dev, ino: st.ino, size: st.size, mtimeMs: st.mtimeMs } };
  } finally { if (fd !== null) { try { fs.closeSync(fd); } catch { /* ignore */ } } }
}
function parseProperties(text, label, { strict }) {
  if (typeof text !== 'string' || text.length === 0 || Buffer.byteLength(text, 'utf8') > MAX_BYTES) fail('TRIAL_CONFIG_INVALID', `${label} 文本非法/超限`);
  const lines = text.split(/\r?\n/);
  if (lines.length > MAX_LINES) fail('TRIAL_CONFIG_INVALID', `${label} 行数超限`);
  const map = new Map(); const invalid = []; let extraSyntax = false;
  for (const raw of lines) {
    if (raw === '') continue;
    if (/^\s*#/.test(raw) || /^\s*!/.test(raw)) { if (strict) extraSyntax = true; continue; }
    const m = /^([A-Za-z0-9._-]+)=(.*)$/.exec(raw);
    if (!m) { invalid.push('syntax'); continue; }
    if (map.has(m[1])) { invalid.push('duplicate'); continue; }
    map.set(m[1], m[2]);
  }
  return { map, invalid, extraSyntax };
}
function trialValueValid(key, value) {
  if (key === 'server-port') return /^400\d{2}$/.test(value); // 40000-40099
  return TRIAL_MANAGED_PROPERTIES[key] === value;
}
function classifyParsed(published, expected) {
  const managed = MANAGED_KEYS;
  const exactKeys = !published.invalid.length && !published.extraSyntax && published.map.size === managed.length && managed.every((k) => published.map.has(k));
  const exactValues = exactKeys && managed.every((k) => trialValueValid(k, published.map.get(k)));
  const exactTrialManagedKeys = exactKeys && exactValues;
  const publishedTrialPort = exactTrialManagedKeys ? Number(published.map.get('server-port')) : null;
  const liveRaw=expected.map.get('server-port');
  const liveNumber=typeof liveRaw==='string'&&/^\d{1,5}$/.test(liveRaw)?Number(liveRaw):null;
  const expectedLivePort=liveNumber!==null&&liveNumber>=1&&liveNumber<=65535?liveNumber:null;
  const differingKeys = []; const expectedMissingKeys = []; const publishedUnknownKeys = [];
  for (const k of managed) {
    if (!expected.map.has(k)) { expectedMissingKeys.push(k); continue; }
    if (expected.map.get(k) !== published.map.get(k)) differingKeys.push(k);
  }
  for (const k of published.map.keys()) if (!managed.includes(k)) publishedUnknownKeys.push(k);
  const reasons = [];
  if (!exactTrialManagedKeys) reasons.push('PUBLISHED_NOT_EXACT_STANDALONE_TRIAL_CONFIG');
  if (exactTrialManagedKeys) reasons.push('TRIAL_STANDALONE_CONFIG_IN_TREE');
  if (exactTrialManagedKeys && publishedTrialPort !== null && expectedLivePort !== null && publishedTrialPort !== expectedLivePort) reasons.push('TRIAL_PORT_MISMATCH');
  if (differingKeys.length) reasons.push('DURABLE_VALUE_MISMATCH');
  if (expectedMissingKeys.length) reasons.push('DURABLE_MISSING_KEY');
  if (publishedUnknownKeys.length) reasons.push('PUBLISHED_UNKNOWN_KEYS');
  if (expected.invalid.length || (expected.map.has('server-port')&&expectedLivePort===null)) reasons.push('EXPECTED_CONFIG_INVALID');
  const uniqueReasons = [...new Set(reasons)];
  return {
    schemaVersion: 1,
    status: 'trial_scratch_config_classified',
    exactTrialManagedKeys,
    publishedKind: exactTrialManagedKeys ? 'exact-standalone-trial-config' : 'non-exact-config',
    expectedKind: 'durable-live-config',
    publishedTrialPort,
    expectedLivePort,
    differingKeys,
    expectedMissingKeys,
    publishedUnknownKeys,
    productionLaunchBlocked: true,
    startBlocked: true,
    reasons: uniqueReasons,
    noMutation: true,
    noStart: true,
    authorization: false,
    startupAuthorized: false,
    startAuthorized: false,
  };
}

export function classifyTrialPropertiesText({ publishedText, expectedLiveText } = {}) {
  const published = parseProperties(publishedText, 'publishedText', { strict: true });
  const expected = parseProperties(expectedLiveText, 'expectedLiveText', { strict: false });
  return deepFreeze(classifyParsed(published, expected));
}

export async function classifyPublishedTrialProperties({ publishedPath, expectedLivePath } = {}) {
  const published = readBounded(publishedPath, 'publishedPath');
  const expected = readBounded(expectedLivePath, 'expectedLivePath');
  const publishedParsed = parseProperties(published.text, 'published', { strict: true });
  const expectedParsed = parseProperties(expected.text, 'expected', { strict: false });
  const out = classifyParsed(publishedParsed, expectedParsed);
  // The classifier itself is read-only; expose only stable identities, no contents/paths.
  return deepFreeze({ ...out, readOnly: true, publishedIdentity: published.before, expectedIdentity: expected.before });
}

export const TRIAL_CONFIG_CLASSIFIER_LIMITS = Object.freeze({ maxBytes: MAX_BYTES, maxLines: MAX_LINES, managedKeys: MANAGED_KEYS });
