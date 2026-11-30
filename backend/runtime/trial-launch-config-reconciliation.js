// R110 pure launch-config reconciliation plan. Inputs are stopped active legacy
// durable properties bytes and trial published bytes. Output is canonical expected
// launch bytes derived ONLY from durable properties: trial values are never
// adopted, network settings are never expanded. No writes, no launch, no gate.
import { createHash } from 'node:crypto';

const MAX_BYTES = 64 * 1024;
const MAX_LINES = 512;
const MAX_KEY = 256;
const MAX_VALUE = 4096;
const KEY_RE = /^[A-Za-z0-9._-]+$/;
const NETWORK_KEYS = Object.freeze(['server-ip', 'server-port', 'online-mode', 'enable-rcon', 'enable-query', 'enable-jmx-monitoring']);
const ALLOWLISTED_KEYS = Object.freeze(['level-name', 'level-type', 'enable-command-block', 'max-players', 'view-distance', 'simulation-distance']);
function fail(code, message) { const e = new Error(message); e.code = code; throw e; }
function sha(buf) { return createHash('sha256').update(buf).digest('hex'); }
function deepFreeze(v) { if (Buffer.isBuffer(v) || ArrayBuffer.isView(v)) return v; if (v && typeof v === 'object') { for (const k of Object.keys(v)) deepFreeze(v[k]); if (!Object.isFrozen(v)) Object.freeze(v); } return v; }
function toBuffer(input, label) {
  if (Buffer.isBuffer(input)) return Buffer.from(input);
  if (input instanceof Uint8Array) return Buffer.from(input);
  if (typeof input === 'string') return Buffer.from(input, 'utf8');
  fail('LAUNCH_CONFIG_BYTES_REQUIRED', `${label} 必须是 bytes`);
}
function decodePropertyValue(raw, label) {
  let out = '';
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i];
    if (ch !== '\\') { out += ch; continue; }
    const next = raw[i + 1];
    if (next === ':' || next === '=' || next === '\\') { out += next; i += 1; continue; }
    fail('LAUNCH_CONFIG_ESCAPE_UNSUPPORTED', `${label} 只允许 narrow \\: \\= \\\\ escape`);
  }
  return out;
}
function encodePropertyValue(value) { return value.replace(/\\/g, '\\\\'); }
function validateLevelName(map, label) {
  if (!map.has('level-name')) return;
  const v = map.get('level-name');
  if (!v || v==='.' || v.includes('/') || v.includes('\\') || v.includes('..')) fail('LAUNCH_CONFIG_LEVEL_NAME_UNSAFE', `${label} level-name 含路径/..`);
}
function parseSafeProperties(bytes, label) {
  if (bytes.length <= 0 || bytes.length > MAX_BYTES) fail('LAUNCH_CONFIG_LIMIT', `${label} size 越界`);
  let text;
  try { text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes); } catch { fail('LAUNCH_CONFIG_ENCODING_INVALID', `${label} 非 UTF-8`); }
  if (text.charCodeAt(0) === 0xfeff) fail('LAUNCH_CONFIG_ENCODING_INVALID', `${label} 不允许 BOM`);
  for (const ch of text) { const c = ch.codePointAt(0); if (c === 0x09 || c === 0x0a || c === 0x0d) continue; if (c < 0x20 || c > 0x7e) fail('LAUNCH_CONFIG_UNSAFE_CHAR', `${label} 只允许 printable ASCII + LF/CR`); }
  const lines = text.split(/\r?\n/);
  if (lines.length > MAX_LINES) fail('LAUNCH_CONFIG_LIMIT', `${label} lines 越界`);
  const map = new Map();
  for (const raw of lines) {
    if (raw === '') continue;
    if (raw[0] === '#' || raw[0] === '!') continue;
    if (/^[\s]/.test(raw)) fail('LAUNCH_CONFIG_UNSAFE_SYNTAX', `${label} 不允许 leading whitespace`);
    const m = /^([^=:]+)=(.*)$/.exec(raw);
    if (!m) fail('LAUNCH_CONFIG_UNSAFE_SYNTAX', `${label} 仅接受 key=value`);
    if(/^[ \t]/.test(m[2])||m[2].includes('\t'))fail('LAUNCH_CONFIG_UNSAFE_SYNTAX',`${label} value whitespace is outside the supported subset`);
    const key = m[1]; const value = decodePropertyValue(m[2], label);
    if (!KEY_RE.test(key) || key.length > MAX_KEY) fail('LAUNCH_CONFIG_KEY_INVALID', `${label} key 非法`);
    if (value.length > MAX_VALUE) fail('LAUNCH_CONFIG_VALUE_INVALID', `${label} value 超长`);
    if (map.has(key)) fail('LAUNCH_CONFIG_DUPLICATE_KEY', `${label} duplicate key`);
    map.set(key, value);
  }
  if (map.size === 0) fail('LAUNCH_CONFIG_EMPTY', `${label} 无 properties`);
  return map;
}
function canonicalBytes(map) {
  const keys = [...map.keys()].sort();
  return Buffer.from(keys.map((k) => `${k}=${encodePropertyValue(map.get(k))}\n`).join(''), 'utf8');
}
function diffMaps(durable, trial, keys, { safe = false } = {}) {
  const out = [];
  for (const key of keys) {
    const d = durable.has(key) ? durable.get(key) : null;
    const t = trial.has(key) ? trial.get(key) : null;
    if (d === t) continue;
    out.push(Object.freeze(safe
      ? { key, action: d === null ? 'keep-durable-absent' : 'keep-durable' }
      : { key, durableValue: d, trialValue: t, targetValue: d, action: d === null ? 'keep-durable-absent' : 'keep-durable' }));
  }
  return Object.freeze(out);
}

export function planTrialLaunchConfigReconciliation({ durableBytes, trialBytes, expectedInstancePort=null } = {}) {
  const durableBuf = toBuffer(durableBytes, 'durableBytes');
  const trialBuf = toBuffer(trialBytes, 'trialBytes');
  const durable = parseSafeProperties(durableBuf, 'durableBytes');
  const trial = parseSafeProperties(trialBuf, 'trialBytes');
  validateLevelName(durable, 'durableBytes'); validateLevelName(trial, 'trialBytes');
  const policyReasons=[];
  if(!Number.isInteger(expectedInstancePort)||expectedInstancePort<30000||expectedInstancePort>65535)policyReasons.push('INSTANCE_PORT_UNPROVEN');
  if(expectedInstancePort>=40000&&expectedInstancePort<=40099)policyReasons.push('INSTANCE_PORT_IS_TRIAL_RESERVED');
  if(durable.get('server-ip')!=='127.0.0.1')policyReasons.push('DURABLE_BIND_SCOPE_UNPROVEN');
  if(durable.get('server-port')!==String(expectedInstancePort))policyReasons.push('DURABLE_PORT_MISMATCH');
  if(!['true','false'].includes(durable.get('online-mode')))policyReasons.push('DURABLE_AUTH_MODE_UNPROVEN');
  if(['enable-rcon','enable-query','enable-jmx-monitoring'].some(k=>durable.get(k)!=='false'))policyReasons.push('DURABLE_MANAGEMENT_SCOPE_UNPROVEN');
  if(durable.get('level-name')!=='world')policyReasons.push('DURABLE_WORLD_NAME_UNPROVEN');
  // Target is canonical durable only. Trial values are never adopted.
  const targetBuf = canonicalBytes(durable);
  const target = parseSafeProperties(targetBuf, 'targetBytes');
  const sourceSha256 = sha(durableBuf); const trialSha256 = sha(trialBuf); const targetSha256 = sha(targetBuf);
  const allowlistedDiff = diffMaps(durable, trial, ALLOWLISTED_KEYS);
  const networkTrialDifferences = diffMaps(durable, trial, NETWORK_KEYS, { safe: true });
  const trialOnlyKeys = [...trial.keys()].filter((k) => !durable.has(k)).sort();
  const targetKeys = [...target.keys()];
  const network = Object.freeze({
    keys: NETWORK_KEYS,
    preservedFromDurableOnly: NETWORK_KEYS.every((k) => (durable.has(k) ? target.get(k) === durable.get(k) : !target.has(k))),
    trialDifferences: networkTrialDifferences,
    expanded: false,
  });
  const reasons = [];
  if (allowlistedDiff.length) reasons.push('ALLOWLISTED_TRIAL_DIFF_PRESERVED_DURABLE');
  if (networkTrialDifferences.length) reasons.push('TRIAL_NETWORK_SETTINGS_REJECTED');
  if (trialOnlyKeys.length) reasons.push('TRIAL_ONLY_KEYS_NOT_ADOPTED');
  reasons.push('EXPECTED_LAUNCH_BYTES_DURABLE_ONLY');
  return deepFreeze({
    schemaVersion: 1,
    status: 'trial_launch_config_reconciliation_planned',
    sourceSha256, trialSha256, targetSha256,
    sourceBytesLength: durableBuf.length, trialBytesLength: trialBuf.length, targetBytesLength: targetBuf.length,
    expectedLaunchBytes: targetBuf,
    expectedLaunchSha256: targetSha256,
    policy:Object.freeze({compatible:policyReasons.length===0,reasonCodes:Object.freeze(policyReasons),sourcePortAuthority:'instance.server_port'}),
    sourceKeys: Object.freeze([...durable.keys()].sort()),
    targetKeys: Object.freeze(targetKeys),
    allowlistedKeys: ALLOWLISTED_KEYS,
    allowlistedDiff,
    network,
    trialOnlyKeys: Object.freeze(trialOnlyKeys),
    reasons: Object.freeze(reasons),
    noWrites: true, noLaunch: true, noGate: true,
    gateBypass: false, authorization: false, startupAuthorized: false, startAuthorized: false,
  });
}
