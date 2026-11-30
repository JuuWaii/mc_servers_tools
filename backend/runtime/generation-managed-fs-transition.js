// R94 private FS transition PLANNER from a persisted R93 outer record plus
// observed tree digests. It never renames/starts/recovers. Forward and exact
// precommit rollback sequences are relative manager paths; parser is
// non-authorizing and rejects incompatible phase/DB movement.
import { decodeGenerationBindingRecord } from './generation-binding-record-codec.js';

const SHA_RE = /^[0-9a-f]{64}$/;
const PHASES = new Set(['prepared', 'old_moved', 'new_installed']);
function fail(code, message) { const e = new Error(message); e.code = code; throw e; }
function exact(obj, keys, label) {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) fail('FS_TRANSITION_SCHEMA_INVALID', `${label} 必须是 object`);
  for (const k of Object.keys(obj)) if (!keys.includes(k)) fail('FS_TRANSITION_SCHEMA_INVALID', `${label} 未知字段 ${k}`);
  for (const k of keys) if (!(k in obj)) fail('FS_TRANSITION_SCHEMA_INVALID', `${label} 缺字段 ${k}`);
}
function digest(v, label) {
  if (v === null) return null;
  exact(v, ['contentDigest', 'identityDigest'], label);
  if (!SHA_RE.test(String(v.contentDigest ?? '')) || !SHA_RE.test(String(v.identityDigest ?? ''))) fail('FS_TRANSITION_DIGEST_INVALID', `${label} digest 非法`);
  return v;
}
function same(a, b) { return Boolean(a && b && a.contentDigest === b.contentDigest && a.identityDigest === b.identityDigest); }
function roleDigest(role) { return { contentDigest: role.contentDigest, identityDigest: role.identityDigest }; }
function step(seq, fromRole, toRole, paths, reverse) {
  return Object.freeze({ seq, kind: 'rename', fromRole, toRole, from: paths[fromRole], to: paths[toRole], rollback: Object.freeze({ from: paths[toRole], to: paths[fromRole], reverse }) });
}
function validateObserved(observed) {
  exact(observed, ['phase', 'dbMoved', 'active', 'candidate', 'retained'], 'observed');
  if (!PHASES.has(observed.phase)) fail('FS_TRANSITION_PHASE_INVALID', 'observed.phase 非法');
  if (typeof observed.dbMoved !== 'boolean') fail('FS_TRANSITION_SCHEMA_INVALID', 'dbMoved 必须 boolean');
  return {
    phase: observed.phase, dbMoved: observed.dbMoved,
    active: digest(observed.active, 'observed.active'), candidate: digest(observed.candidate, 'observed.candidate'), retained: digest(observed.retained, 'observed.retained'),
  };
}
function requireDigestMatch(actual, expected, role, phase) {
  if (!same(actual, expected)) fail('FS_TRANSITION_DIGEST_MISMATCH', `${phase} observed ${role} digest 与 persisted record 不一致`);
}
function pathsOf(envelope) {
  return { active: envelope.roles.old.relativePath, candidate: envelope.roles.candidate.relativePath, retained: envelope.roles.retained.relativePath };
}
function inferLayout(envelope, observed) {
  const old = roleDigest(envelope.roles.old);
  const candidate = roleDigest(envelope.roles.candidate);
  if (same(observed.active, old) && same(observed.candidate, candidate) && observed.retained === null) return 'old';
  if (observed.active === null && same(observed.candidate, candidate) && same(observed.retained, old)) return 'old_moved';
  if (same(observed.active, candidate) && observed.candidate === null && same(observed.retained, old)) return 'new_installed';
  fail('FS_TRANSITION_DIGEST_MISMATCH', 'observed digest/layout 与 persisted record 不一致');
}
function forwardSteps(envelope, observed) {
  const p = pathsOf(envelope);
  const layout = inferLayout(envelope, observed);
  if (layout !== 'old') fail('FS_TRANSITION_PHYSICAL_AHEAD_FORWARD_DENIED', 'forward 不得推断 physical-ahead 状态');
  requireDigestMatch(observed.active, roleDigest(envelope.roles.old), 'active', 'prepared');
  requireDigestMatch(observed.candidate, roleDigest(envelope.roles.candidate), 'candidate', 'prepared');
  if (observed.retained !== null) fail('FS_TRANSITION_STATE_INVALID', 'forward 前 retained 必须 absent');
  const s1 = step(1, 'active', 'retained', p, 'undo');
  const s2 = step(2, 'candidate', 'active', p, 'undo');
  return Object.freeze({
    steps: Object.freeze([s1, s2]),
    rollbackSteps: Object.freeze([
      Object.freeze({ seq: -2, kind: 'rename', fromRole: 'active', toRole: 'candidate', from: p.active, to: p.candidate, reason: 'undo_stage_to_active' }),
      Object.freeze({ seq: -1, kind: 'rename', fromRole: 'retained', toRole: 'active', from: p.retained, to: p.active, reason: 'undo_old_to_retained' }),
    ]),
  });
}
const LAYOUT_RANK = { old: 0, old_moved: 1, new_installed: 2 };
const PHASE_RANK = { prepared: 0, old_moved: 1, new_installed: 2 };
function physicalAhead(phase, layout) { return LAYOUT_RANK[layout] - PHASE_RANK[phase]; }
function rollbackOldMoved(envelope, observed) {
  const p = pathsOf(envelope);
  if (observed.active !== null) fail('FS_TRANSITION_STATE_INVALID', 'old_moved rollback active 必须 absent');
  requireDigestMatch(observed.candidate, roleDigest(envelope.roles.candidate), 'candidate', 'old_moved');
  requireDigestMatch(observed.retained, roleDigest(envelope.roles.old), 'retained', 'old_moved');
  const s = step(1, 'retained', 'active', p, 'redo');
  return Object.freeze({
    steps: Object.freeze([s]),
    rollbackSteps: Object.freeze([Object.freeze({ seq: -1, kind: 'rename', fromRole: 'active', toRole: 'retained', from: p.active, to: p.retained, reason: 'redo_old_to_retained' })]),
  });
}
function rollbackNewInstalled(envelope, observed) {
  const p = pathsOf(envelope);
  requireDigestMatch(observed.active, roleDigest(envelope.roles.candidate), 'active', 'new_installed');
  if (observed.candidate !== null) fail('FS_TRANSITION_STATE_INVALID', 'new_installed rollback candidate path 必须 absent');
  requireDigestMatch(observed.retained, roleDigest(envelope.roles.old), 'retained', 'new_installed');
  const s1 = step(1, 'active', 'candidate', p, 'redo');
  const s2 = step(2, 'retained', 'active', p, 'redo');
  return Object.freeze({
    steps: Object.freeze([s1, s2]),
    rollbackSteps: Object.freeze([
      Object.freeze({ seq: -2, kind: 'rename', fromRole: 'active', toRole: 'retained', from: p.active, to: p.retained, reason: 'redo_old_to_retained' }),
      Object.freeze({ seq: -1, kind: 'rename', fromRole: 'candidate', toRole: 'active', from: p.candidate, to: p.active, reason: 'redo_candidate_to_active' }),
    ]),
  });
}

export function planManagedFsTransition({ recordBytes, observed, mode = 'forward', expectedMigrationId = null, expectedIntentSha256 = null, expectedPlan = null } = {}) {
  if (!Buffer.isBuffer(recordBytes) && !(recordBytes instanceof Uint8Array)) fail('FS_TRANSITION_RECORD_REQUIRED', '需要 persisted record canonical bytes');
  if (!['forward', 'rollback'].includes(mode)) fail('FS_TRANSITION_MODE_INVALID', 'mode 仅 forward/rollback');
  let record;
  try { record = decodeGenerationBindingRecord(Buffer.from(recordBytes), { expectedMigrationId, expectedIntentSha256, expectedPlan }); }
  catch (error) { if (error?.code?.startsWith('BINDING_')) throw error; throw error; }
  const obs = validateObserved(observed);
  if (obs.dbMoved !== false) fail('FS_TRANSITION_DB_MOVED', 'precommit planner 只接受 DB 未移动');
  let action; let steps; let rollbackSteps; let layout; let ahead;
  if (mode === 'forward') {
    if (obs.phase !== 'prepared') fail('FS_TRANSITION_PHASE_INVALID', 'forward 只接受 phase=prepared');
    layout = inferLayout(record.envelope, obs);
    ahead = physicalAhead(obs.phase, layout);
    if (ahead !== 0 || layout !== 'old') fail('FS_TRANSITION_PHYSICAL_AHEAD_FORWARD_DENIED', 'forward 不得推断 physical-ahead 状态');
    ({ steps, rollbackSteps } = forwardSteps(record.envelope, obs));
    action = 'switch_forward';
  } else {
    layout = inferLayout(record.envelope, obs);
    ahead = physicalAhead(obs.phase, layout);
    if (ahead !== 0 && ahead !== 1) fail('FS_TRANSITION_PHASE_INVALID', 'rollback 只接受 phase==layout 或 physical-ahead 一步');
    if (layout === 'old_moved') {
      ({ steps, rollbackSteps } = rollbackOldMoved(record.envelope, obs));
      action = 'rollback';
    } else if (layout === 'new_installed') {
      ({ steps, rollbackSteps } = rollbackNewInstalled(record.envelope, obs));
      action = 'rollback';
    } else {
      fail('FS_TRANSITION_PHASE_INVALID', 'rollback 不接受 layout=old');
    }
  }
  return Object.freeze({
    schemaVersion: 1, status: 'managed_fs_transition_plan', action,
    phase: obs.phase, layout, physicalAhead: ahead, steps, rollbackSteps,
    record: Object.freeze({ migrationId: record.migrationId, intentSha256: record.intentSha256, payloadDigest: record.payloadDigest, plan: record.envelope.plan }),
    observed: Object.freeze(obs),
    noWrites: true, noRename: true,
    authorization: false, publicationAuthorized: false, startAuthorized: false, recoveryAuthorized: false,
    note: 'plan only; caller must hold lease and perform exact ordered renames + postchecks',
  });
}
