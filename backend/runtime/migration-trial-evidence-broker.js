// R104 private same-process trial-evidence broker. It accepts evidence only by
// calling a live observer tied to the fixed MigrationService instance, keeps the
// evidence in process memory, and exposes a once-use resolver for the existing
// MigrationTrialAttestation recorder. No network/DTO/JSON/disk store; no publish,
// no HTTP/startup wiring, and no authorization.
import { MigrationService } from './migration-service.js';

const STATE = new WeakMap();
const CAPABILITIES = new WeakMap();
// Capture fixed prototype methods at module load; own-property monkeypatches on
// the service instance or caller fake observers are never consulted.
const FIXED_GET_OBSERVER = MigrationService.prototype.getTrialEvidenceObserver;
const FIXED_READ_EVIDENCE = MigrationService.prototype.readSameProcessEvidence;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

function fail(code, message) { const e = new Error(message); e.code = code; throw e; }
function isObj(v) { return v !== null && typeof v === 'object' && !Array.isArray(v); }
function exact(obj, keys, label) {
  if (!isObj(obj)) fail('TRIAL_BROKER_SCHEMA_INVALID', `${label} 必须 object`);
  const actual = Object.keys(obj).sort(); const expected = [...keys].sort();
  if (JSON.stringify(actual) !== JSON.stringify(expected)) fail('TRIAL_BROKER_SCHEMA_INVALID', `${label} keys 非 exact`);
}
function deepFreeze(v) { if (v && typeof v === 'object') { for (const k of Object.keys(v)) deepFreeze(v[k]); if (!Object.isFrozen(v)) Object.freeze(v); } return v; }

export class MigrationTrialEvidenceBroker {
  constructor({ migrationService } = {}) {
    if (!(migrationService instanceof MigrationService)) fail('TRIAL_BROKER_FIXED_SERVICE_REQUIRED', 'migrationService 必须是 fixed MigrationService 实例');
    if (typeof FIXED_GET_OBSERVER !== 'function' || typeof FIXED_READ_EVIDENCE !== 'function') fail('TRIAL_BROKER_FIXED_METHODS_MISSING', 'MigrationService 缺少固定 observer 方法');
    let fixedObserver;
    try { fixedObserver = FIXED_GET_OBSERVER.call(migrationService); } catch { fail('TRIAL_BROKER_FIXED_OBSERVER_INVALID', 'fixed observer 获取失败'); }
    if (!fixedObserver || fixedObserver.service !== migrationService || typeof fixedObserver.readSameProcessEvidence !== 'function') fail('TRIAL_BROKER_FIXED_OBSERVER_INVALID', 'fixed observer shape 非法');
    STATE.set(this, { service: migrationService, observer: fixedObserver, evidences: new Map(), used: new Set() });
    this.resolve = this.resolve.bind(this);
  }

  async captureTrialEvidence(input = {}) {
    exact(input, ['migrationId'], 'capture input');
    const state = STATE.get(this);
    if (!state) fail('TRIAL_BROKER_INVALID', 'broker 非法');
    const { migrationId } = input;
    if (typeof migrationId !== 'string' || !migrationId) fail('TRIAL_BROKER_MIGRATION_REQUIRED', 'migrationId 必填');
    // Use the captured prototype implementation, never service.getTrialEvidenceObserver
    // or readSameProcessEvidence own properties and never caller observer methods.
    const evidence = FIXED_READ_EVIDENCE.call(state.service, { migrationId });
    if (!isObj(evidence)) fail('TRIAL_BROKER_EVIDENCE_INVALID', 'observer evidence 必须 object');
    if (typeof evidence.evidenceId !== 'string' || !evidence.evidenceId) fail('TRIAL_BROKER_EVIDENCE_ID_REQUIRED', 'evidenceId 必填');
    if (UUID_RE.test(evidence.evidenceId) === false && evidence.evidenceId.length > 256) fail('TRIAL_BROKER_EVIDENCE_ID_INVALID', 'evidenceId 非法');
    if (evidence.migrationId !== migrationId) fail('TRIAL_BROKER_FOREIGN_MIGRATION', 'evidence migration 不一致');
    if (state.used.has(evidence.evidenceId) || state.evidences.has(evidence.evidenceId)) fail('TRIAL_BROKER_EVIDENCE_REUSED', 'evidenceId 已使用');
    const frozen = deepFreeze(evidence);
    state.evidences.set(evidence.evidenceId, frozen);
    const capability = Object.freeze({});
    CAPABILITIES.set(capability, Object.freeze({ evidenceId: evidence.evidenceId, broker: this }));
    return Object.freeze({ evidenceId: evidence.evidenceId, capability });
  }

  resolve(evidenceIdOrCapability) {
    const state = STATE.get(this);
    if (!state) fail('TRIAL_BROKER_INVALID', 'broker 非法');
    let evidenceId;
    if (typeof evidenceIdOrCapability === 'string') evidenceId = evidenceIdOrCapability;
    else if (evidenceIdOrCapability && typeof evidenceIdOrCapability === 'object') {
      const cap = CAPABILITIES.get(evidenceIdOrCapability);
      if (!cap || cap.broker !== this) fail('TRIAL_BROKER_CAPABILITY_INVALID', 'capability 非法');
      evidenceId = cap.evidenceId;
    } else fail('TRIAL_BROKER_CAPABILITY_INVALID', '需要 evidenceId/capability');
    const evidence = state.evidences.get(evidenceId);
    if (!evidence) fail('TRIAL_BROKER_EVIDENCE_NOT_FOUND', 'evidence 不存在或已被消费');
    // Recorder's resolver is once-use; never retain a historical copy.
    state.evidences.delete(evidenceId);
    state.used.add(evidenceId);
    return evidence;
  }
}

export function createMigrationTrialEvidenceBroker({ migrationService } = {}) {
  return new MigrationTrialEvidenceBroker({ migrationService });
}
