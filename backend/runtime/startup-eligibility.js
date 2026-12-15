// Cheap read-only startup eligibility projection (task43). This is a candidate
// state, never a start guarantee; it checks the bounded EULA proof without exposing it, and does not hash jars, bind
// ports, spawn processes, or expose filesystem/Java paths.
import { createHash } from 'node:crypto';
import { classifyMigrationIntegrity } from './migration-integrity.js';
import { evaluateGenerationStartupGate } from './generation-startup-gate.js';
import { MANAGED_LOADER_MANIFEST, installedLoaderSpec, validCoreReceiptPath } from './managed-loader-spec.js';
import fs from 'node:fs';
import path from 'node:path';
import { javaRebindIssue } from './java.js';
import { verifyActiveConsent } from './eula-consent.js';
import { restoreStartBlock } from '../storage/restore-recovery.js';

const SOURCE_TO_CORE = {
  mojang: 'vanilla', paper: 'paper', folia: 'folia', purpur: 'purpur',
  fabric: 'fabric', forge: 'forge', neoforge: 'neoforge',
};

function check(code, ok, reasonCode = null) {
  return { code, ok, reasonCode: ok ? null : reasonCode };
}

function fingerprint(receipt) {
  const canonical = [receipt.id, receipt.provider, receipt.gameVersion, receipt.artifactSha256, receipt.artifactSize].join('\u0000');
  return `sha256:${createHash('sha256').update(canonical).digest('hex')}`;
}

export async function buildStartupEligibility({ db, instances, bindings, coreReceipts, instanceId, dataDir = null, now = Date.now() }) {
  const instance = instances.get(instanceId);
  if (!instance || instance.deletedAtMs) throw Object.assign(new Error('instance not found'), { code: 'INSTANCE_NOT_FOUND' });
  const checks = [];

  const stopped = ['stopped', 'crashed'].includes(instance.state);
  checks.push(check('INSTANCE_STOPPED', stopped, stopped ? null : 'INSTANCE_RUNNING'));
  const restore = restoreStartBlock(db, instanceId);
  checks.push(check('STORAGE_RESTORE_CLEAR', !restore, restore?.reason ?? null));

  const binding = bindings?.activeForInstance?.(instanceId) ?? null;
  const javaIssue = javaRebindIssue(binding);
  checks.push(check('JAVA_BINDING_READY', Boolean(binding && !javaIssue), javaIssue?.code ?? 'JAVA_BINDING_REQUIRED'));

  let consentPresent = false;
  try {
    verifyActiveConsent(db, instanceId, path.join(instance.rootDir, 'eula.txt'));
    consentPresent = true;
  } catch { /* The same proof gates actual launch. */ }
  checks.push(check('EULA_CONSENT_PRESENT', consentPresent, consentPresent ? null : 'EULA_REQUIRED'));

  // Component journal is manager-owned, read-only diagnostics; missing/old
  // no-journal dataDir stays compatible. Never expose paths or journal detail.
  let componentOk = true;
  let componentReason = null;
  if (typeof dataDir !== 'string' || !dataDir) {
    // No guessed instance-root-derived directory: the caller must pass manager
    // dataDir or we explicitly report the source unavailable.
    componentOk = false;
    componentReason = 'COMPONENT_JOURNAL_SOURCE_UNAVAILABLE';
  } else {
    try {
      const { assertComponentJournalClear } = await import('../components/crash-journal.mjs');
      await assertComponentJournalClear({ dataDir, instanceId });
    } catch (error) {
    componentOk = false;
    componentReason = error?.code === 'COMPONENT_JOURNAL_INCOMPLETE'
      ? 'COMPONENT_JOURNAL_INCOMPLETE'
      : (error?.code === 'COMPONENT_JOURNAL_UNSAFE' || error?.code === 'COMPONENT_JOURNAL_AMBIGUOUS')
        ? 'COMPONENT_JOURNAL_UNSAFE'
        : 'COMPONENT_JOURNAL_UNAVAILABLE';
    }
  }
  checks.push(check('COMPONENT_JOURNAL_CLEAR', componentOk, componentOk ? null : componentReason));

  // Managed generation journal is the same fixed folder as ProcessManager start.
  // Read-only projection; missing folder keeps historical instances compatible.
  let generationOk = true;
  let generationReason = null;
  let generationState = { classification: 'unavailable', gate: { status: 'blocked', reason: 'GENERATION_GATE_SOURCE_UNAVAILABLE', phase: null, db: null } };
  if (typeof dataDir !== 'string' || !dataDir) {
    generationOk = false; generationReason = 'GENERATION_GATE_SOURCE_UNAVAILABLE';
  } else {
    try {
      const generationRoot = path.join(fs.realpathSync(dataDir), 'generation-journal');
      const gate = await evaluateGenerationStartupGate({ db, instanceId, journalRoot: generationRoot });
      const publicCode = (s) => typeof s === 'string' && /^[A-Za-z][A-Za-z0-9_]{0,63}$/.test(s) ? s : null;
      const reason = publicCode(gate.reason) ?? 'GENERATION_GATE_UNAVAILABLE';
      generationOk = gate.status === 'allow' && (reason === 'NO_INTENT' || reason === 'NO_JOURNAL_ROOT');
      if (!generationOk) generationReason = reason;
      generationState = {
        classification: generationOk ? 'clear'
          : reason === 'FINALIZED_UNPROVEN' ? 'completed_but_unproven'
            : reason === 'PENDING_GENERATION' || reason === 'PENDING_NO_DB_MIGRATION' ? 'pending_generation' : 'blocked_generation',
        gate: { status: generationOk ? 'allow' : 'blocked', reason, phase: publicCode(gate.phase), db: publicCode(gate.db) },
      };
    } catch {
      generationOk = false; generationReason = 'GENERATION_GATE_UNAVAILABLE';
      generationState.gate.reason = generationReason;
    }
  }
  checks.push(check('GENERATION_NOT_PENDING', generationOk, generationOk ? null : generationReason));

  const receipt = coreReceipts?.getActive?.(instanceId) ?? null;
  let receiptOk = false;
  let loaderSpec = null;
  if (receipt) {
    receiptOk = SOURCE_TO_CORE[receipt.provider] === instance.core
      && receipt.gameVersion === instance.mcVersion
      && validCoreReceiptPath(receipt.provider, receipt.artifactPathRelative)
      && /^[0-9a-f]{64}$/i.test(receipt.artifactSha256)
      && Number.isInteger(receipt.artifactSize) && receipt.artifactSize > 0;
    if (receiptOk && receipt.artifactPathRelative === MANAGED_LOADER_MANIFEST) {
      loaderSpec = installedLoaderSpec(instance, receipt);
      receiptOk = Boolean(loaderSpec);
    }
  }
  checks.push(check('CORE_RECEIPT_PRESENT', receiptOk, receiptOk ? null : (receipt ? 'CORE_RECEIPT_PAIR_INCONSISTENT' : 'CORE_RECEIPT_REQUIRED')));
  if (loaderSpec) {
    const javaMajor = binding ? db.prepare("SELECT major FROM runtime_java WHERE id=? AND state='active' AND verified_at_ms>0").get(binding.runtimeId)?.major : null;
    const matches = javaMajor === loaderSpec.javaMajor;
    checks.push(check('JAVA_LOADER_COMPATIBLE', matches, matches ? null : 'JAVA_VERSION_MAJOR_MISMATCH'));
  }

  let migrationOk = true;
  let migrationReason = null;
  try {
    const integrity = classifyMigrationIntegrity(db, instanceId);
    migrationOk = integrity.startAllowed;
    migrationReason = integrity.reasonCode;
  } catch { migrationOk = false; migrationReason = 'MIGRATION_RECOVERY_REQUIRED'; }
  checks.push(check('MIGRATION_NOT_ACTIVE', migrationOk, migrationOk ? null : migrationReason));

  const portOk = Number.isInteger(instance.port) && instance.port >= 1 && instance.port <= 65535;
  checks.push(check('PORT_CONFIGURED', portOk, portOk ? null : 'CONFLICT'));

  return {
    schemaVersion: 1,
    instanceId,
    checkedAtMs: now,
    eligibility: checks.every((c) => c.ok) ? 'ready' : 'blocked',
    notGuarantee: true,
    checks,
    generation: {
      ...generationState,
      noWrites: true,
      startAuthorized: false,
      publicationAuthorized: false,
      automaticRecovery: false,
      pathDisclosure: false,
      note: 'whole-tree generation journal only; not migration JAR trial and not start authority',
    },
    receipt: receiptOk ? {
      id: receipt.id,
      provider: receipt.provider,
      gameVersion: receipt.gameVersion,
      artifactSha256: receipt.artifactSha256,
      artifactSize: receipt.artifactSize,
      fingerprint: fingerprint(receipt),
    } : null,
    artifactBytesVerified: false,
    limits: {
      bytesChecked: 0,
      fullReverify: 'start-or-explicit-preflight-only',
      note: 'ready is a candidate state, not an actual start guarantee',
    },
  };
}
