// Loopback session tokens. M1 only: one local admin session; remote pairing is
// explicitly unimplemented (docs/API.md). Tokens are compared in constant time.
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export const ALL_SCOPES = Object.freeze(['read', 'operate', 'admin']);

export function permitsMaintenance(session, instanceId) {
  return Array.isArray(session?.scopes) && session.scopes.includes('read') && session.scopes.includes('operate')
    && (session.instanceIds === null || (Array.isArray(session.instanceIds) && session.instanceIds.includes(instanceId)));
}

export function generateToken() {
  return randomBytes(32).toString('hex');
}

function digest(value) {
  return createHash('sha256').update(value, 'utf8').digest();
}

/**
 * Accepts a single admin token (M1 local shell) or an array of
 * {token, actor, scopes?, instanceIds?} for scoped sessions (tests / future
 * pairing). instanceIds = null means all instances.
 */
export function createTokenStore(input) {
  const defs = typeof input === 'string' ? [{ token: input }] : input;
  if (!Array.isArray(defs) || defs.length === 0) throw new Error('token store needs at least one session');
  const sessions = defs.map((def, index) => {
    if (typeof def?.token !== 'string' || def.token.length < 32) {
      throw new Error(`session #${index} token must be at least 32 chars`);
    }
    return {
      digest: digest(def.token),
      session: {
        actor: def.actor ?? (index === 0 ? 'local-shell' : `session-${index}`),
        scopes: def.scopes ? [...def.scopes] : [...ALL_SCOPES],
        instanceIds: Array.isArray(def.instanceIds) ? [...def.instanceIds] : null,
      },
    };
  });

  return {
    /** @returns {{actor: string, scopes: string[], instanceIds: string[] | null} | null} */
    verify(headerValue) {
      if (typeof headerValue !== 'string' || !headerValue.startsWith('Bearer ')) return null;
      const presented = digest(headerValue.slice('Bearer '.length).trim());
      for (const entry of sessions) {
        if (timingSafeEqual(presented, entry.digest)) return { ...entry.session, scopes: [...entry.session.scopes] };
      }
      return null;
    },
    canMaintain(sessionId, instanceId) {
      const local = sessions.find(entry => 'sid_' + entry.digest.toString('hex').slice(0, 32) === sessionId);
      return permitsMaintenance(local?.session, instanceId);
    },
    hasScope(session, scope) {
      return session.scopes.includes(scope);
    },
  };
}

/** Persist the token with 0600; returns the path. */
export function writeTokenFile(file, token) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  fs.writeFileSync(file, token + '\n', { mode: 0o600 });
  fs.chmodSync(file, 0o600);
  return file;
}

export function readTokenFile(file) {
  try {
    const token = fs.readFileSync(file, 'utf8').trim();
    return token.length >= 32 ? token : null;
  } catch {
    return null;
  }
}
