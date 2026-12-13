// Remote pairing + short-lived revocable sessions (R6). The static local token
// from auth/token.js still works; remote sessions are stored as token hashes.
import crypto from 'node:crypto';
import { randomBytes } from 'node:crypto';
import { ERRORS } from '../core/errors.js';
import { uuidv7 } from '../core/ids.js';
import { createTokenStore, permitsMaintenance } from './token.js';

const hashToken = (token) => crypto.createHash('sha256').update(token).digest('hex');

export class SessionStore {
  constructor({ db, staticToken }) {
    this.db = db;
    this.staticStore = staticToken ? createTokenStore(staticToken) : null;
    this.codes = new Map();
  }

  verify(header) {
    if (typeof header !== 'string' || !header.startsWith('Bearer ')) return null;
    const token = header.slice('Bearer '.length).trim();
    const staticSession = this.staticStore?.verify(header);
    if (staticSession) {
      // Stable, non-reversible session id for the local static token (never the
      // raw token). AI routes require sessionId to bind consent to one session.
      return {
        ...staticSession,
        sessionId: `sid_${hashToken(token).slice(0, 32)}`,
        clientName: 'static-local',
        expiresAtMs: null,
      };
    }
    const row = this.db.prepare('SELECT * FROM auth_session WHERE token_hash = ?').get(hashToken(token));
    if (!row) return null;
    if (row.revoked_at_ms != null) return null;
    if (row.expires_at_ms <= Date.now()) return null;
    return {
      actor: row.actor,
      scopes: JSON.parse(row.scopes_json),
      instanceIds: row.instance_ids_json ? JSON.parse(row.instance_ids_json) : null,
      sessionId: row.id,
      clientName: row.client_name,
      expiresAtMs: row.expires_at_ms,
    };
  }

  // Recheck a previously authenticated grant. Never issue a new session or
  // accept a session ID as an HTTP credential.
  canMaintain(sessionId, instanceId) {
    if (sessionId.startsWith('sid_')) return this.staticStore?.canMaintain(sessionId, instanceId) === true;
    const row = this.db.prepare(`SELECT scopes_json, instance_ids_json FROM auth_session
      WHERE id=? AND revoked_at_ms IS NULL AND expires_at_ms>?`).get(sessionId, Date.now());
    return Boolean(row && permitsMaintenance({
      scopes: JSON.parse(row.scopes_json),
      instanceIds: row.instance_ids_json === null ? null : JSON.parse(row.instance_ids_json),
    }, instanceId));
  }

  hasScope(session, scope) {
    return session.scopes.includes(scope);
  }

  createPairingCode(body = {}, { actor = 'local-shell' } = {}) {
    const { scopes = ['read'], instanceIds = null, ttlMs = 5 * 60 * 1000 } = body ?? {};
    const code = randomBytes(6).toString('hex').toUpperCase();
    this.codes.set(code, { scopes, instanceIds, actor, expiresAtMs: Date.now() + ttlMs });
    return { code, expiresAtMs: Date.now() + ttlMs };
  }

  redeemPairingCode(body = {}) {
    return this.redeem({ code: body.code, clientName: body.clientName });
  }

  revokeSession(sessionId) {
    return this.revoke(sessionId);
  }

  listSessions() {
    return this.list();
  }

  redeem({ code, clientName }) {
    if (typeof code !== 'string' || code.length === 0) throw ERRORS.BAD_REQUEST('code 必填');
    const entry = this.codes.get(code.toUpperCase());
    if (!entry || entry.expiresAtMs <= Date.now()) {
      this.codes.delete(code.toUpperCase());
      throw ERRORS.UNAUTHORIZED('配对码无效或已过期');
    }
    this.codes.delete(code.toUpperCase()); // one-time
    const token = randomBytes(32).toString('hex');
    const now = Date.now();
    const ttl = 12 * 60 * 60 * 1000;
    const session = {
      id: uuidv7(now),
      token,
      actor: entry.actor,
      clientName: typeof clientName === 'string' ? clientName.slice(0, 120) : null,
      scopes: entry.scopes,
      instanceIds: entry.instanceIds,
      createdAtMs: now,
      expiresAtMs: now + ttl,
    };
    this.db
      .prepare(`INSERT INTO auth_session (id, token_hash, actor, client_name, scopes_json, instance_ids_json, created_at_ms, expires_at_ms)
        VALUES (?,?,?,?,?,?,?,?)`)
      .run(session.id, hashToken(token), session.actor, session.clientName, JSON.stringify(session.scopes),
        session.instanceIds ? JSON.stringify(session.instanceIds) : null, session.createdAtMs, session.expiresAtMs);
    return { token, expiresAtMs: session.expiresAtMs, scopes: session.scopes, instanceIds: session.instanceIds, sessionId: session.id };
  }

  revoke(sessionId) {
    const row = this.db.prepare('SELECT id FROM auth_session WHERE id = ?').get(sessionId);
    if (!row) throw ERRORS.NOT_FOUND('会话不存在');
    this.db.prepare('UPDATE auth_session SET revoked_at_ms = ? WHERE id = ?').run(Date.now(), sessionId);
    return { revoked: true, sessionId };
  }

  list() {
    return this.db.prepare(`SELECT id, actor, client_name, scopes_json, instance_ids_json, created_at_ms, expires_at_ms, revoked_at_ms
      FROM auth_session ORDER BY created_at_ms DESC`).all().map((r) => ({
      id: r.id,
      actor: r.actor,
      clientName: r.client_name,
      scopes: JSON.parse(r.scopes_json),
      instanceIds: r.instance_ids_json ? JSON.parse(r.instance_ids_json) : null,
      createdAtMs: r.created_at_ms,
      expiresAtMs: r.expires_at_ms,
      revokedAtMs: r.revoked_at_ms,
    }));
  }
}
