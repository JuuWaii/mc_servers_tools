// R8 local DSH panel credential slice: mint/redeem CAS, fixed roles, local transport.
// Isolated temp DB only; no app/main wiring, no profile, no external credentials.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';

import { openDatabase } from '../db/database.js';
import { AuditRepository } from '../db/repositories.js';
import { uuidv4, uuidv7 } from '../core/ids.js';
import {
  PANEL_CREDENTIAL_CLASS, PANEL_SCOPES, TTL_DEFAULT_MS, TTL_MAX_MS, CODE_TTL_MS,
  assertLocalTransport, createPanelCredentialService, PanelCredentialError,
} from '../auth/panel-credentials.js';

const MIGRATIONS = fileURLToPath(new URL('../db/migrations/', import.meta.url));
const sha256 = (value) => createHash('sha256').update(String(value), 'utf8').digest('hex');

let dir;
let db;
let clock;
let auditEntries;
let allowed;
let service;

before(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mc001-panel-cred-'));
  db = openDatabase(path.join(dir, 'data', 'test.sqlite'), MIGRATIONS);
  clock = { now: 1_700_000_000_000 };
  auditEntries = [];
  allowed = new Set();
  service = createPanelCredentialService({
    db,
    clock: () => clock.now,
    audit: { append: (entry) => auditEntries.push(entry) },
    isInstanceAllowed: (id) => allowed.has(id),
    limits: { mintMaxPerWindow: 100, redeemMaxPerWindow: 100, redeemMaxFailures: 100 },
  });
});

after(() => {
  try { db.close(); } catch { /* ignore */ }
  fs.rmSync(dir, { recursive: true, force: true });
});

function ids(count = 2) {
  const list = Array.from({ length: count }, () => uuidv4());
  for (const id of list) allowed.add(id);
  return list;
}
const mint = (overrides = {}) => service.mint({ actor: 'local-shell', instanceIds: ids(), hostBinding: 'panel-host-1', ...overrides });

test('migration creates hash-only panel_credential columns', () => {
  const columns = db.prepare('PRAGMA table_info(panel_credential)').all().map((row) => row.name);
  for (const name of ['id', 'credential_class', 'scopes_json', 'instance_ids_json', 'code_hash', 'code_expires_at_ms',
    'host_binding_hash', 'challenge_hash', 'actor', 'session_id', 'token_hash', 'created_at_ms', 'expires_at_ms',
    'used_at_ms', 'revoked_at_ms', 'last_used_at_ms']) assert.ok(columns.includes(name), name);
  assert.ok(!columns.includes('token') && !columns.includes('code'));
});

test('mint returns a one-time code only, default TTL, fixed class/scope', () => {
  const before = clock.now;
  const result = mint();
  assert.match(result.code, /^[0-9a-f]{32}$/);
  assert.equal(result.credentialClass, PANEL_CREDENTIAL_CLASS);
  assert.deepEqual(result.scopes, PANEL_SCOPES);
  assert.equal(result.expiresAtMs, before + TTL_DEFAULT_MS);
  assert.equal(result.codeExpiresAtMs, before + CODE_TTL_MS);
  assert.equal('token' in result, false);
  const row = db.prepare('SELECT * FROM panel_credential WHERE id = ?').get(result.codeId);
  assert.equal(row.code_hash, sha256(result.code));
  assert.equal(row.token_hash, null);
  assert.equal(row.credential_class, 'panel:read');
  assert.ok(!JSON.stringify(row).includes(result.code));
});

test('mint validates instance existence, UUIDs, TTL, required binding and actor', () => {
  assert.throws(() => service.mint({ actor: 'a', instanceIds: [], hostBinding: 'h' }), (e) => e.code === 'BAD_INSTANCE_IDS');
  assert.throws(() => service.mint({ actor: 'a', instanceIds: null, hostBinding: 'h' }), (e) => e.code === 'BAD_INSTANCE_IDS');
  assert.throws(() => service.mint({ actor: 'a', instanceIds: ['not-a-uuid'], hostBinding: 'h' }), (e) => e.code === 'BAD_INSTANCE_IDS');
  const id = uuidv4();
  assert.throws(() => service.mint({ actor: 'a', instanceIds: [id, id.toUpperCase()], hostBinding: 'h' }), (e) => e.code === 'BAD_INSTANCE_IDS');
  assert.throws(() => service.mint({ actor: 'a', instanceIds: ids(), hostBinding: 'h', ttlMs: 59_999 }), (e) => e.code === 'BAD_TTL');
  assert.throws(() => service.mint({ actor: 'a', instanceIds: ids(), hostBinding: 'h', ttlMs: TTL_MAX_MS + 1 }), (e) => e.code === 'BAD_TTL');
  assert.throws(() => service.mint({ actor: 'a', instanceIds: ids(), hostBinding: 'h', ttlMs: 1.5 }), (e) => e.code === 'BAD_TTL');
  assert.throws(() => service.mint({ actor: 'a', instanceIds: ids(), hostBinding: '' }), (e) => e.code === 'BAD_BINDING');
  assert.throws(() => service.mint({ actor: 'a', instanceIds: ids(), hostBinding: 'x'.repeat(129) }), (e) => e.code === 'BAD_BINDING');
  assert.throws(() => service.mint({ actor: '', instanceIds: ids(), hostBinding: 'h' }), (e) => e.code === 'BAD_ACTOR');
  const unknown = uuidv4();
  assert.throws(() => service.mint({ actor: 'a', instanceIds: [unknown], hostBinding: 'h' }), (e) => e.code === 'UNKNOWN_INSTANCE');
});

test('redeem requires binding, validates before hashing, returns bearer once', () => {
  const minted = mint({ hostBinding: 'bind-me' });
  assert.throws(() => service.redeem({ code: minted.code }), (e) => e.code === 'BAD_BINDING');
  assert.throws(() => service.redeem({ code: minted.code, hostBinding: 42 }), (e) => e.code === 'BAD_BINDING');
  assert.throws(() => service.redeem({ code: minted.code, hostBinding: 'x'.repeat(129) }), (e) => e.code === 'BAD_BINDING');
  const redeemed = service.redeem({ code: minted.code, hostBinding: 'bind-me' });
  assert.match(redeemed.token, /^[0-9a-f]{64}$/);
  assert.equal(redeemed.credentialClass, 'panel:read');
  assert.deepEqual(redeemed.scopes, ['panel:read']);
  const row = db.prepare('SELECT * FROM panel_credential WHERE id = ?').get(minted.codeId);
  assert.equal(row.token_hash, sha256(redeemed.token));
  assert.ok(!JSON.stringify(row).includes(redeemed.token));
  assert.throws(() => service.redeem({ code: minted.code, hostBinding: 'bind-me' }), (e) => e.code === 'REDEEM_CONSUMED');
  const verified = service.verifyToken(redeemed.token);
  assert.deepEqual(verified.instanceIds, redeemed.instanceIds);
});

test('concurrent redemption has exactly one winner (CAS)', async () => {
  const minted = mint({ hostBinding: 'bind' });
  const attempts = await Promise.allSettled(Array.from({ length: 8 }, async () => service.redeem({ code: minted.code, hostBinding: 'bind', rateLimitKey: `k-${Math.random()}` })));
  assert.equal(attempts.filter((r) => r.status === 'fulfilled').length, 1);
});

test('host binding and ceremony challenge are enforced', () => {
  const minted = mint({ hostBinding: 'host-1', ceremonyChallenge: 'challenge-1' });
  assert.throws(() => service.redeem({ code: minted.code, hostBinding: 'wrong', ceremonyChallenge: 'challenge-1' }), (e) => e.code === 'BINDING_MISMATCH');
  assert.throws(() => service.redeem({ code: minted.code, hostBinding: 'host-1', ceremonyChallenge: 'wrong' }), (e) => e.code === 'BINDING_MISMATCH');
  assert.throws(() => service.redeem({ code: minted.code, hostBinding: 'host-1' }), (e) => e.code === 'BINDING_MISMATCH');
  const ok = service.redeem({ code: minted.code, hostBinding: 'host-1', ceremonyChallenge: 'challenge-1' });
  assert.equal(ok.token.length, 64);
});

test('code/token expiry, revocation, unknown ids fail closed', () => {
  const expiredCode = mint({ hostBinding: 'b' });
  clock.now += CODE_TTL_MS + 1;
  assert.throws(() => service.redeem({ code: expiredCode.code, hostBinding: 'b' }), (e) => e.code === 'CODE_EXPIRED');

  const live = mint({ hostBinding: 'b', ttlMs: 60_000 });
  const redeemed = service.redeem({ code: live.code, hostBinding: 'b' });
  clock.now += 60_001;
  assert.throws(() => service.verifyToken(redeemed.token), (e) => e.code === 'TOKEN_EXPIRED');
  assert.throws(() => service.verifyToken('f'.repeat(64)), (e) => e.code === 'INVALID_TOKEN');

  const revocable = mint({ hostBinding: 'b' });
  const withToken = service.redeem({ code: revocable.code, hostBinding: 'b' });
  assert.deepEqual(service.revoke({ credentialId: revocable.codeId }), { revoked: true, credentialId: revocable.codeId, reason: 'local-admin' });
  assert.throws(() => service.verifyToken(withToken.token), (e) => e.code === 'REVOKED');
  assert.equal(service.revoke({ credentialId: revocable.codeId }).revoked, false);
  assert.throws(() => service.revoke({ credentialId: uuidv4() }), (e) => e.code === 'UNKNOWN_CREDENTIAL');
});

test('revoke and audit are atomic in the actual SQLite audit repository', () => {
  const live=mint({hostBinding:'audit-atomic'});
  const grant=service.redeem({code:live.code,hostBinding:'audit-atomic'});
  const audit=new AuditRepository(db);
  const audited=createPanelCredentialService({db,audit,isInstanceAllowed:()=>true,clock:()=>clock.now});
  db.exec(`CREATE TEMP TRIGGER deny_panel_revoke_audit BEFORE INSERT ON main.audit_log
    WHEN NEW.action='panel.credential.revoke' BEGIN SELECT RAISE(ABORT, 'test audit denial'); END`);
  try {
    assert.throws(()=>audited.revoke({credentialId:grant.credentialId,actor:'real-admin'}),e=>e.code==='AUDIT_FAILED');
    assert.equal(audited.verifyToken(grant.token).credentialId,grant.credentialId);
    assert.equal(audit.list().filter(x=>x.action==='panel.credential.revoke').length,0);
  } finally { db.exec('DROP TRIGGER deny_panel_revoke_audit'); }
  assert.equal(audited.revoke({credentialId:grant.credentialId,actor:'real-admin'}).revoked,true);
  assert.throws(()=>audited.verifyToken(grant.token),e=>e.code==='REVOKED');
  assert.equal(audited.revoke({credentialId:grant.credentialId}).reason,'already-revoked');
  const recorded=audit.list().filter(x=>x.action==='panel.credential.revoke');
  assert.equal(recorded.length,1);
  assert.equal(recorded[0].actor,'real-admin');
  assert.ok(!JSON.stringify(recorded).includes(grant.token));
});

test('stored roles/instances corruption is denied (fixed roles independent of DB JSON)', () => {
  const first = mint({ hostBinding: 'b' });
  const redeemed = service.redeem({ code: first.code, hostBinding: 'b' });
  db.prepare('UPDATE panel_credential SET scopes_json = ? WHERE id = ?').run('["read"]', redeemed.credentialId);
  assert.throws(() => service.verifyToken(redeemed.token), (e) => e.code === 'CREDENTIAL_CORRUPT');
  db.prepare('UPDATE panel_credential SET scopes_json = ?, instance_ids_json = ? WHERE id = ?').run('["panel:read"]', '[]', redeemed.credentialId);
  assert.throws(() => service.verifyToken(redeemed.token), (e) => e.code === 'CREDENTIAL_CORRUPT');
  db.prepare('UPDATE panel_credential SET instance_ids_json = ?, credential_class = ? WHERE id = ?').run('["not-a-uuid"]', 'panel:read', redeemed.credentialId);
  assert.throws(() => service.verifyToken(redeemed.token), (e) => e.code === 'CREDENTIAL_CORRUPT');
  db.prepare('UPDATE panel_credential SET instance_ids_json = ?, credential_class = ? WHERE id = ?').run(JSON.stringify(ids()), 'read', redeemed.credentialId);
  assert.throws(() => service.verifyToken(redeemed.token), (e) => e.code === 'CREDENTIAL_CORRUPT');
});

test('audit failure fails closed without exposing secrets', () => {
  const failing = createPanelCredentialService({
    db, clock: () => clock.now, isInstanceAllowed: () => true,
    audit: { append: () => { throw new Error('disk full'); } },
  });
  assert.throws(() => failing.mint({ actor: 'a', instanceIds: ids(), hostBinding: 'b' }), (e) => e.code === 'AUDIT_FAILED' && !String(e.message).includes('disk'));
});

test('rate limits are split for mint and redeem and bounded per bucket', () => {
  const limited = createPanelCredentialService({
    db, clock: () => clock.now, isInstanceAllowed: () => true,
    limits: { mintMaxPerWindow: 2, redeemMaxPerWindow: 3, redeemMaxFailures: 2 },
  });
  const first = limited.mint({ actor: 'ratelimit-a', instanceIds: ids(), hostBinding: 'b' });
  limited.mint({ actor: 'ratelimit-a', instanceIds: ids(), hostBinding: 'b' });
  assert.throws(() => limited.mint({ actor: 'ratelimit-a', instanceIds: ids(), hostBinding: 'b' }), (e) => e.code === 'RATE_LIMITED');
  // Separate redeem bucket still works.
  const redeemed = limited.redeem({ code: first.code, hostBinding: 'b', rateLimitKey: 'redeem-key' });
  assert.equal(redeemed.token.length, 64);
  limited.redeem({ code: mint({ hostBinding: 'b' }).code, hostBinding: 'b', rateLimitKey: 'redeem-key' }).token;
});

test('local transport gate distinguishes browser mint from server redeem and rejects proxies', () => {
  const configuredOrigin = 'http://127.0.0.1:31000';
  const mintHeaders = { host: '127.0.0.1:31000', origin: configuredOrigin };
  assert.deepEqual(assertLocalTransport({ operation: 'mint', headers: mintHeaders, remoteEnabled: false, configuredOrigin }), { ok: true, peer: 'configured-loopback-origin' });
  assert.deepEqual(assertLocalTransport({ operation: 'redeem', headers: { host: '127.0.0.1:31000' }, remoteEnabled: false, configuredOrigin }), { ok: true, peer: 'configured-loopback-origin' });
  assert.deepEqual(assertLocalTransport({ operation: 'mint', headers: new Headers(mintHeaders), remoteEnabled: false, configuredOrigin }), { ok: true, peer: 'configured-loopback-origin' });

  assert.throws(() => assertLocalTransport({ operation: 'mint', headers: mintHeaders, remoteEnabled: true, configuredOrigin }), (e) => e.code === 'REMOTE_ENABLED');
  assert.throws(() => assertLocalTransport({ operation: 'mint', headers: mintHeaders, remoteEnabled: false, configuredOrigin: 'http://localhost:31000' }), (e) => e.code === 'NON_LOOPBACK_ORIGIN');
  assert.throws(() => assertLocalTransport({ operation: 'mint', headers: mintHeaders, remoteEnabled: false, configuredOrigin: 'http://[::1]:31000' }), (e) => e.code === 'NON_LOOPBACK_ORIGIN');
  assert.throws(() => assertLocalTransport({ operation: 'mint', headers: { ...mintHeaders, 'x-forwarded-for': '1.2.3.4' }, remoteEnabled: false, configuredOrigin }), (e) => e.code === 'FORWARDED_HEADERS');
  assert.throws(() => assertLocalTransport({ operation: 'mint', headers: { ...mintHeaders, 'X-Forwarded-Custom': 'x' }, remoteEnabled: false, configuredOrigin }), (e) => e.code === 'FORWARDED_HEADERS');
  assert.throws(() => assertLocalTransport({ operation: 'mint', headers: { ...mintHeaders, forwarded: 'for=1.2.3.4' }, remoteEnabled: false, configuredOrigin }), (e) => e.code === 'FORWARDED_HEADERS');
  assert.throws(() => assertLocalTransport({ operation: 'mint', headers: { ...mintHeaders, host: '127.0.0.1:39999' }, remoteEnabled: false, configuredOrigin }), (e) => e.code === 'HOST_REJECTED');
  assert.throws(() => assertLocalTransport({ operation: 'mint', headers: { host: '127.0.0.1:31000' }, remoteEnabled: false, configuredOrigin }), (e) => e.code === 'BROWSER_ORIGIN_REQUIRED');
  assert.throws(() => assertLocalTransport({ operation: 'mint', headers: { ...mintHeaders, origin: 'https://evil.example' }, remoteEnabled: false, configuredOrigin }), (e) => e.code === 'BROWSER_ORIGIN_MISMATCH');
  assert.throws(() => assertLocalTransport({ operation: 'redeem', headers: { ...mintHeaders, origin: configuredOrigin }, remoteEnabled: false, configuredOrigin }), (e) => e.code === 'SERVER_ORIGIN_FORBIDDEN');
  assert.throws(() => assertLocalTransport({ operation: 'mint', headers: { ...mintHeaders, Origin: configuredOrigin }, remoteEnabled: false, configuredOrigin }), (e) => e.code === 'DUPLICATE_HEADER');
  assert.throws(() => assertLocalTransport({ operation: 'mint', headers: { ...mintHeaders, host: '127.0.0.1:31000, 10.0.0.1' }, remoteEnabled: false, configuredOrigin }), (e) => e.code === 'DUPLICATE_HEADER');
});

test('errors never echo bearer/code', () => {
  const minted = mint({ hostBinding: 'b' });
  let error;
  try { service.redeem({ code: '0'.repeat(32), hostBinding: 'b' }); } catch (thrown) { error = thrown; }
  assert.ok(error instanceof PanelCredentialError);
  assert.equal(error.code, 'INVALID_CODE');
  assert.ok(!error.message.includes('0'.repeat(32)));
  assert.equal('token' in minted, false);
});
