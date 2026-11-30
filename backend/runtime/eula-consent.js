// Instance-bound EULA proof shared by the local CLI, native desktop and startup gate.
import { createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { ERRORS } from '../core/errors.js';
import { uuidv7 } from '../core/ids.js';

export const EULA_URL = 'https://www.minecraft.net/en-us/eula';
const EULA_MAX_BYTES = 1024 * 1024;
export const CONSENT_PHRASE = 'I CONSENT TO THE MINECRAFT EULA';
const NONCE_TTL_MS = 15 * 60 * 1000;

function sha256Hex(buf) {
  return createHash('sha256').update(buf).digest('hex');
}

export function armConsent(db, instanceId, { by = 'user', ttlMs = NONCE_TTL_MS } = {}) {
  const now = Date.now();
  const nonce = randomBytes(32).toString('hex');
  db.prepare(`INSERT INTO instance_eula_nonce (id, instance_id, nonce_hash, created_at_ms, expires_at_ms)
    VALUES (?,?,?,?,?)`).run(uuidv7(now), instanceId, sha256Hex(nonce), now, now + ttlMs);
  return { nonce, phrase: CONSENT_PHRASE, expiresAtMs: now + ttlMs, by };
}

export function initializeEulaFile(rootDir) {
  const fd = fs.openSync(path.join(rootDir, 'eula.txt'), 'wx', 0o600);
  try {
    fs.writeFileSync(fd, 'eula=false\n');
    fs.fsyncSync(fd);
  } finally { fs.closeSync(fd); }
}

function readBoundedNoFollow(eulaPath, { allowMissing = false } = {}) {
  let fd;
  try {
    fd = fs.openSync(eulaPath, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
    const st = fs.fstatSync(fd);
    if (!st.isFile() || st.nlink !== 1 || st.size > EULA_MAX_BYTES) throw ERRORS.EULA_REQUIRED();
    const raw = Buffer.alloc(st.size);
    let offset = 0;
    while (offset < raw.length) {
      const count = fs.readSync(fd, raw, offset, raw.length - offset, offset);
      if (count === 0) throw ERRORS.EULA_REQUIRED();
      offset += count;
    }
    const after = fs.fstatSync(fd);
    if (after.size !== st.size || after.mtimeMs !== st.mtimeMs || after.ctimeMs !== st.ctimeMs) throw ERRORS.EULA_REQUIRED();
    return raw;
  } catch (error) {
    if (error.code === 'ENOENT' && fd === undefined && allowMissing) return null;
    throw ERRORS.EULA_REQUIRED();
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

// Identify one unambiguous literal Java property and retain its position for
// the desktop write. Escaped keys, line continuations and duplicates fail closed.
function parseEula(raw) {
  if (raw.includes(0)) throw ERRORS.EULA_REQUIRED();
  const lines = raw.toString('utf8').split(/(\r\n|\n|\r)/);
  let index = -1;
  let value = null;
  for (let i = 0; i < lines.length; i += 2) {
    const physical = lines[i];
    if (/(^|[^\\])(\\\\)*\\$/.test(physical)) throw ERRORS.EULA_REQUIRED();
    const body = physical.replace(/^\s+/, '');
    if (!body || body.startsWith('#') || body.startsWith('!')) continue;
    const separator = body.search(/[=: \t\f]/);
    const rawKey = separator < 0 ? body : body.slice(0, separator);
    if (rawKey.includes('\\')) throw ERRORS.EULA_REQUIRED();
    if (rawKey !== 'eula') continue;
    if (index !== -1) throw ERRORS.EULA_REQUIRED();
    index = i;
    value = (separator < 0 ? '' : body.slice(separator).replace(/^[ \t\f]*[=:]?[ \t\f]*/, '')).trim().toLowerCase();
  }
  if (!['true', 'false'].includes(value)) throw ERRORS.EULA_REQUIRED();
  return { lines, index, value };
}

function proof(raw) {
  return { fileSha256: sha256Hex(raw), contentSha256: sha256Hex(Buffer.from('eula=true')) };
}

function assertUserEulaFile(eulaPath) {
  const raw = readBoundedNoFollow(eulaPath);
  if (parseEula(raw).value !== 'true') throw ERRORS.EULA_REQUIRED();
  return proof(raw);
}

export function readEditableEula(eulaPath) {
  const raw = readBoundedNoFollow(eulaPath, { allowMissing: true });
  if (raw === null) return { digest: null, text: 'eula=true\n' };
  if (!Buffer.from(raw.toString('utf8')).equals(raw)) throw ERRORS.EULA_REQUIRED();
  const { lines, index } = parseEula(raw);
  lines[index] = 'eula=true';
  return { digest: sha256Hex(raw), text: lines.join('') };
}

function inTransaction(db, run) {
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = run();
    db.exec('COMMIT');
    return result;
  } catch (error) {
    try { db.exec('ROLLBACK'); } catch { /* Preserve the initiating failure. */ }
    throw error;
  }
}

function insertConsent(db, instanceId, { nonce, by, eula, now }) {
  const nonceHash = sha256Hex(nonce);
  const consumed = db.prepare(`UPDATE instance_eula_nonce SET consumed_at_ms = ?
    WHERE instance_id = ? AND nonce_hash = ? AND consumed_at_ms IS NULL AND expires_at_ms > ?`).run(now, instanceId, nonceHash, now);
  if (consumed.changes !== 1) throw ERRORS.EULA_REQUIRED();
  const row = db.prepare('SELECT id FROM instance_eula_nonce WHERE instance_id = ? AND nonce_hash = ?').get(instanceId, nonceHash);
  const consentId = uuidv7(now);
  db.prepare(`INSERT INTO instance_eula_consent
    (id, instance_id, eula_file_sha256, eula_content_sha256, nonce_id, recorded_at_ms, recorded_by, source, revoked_at_ms)
    VALUES (?,?,?,?,?,?,?,?,NULL)`).run(
    consentId, instanceId, eula.fileSha256, eula.contentSha256, row.id, now, String(by).slice(0, 120), 'user-explicit',
  );
  return { consentId, eulaFileSha256: eula.fileSha256, eulaContentSha256: eula.contentSha256, recordedAtMs: now, by };
}

export function recordDesktopConsent(db, instanceId, { eulaPath, editable, by, onRecorded }) {
  // Unique bytes prevent a disk publication without a SQLite commit from
  // accidentally making a historical consent row valid again.
  const separator = /[\r\n]$/.test(editable.text) ? '' : '\n';
  const bytes = Buffer.from(`${editable.text}${separator}# MC-001 consent ${randomBytes(16).toString('hex')}\n`);
  if (bytes.length > EULA_MAX_BYTES) throw ERRORS.EULA_REQUIRED();
  const tmp = path.join(path.dirname(eulaPath), `.eula-${randomBytes(16).toString('hex')}.tmp`);
  let owned = false;
  let fd;
  try {
    fd = fs.openSync(tmp, 'wx', 0o600);
    owned = true;
    fs.writeFileSync(fd, bytes);
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = undefined;
    return inTransaction(db, () => {
      const { nonce } = armConsent(db, instanceId, { by });
      const result = insertConsent(db, instanceId, { nonce, by, eula: proof(bytes), now: Date.now() });
      onRecorded(result);
      fs.renameSync(tmp, eulaPath);
      // Publishers use the same lock as start/config. A crash after rename
      // but before commit leaves an unmatched hash and a retryable prompt.
      const parent = fs.openSync(path.dirname(eulaPath), fs.constants.O_RDONLY | fs.constants.O_DIRECTORY);
      try { fs.fsyncSync(parent); } finally { fs.closeSync(parent); }
      return result;
    });
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
    if (owned) {
      try { fs.unlinkSync(tmp); } catch (error) { if (error.code !== 'ENOENT') throw error; }
    }
  }
}

export function recordConsent(db, instanceId, { nonce, confirmation, by = 'user', eulaPath }) {
  if (typeof nonce !== 'string' || nonce.length < 32) throw ERRORS.EULA_REQUIRED();
  if (typeof confirmation !== 'string' || confirmation.trim().toUpperCase() !== CONSENT_PHRASE) {
    throw ERRORS.EULA_REQUIRED();
  }
  const instance = db.prepare('SELECT root_dir FROM instance WHERE id = ? AND deleted_at_ms IS NULL').get(instanceId);
  if (!instance || !instance.root_dir) throw ERRORS.EULA_REQUIRED();
  const expectedEula = path.resolve(instance.root_dir, 'eula.txt');
  if (path.resolve(eulaPath) !== expectedEula) throw ERRORS.EULA_REQUIRED();
  const now = Date.now();
  const eula = assertUserEulaFile(eulaPath);
  return inTransaction(db, () => insertConsent(db, instanceId, { nonce, by, eula, now }));
}

export function verifyActiveConsent(db, instanceId, eulaPath, { requireStable = true } = {}) {
  const instance = db.prepare('SELECT root_dir FROM instance WHERE id = ? AND deleted_at_ms IS NULL').get(instanceId);
  if (!instance || path.resolve(eulaPath) !== path.resolve(instance.root_dir, 'eula.txt')) throw ERRORS.EULA_REQUIRED();
  const row = db.prepare(`SELECT id, eula_file_sha256, eula_content_sha256, recorded_at_ms, recorded_by
    FROM instance_eula_consent WHERE instance_id = ? AND revoked_at_ms IS NULL
    ORDER BY recorded_at_ms DESC, rowid DESC LIMIT 1`).get(instanceId);
  if (!row) throw ERRORS.EULA_REQUIRED();
  const eula = assertUserEulaFile(eulaPath);
  if (requireStable && eula.fileSha256 !== row.eula_file_sha256) throw ERRORS.EULA_REQUIRED();
  return {
    consentId: row.id,
    eulaFileSha256: row.eula_file_sha256,
    eulaContentSha256: row.eula_content_sha256,
    recordedAtMs: row.recorded_at_ms,
    recordedBy: row.recorded_by,
  };
}

export function consentStatus(db, instanceId) {
  return db.prepare(`SELECT id, recorded_at_ms, recorded_by, revoked_at_ms, eula_file_sha256
    FROM instance_eula_consent WHERE instance_id = ? ORDER BY recorded_at_ms DESC`).all(instanceId);
}
