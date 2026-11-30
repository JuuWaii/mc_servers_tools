import fs from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { ERRORS } from '../core/errors.js';
import { readEditableEula, recordDesktopConsent, verifyActiveConsent } from './eula-consent.js';

const PROMPT_TTL_MS = 5 * 60_000;
const MAX_PROMPTS = 32;
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function createDesktopEulaConsent({ db, instances, locks, audit, tokenStore, dataDir, isClosing }) {
  const pending = new Map();

  function target(instanceId) {
    const instance = instances.get(instanceId);
    if (!instance || instance.deletedAtMs !== null) throw ERRORS.INSTANCE_NOT_FOUND();
    const root = path.join(fs.realpathSync(dataDir), 'instances', instanceId);
    const original = fs.lstatSync(instance.rootDir);
    if (!original.isDirectory() || fs.realpathSync(instance.rootDir) !== root) throw ERRORS.EULA_REQUIRED();
    return { instance, identity: `${original.dev}:${original.ino}`, eulaPath: path.join(instance.rootDir, 'eula.txt') };
  }

  function assertEditable(instance) {
    const { id, state } = instance;
    if (!['stopped', 'crashed'].includes(state) || db.prepare('SELECT 1 FROM instance_process WHERE instance_id=?').get(id)
        || db.prepare("SELECT 1 FROM instance_migration WHERE instance_id=? AND state IN ('prepared','switched')").get(id)) {
      throw ERRORS.CONFLICT('实例需要处于停服且无迁移的状态', { code: 'EULA_INSTANCE_BUSY' });
    }
  }

  function activeConsent(instanceId, eulaPath) {
    try { return verifyActiveConsent(db, instanceId, eulaPath); }
    catch (error) {
      if (error.code !== 'EULA_REQUIRED') throw error;
      return null;
    }
  }

  return async function eulaRequest(input) {
    if (isClosing()) return { ok: false, reason: 'DAEMON_CLOSING' };
    const { action, instanceId, sessionToken, challenge } = input;
    if (typeof instanceId !== 'string' || !uuid.test(instanceId) || typeof sessionToken !== 'string') {
      return { ok: false, reason: 'FORBIDDEN' };
    }
    const session = tokenStore.verify(`Bearer ${sessionToken}`);
    if (!session?.sessionId?.startsWith('sid_') || session.clientName !== 'static-local'
        || !session.scopes.includes('operate') || (session.instanceIds !== null && !session.instanceIds?.includes(instanceId))) {
      return { ok: false, reason: 'FORBIDDEN' };
    }

    if (action === 'eula.prepare') {
      const current = target(instanceId);
      const active = activeConsent(instanceId, current.eulaPath);
      if (active) return { ok: true, instanceId, state: 'accepted', consentId: active.consentId };
      assertEditable(current.instance);
      const digest = readEditableEula(current.eulaPath).digest;
      const now = Date.now();
      for (const [key, item] of pending) if (item.expires <= now) pending.delete(key);
      if (pending.size >= MAX_PROMPTS) pending.delete(pending.keys().next().value);
      const proof = randomBytes(32).toString('hex');
      const { name } = current.instance;
      pending.set(proof, { instanceId, sessionId: session.sessionId, name, identity: current.identity, digest, expires: now + PROMPT_TTL_MS });
      return { ok: true, instanceId, state: 'confirm', name: name.replace(/[\p{Cc}\p{Cf}]/gu, ' '), challenge: proof };
    }

    const prompt = pending.get(challenge);
    if (!prompt || prompt.expires <= Date.now() || prompt.instanceId !== instanceId || prompt.sessionId !== session.sessionId) {
      return { ok: false, reason: 'EULA_CONFIRMATION_EXPIRED' };
    }
    pending.delete(challenge);
    if (action === 'eula.cancel') return { ok: true, instanceId, state: 'cancelled' };

    return locks.withLock(instanceId, { purpose: 'config-write', operationId: 'desktop-eula' }, () => {
      if (isClosing()) return { ok: false, reason: 'DAEMON_CLOSING' };
      const current = target(instanceId);
      if (current.identity !== prompt.identity || current.instance.name !== prompt.name) {
        return { ok: false, reason: 'EULA_CHANGED' };
      }
      const active = activeConsent(instanceId, current.eulaPath);
      if (active) return { ok: true, instanceId, state: 'accepted', consentId: active.consentId };
      assertEditable(current.instance);
      const editable = readEditableEula(current.eulaPath);
      if (editable.digest !== prompt.digest) return { ok: false, reason: 'EULA_CHANGED' };
      const result = recordDesktopConsent(db, instanceId, {
        eulaPath: current.eulaPath,
        editable,
        by: session.actor,
        onRecorded: ({ consentId, eulaFileSha256 }) => audit.append({
          instanceId, actor: session.actor, action: 'instance.eula.consent',
          detail: { channel: 'macos-desktop', consentId, eulaFileSha256 }, requestId: null,
        }),
      });
      return { ok: true, instanceId, state: 'accepted', consentId: result.consentId };
    });
  };
}
