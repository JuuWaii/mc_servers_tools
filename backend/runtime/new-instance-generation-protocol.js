// Round62 pure protocol classifier for an actual stable-instance generation
// switch. It defines the durable intent / FS rename / SQLite commit ordering and
// classifies already-observed facts into a safe next action. It performs no
// writes, no DB access, no HTTP, no launch, and never authorizes publication by
// itself. Synthetic state matrix only.
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const PHASES = new Set(['prepared', 'old_moved', 'new_installed', 'db_committed', 'cleanup_done']);
const FS = new Set(['old_intact', 'old_moved', 'new_installed', 'new_plus_oldgen', 'new_only_after_cleanup', 'oldgen_only', 'unknown']);
const DB = new Set(['old', 'new_partial', 'new_committed', 'unknown']);
const DECISIONS = new Set(['auto', 'rollback', 'commit']);
function fail(code, message) { const e = new Error(message); e.code = code; throw e; }
function isObj(v) { return v !== null && typeof v === 'object' && !Array.isArray(v); }
function exact(obj, keys, label) {
  if (!isObj(obj)) fail('GENERATION_SCHEMA_INVALID', `${label} 必须是 object`);
  for (const k of Object.keys(obj)) if (!keys.has(k)) fail('GENERATION_SCHEMA_UNKNOWN_FIELD', `${label} 未知字段 ${k}`);
  for (const k of keys) if (!(k in obj)) fail('GENERATION_SCHEMA_MISSING_FIELD', `${label} 缺字段 ${k}`);
}
function uuid(v, label) { if (typeof v !== 'string' || !UUID_RE.test(v)) fail('GENERATION_SCHEMA_INVALID', `${label} UUID 非法`); }
function bool(v, label) { if (typeof v !== 'boolean') fail('GENERATION_SCHEMA_INVALID', `${label} 必须 boolean`); }

export function classifyGenerationSwitch(input) {
  exact(input, new Set(['schemaVersion', 'intent', 'observed', 'decision']), 'input');
  if (input.schemaVersion !== 1) fail('GENERATION_SCHEMA_INVALID', 'schemaVersion 必须 1');
  if (!DECISIONS.has(input.decision)) fail('GENERATION_DECISION_INVALID', 'decision 非法');
  const { intent, observed } = input;
  exact(intent, new Set(['schemaVersion', 'instanceId', 'nonce', 'oldGenerationId', 'newGenerationId', 'oldReceiptId', 'newReceiptId', 'phase', 'durableIntent', 'intentFsync']), 'intent');
  exact(observed, new Set(['fs', 'db', 'oldRootPresent', 'oldGenerationPresent', 'newRootPresent', 'stagingPresent', 'oldReceiptActive', 'newReceiptActive', 'instanceTargetMetadata']), 'observed');
  if (intent.schemaVersion !== 1) fail('GENERATION_SCHEMA_INVALID', 'intent.schemaVersion 必须 1');
  uuid(intent.instanceId, 'intent.instanceId'); uuid(intent.oldGenerationId, 'intent.oldGenerationId'); uuid(intent.newGenerationId, 'intent.newGenerationId');
  uuid(intent.nonce, 'intent.nonce');
  if (typeof intent.oldReceiptId !== 'string' || !intent.oldReceiptId || typeof intent.newReceiptId !== 'string' || !intent.newReceiptId) fail('GENERATION_SCHEMA_INVALID', 'receipt ids 非法');
  const identityFields = [intent.oldGenerationId, intent.newGenerationId, intent.oldReceiptId, intent.newReceiptId, intent.nonce];
  if (new Set(identityFields).size !== identityFields.length) fail('GENERATION_ID_COLLISION', 'generation/receipt/nonce 字段必须 distinct');
  if (!PHASES.has(intent.phase)) fail('GENERATION_SCHEMA_INVALID', 'intent.phase 非法');
  bool(intent.durableIntent, 'intent.durableIntent'); bool(intent.intentFsync, 'intent.intentFsync');
  if (!FS.has(observed.fs)) fail('GENERATION_SCHEMA_INVALID', 'observed.fs 非法');
  if (!DB.has(observed.db)) fail('GENERATION_SCHEMA_INVALID', 'observed.db 非法');
  for (const k of ['oldRootPresent', 'oldGenerationPresent', 'newRootPresent', 'stagingPresent', 'oldReceiptActive', 'newReceiptActive', 'instanceTargetMetadata']) bool(observed[k], `observed.${k}`);

  const fsRanks = { old_intact: 0, old_moved: 1, oldgen_only: 1, new_installed: 2, new_plus_oldgen: 2, new_only_after_cleanup: 4, unknown: -1 };
  const phaseRanks = { prepared: 0, old_moved: 1, new_installed: 2, db_committed: 3, cleanup_done: 4 };
  const fsRank = fsRanks[observed.fs];
  const phaseRank = phaseRanks[intent.phase];
  const actualRank = Math.max(fsRank, observed.db === 'new_committed' ? 3 : -1);
  const base = { schemaVersion: 1, instanceId: intent.instanceId, nonce: intent.nonce, publicationAuthorized: false, action: 'hold', reason: 'GENERATION_STATE_UNKNOWN', safe: false, requiresOperator: true, noWrites: true };

  // Full FS flag consistency for each named stage.
  const fsOk = {
    old_intact: observed.oldRootPresent && !observed.oldGenerationPresent && !observed.newRootPresent && observed.stagingPresent,
    old_moved: !observed.oldRootPresent && observed.oldGenerationPresent && !observed.newRootPresent && observed.stagingPresent,
    oldgen_only: !observed.oldRootPresent && observed.oldGenerationPresent && !observed.newRootPresent && !observed.stagingPresent,
    new_installed: !observed.oldRootPresent && observed.oldGenerationPresent && observed.newRootPresent && !observed.stagingPresent,
    new_plus_oldgen: !observed.oldRootPresent && observed.oldGenerationPresent && observed.newRootPresent && !observed.stagingPresent,
    new_only_after_cleanup: !observed.oldRootPresent && !observed.oldGenerationPresent && observed.newRootPresent && !observed.stagingPresent,
    unknown: false,
  }[observed.fs] === true;
  const receiptOldOk = observed.oldReceiptActive === true && observed.newReceiptActive === false && observed.instanceTargetMetadata === false;
  const receiptNewOk = observed.oldReceiptActive === false && observed.newReceiptActive === true && observed.instanceTargetMetadata === true;
  if (!fsOk || (observed.db === 'old' && !receiptOldOk) || (observed.db === 'new_committed' && !receiptNewOk)) {
    return { ...base, reason: 'FS_OR_RECEIPT_CONSISTENCY_INVALID' };
  }
  // Phase may lag at most one durable observed mutation, but never be ahead.
  if (actualRank < 0 || phaseRank > actualRank || actualRank - phaseRank > 1) {
    return { ...base, reason: 'PHASE_AHEAD_OR_LAG_TOO_LARGE' };
  }
  if (intent.phase === 'cleanup_done' && (observed.oldGenerationPresent || (observed.fs !== 'new_installed' && observed.fs !== 'new_plus_oldgen' && observed.fs !== 'new_only_after_cleanup'))) {
    return { ...base, reason: 'CLEANUP_PHASE_FS_MISMATCH' };
  }

  const candidate = base;

  // Intent itself must be durable before any FS/SQLite mutation; otherwise hold.
  if (!intent.durableIntent || !intent.intentFsync) return { ...candidate, reason: 'INTENT_NOT_DURABLE' };

  // SQLite committed new receipt + target metadata: no rollback of committed data.
  if (observed.db === 'new_committed') {
    if (observed.newReceiptActive && observed.instanceTargetMetadata && observed.newRootPresent && !observed.oldRootPresent) {
      return { ...candidate, action: 'finalize_committed', reason: 'DB_AND_NEW_ROOT_COMMITTED', safe: true, requiresOperator: false };
    }
    return { ...candidate, action: 'hold', reason: 'COMMITTED_BUT_FS_MISMATCH', requiresOperator: true };
  }
  if (observed.db === 'new_partial' || observed.db === 'unknown') return { ...candidate, reason: 'DB_STATE_NOT_PROVABLE' };

  // DB is still old: only rollback/finalize paths are allowed.
  if (observed.fs === 'old_intact') {
    if (!observed.oldRootPresent || !observed.oldReceiptActive || observed.newReceiptActive) return { ...candidate, reason: 'OLD_STATE_MISMATCH' };
    return { ...candidate, action: 'abort', reason: 'FS_OLD_DB_OLD_SAFE_ABORT', safe: true, requiresOperator: false };
  }
  if (observed.fs === 'old_moved' || (observed.fs === 'oldgen_only')) {
    if (!observed.oldGenerationPresent || observed.oldRootPresent) return { ...candidate, reason: 'ROLLBACK_OLDGEN_NOT_PROVABLE' };
    return { ...candidate, action: 'rollback_old', reason: 'FS_OLD_MOVED_DB_OLD', safe: true, requiresOperator: true };
  }
  if (observed.fs === 'new_installed' || observed.fs === 'new_plus_oldgen') {
    if (!observed.newRootPresent || !observed.oldGenerationPresent || !observed.oldReceiptActive || observed.newReceiptActive) {
      return { ...candidate, reason: 'SWITCH_STATE_NOT_PROVABLE' };
    }
    if (input.decision === 'rollback' || input.decision === 'auto') {
      return { ...candidate, action: 'rollback_old', reason: 'FS_NEW_DB_OLD_DEFAULT_ROLLBACK', safe: true, requiresOperator: true };
    }
    if (input.decision === 'commit') {
      // The SQLite commit is still missing; classifier only says it is the chosen
      // direction, never that commit is authorized or performed.
      return { ...candidate, action: 'finalize_commit', reason: 'FS_NEW_DB_OLD_EXPLICIT_COMMIT_DIRECTION', safe: false, requiresOperator: true };
    }
  }
  return { ...candidate, reason: 'GENERATION_STATE_UNKNOWN' };
}
