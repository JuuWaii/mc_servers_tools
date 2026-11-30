import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { openDatabase } from '../db/database.js';
import { AuditRepository } from '../db/repositories.js';
import { EventBus } from '../server/events.js';
import { OperationService } from '../runtime/operations.js';

const MIGRATIONS = fileURLToPath(new URL('../db/migrations/', import.meta.url));
const U = '01a00000-0000-7000-8000-0000000000a1';
function temp() { return fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'mc001-r84-ops-'))); }
function setup() {
  const dir = temp(); const dbPath = path.join(dir, 'data/mc001.sqlite'); const db = openDatabase(dbPath, MIGRATIONS);
  const bus = new EventBus({ bufferSize: 100 }); const audit = new AuditRepository(db);
  const svc = new OperationService({ db, bus, audit });
  return { dir, dbPath, db, bus, audit, svc };
}
function reopen(s) {
  s.db.close();
  s.db = openDatabase(s.dbPath, MIGRATIONS);
  s.audit = new AuditRepository(s.db);
  s.fresh = new OperationService({ db: s.db, bus: s.bus, audit: s.audit });
}
function cleanup(s) { try { s.db.close(); } catch { /* ignore */ } fs.rmSync(s.dir, { recursive: true, force: true }); }

test('Round84 import.commit result survives real close/reopen; steps_json nonnull preserved; exact sanitized shape', async () => {
  const s = setup();
  try {
    const op = s.svc.create({ kind: 'import.commit' });
    s.db.prepare('UPDATE operation SET steps_json=? WHERE id=?').run(JSON.stringify({ step: 'durable-step' }), op.id);
    s.svc.start(op, async () => ({ instanceId: U, rootDir: '/private/secret/world', journalPath: '/secret/journal', token: 'secret-token', extra: { path: '/secret' } }));
    await op.done;
    const original = s.svc.get(op.id);
    assert.deepEqual(original.result, { instanceId: U });
    assert.equal(original.state, 'succeeded');
    assert.equal(JSON.stringify(original).includes('/private/secret'), false);
    const row = s.db.prepare('SELECT result_json, steps_json FROM operation WHERE id=?').get(op.id);
    assert.equal(row.result_json, JSON.stringify({ instanceId: U }));
    assert.equal(row.result_json.includes('secret'), false);
    assert.equal(row.steps_json, JSON.stringify({ step: 'durable-step' }));
    reopen(s);
    const restarted = s.fresh.get(op.id);
    assert.equal(restarted.state, 'succeeded');
    assert.deepEqual(restarted.result, { instanceId: U });
    assert.equal(JSON.stringify(restarted).includes('/private/secret'), false);
    assert.equal(s.db.prepare('SELECT steps_json FROM operation WHERE id=?').get(op.id).steps_json, JSON.stringify({ step: 'durable-step' }));
    console.log('ROUND84-IMPORT-RESULT ' + JSON.stringify({ original: true, fresh: true, result: ['instanceId'], noPaths: true, stepsPreserved: true }));
  } finally { cleanup(s); }
});

test('Round84 failed/non-import results not persisted; extra result fields rejected; legacy import failure message scrubbed after reopen', async () => {
  const s = setup();
  try {
    const failed = s.svc.create({ kind: 'import.commit' });
    s.svc.start(failed, async () => { throw Object.assign(new Error('fail /secret/path'), { code: 'IMPORT_FAILED' }); });
    await failed.done;
    assert.equal(s.svc.get(failed.id).result, undefined);
    assert.equal(s.db.prepare('SELECT result_json FROM operation WHERE id=?').get(failed.id).result_json, null);
    const other = s.svc.create({ kind: 'install.core' });
    s.svc.start(other, async () => ({ instanceId: U, path: '/secret' }));
    await other.done;
    assert.equal(s.db.prepare('SELECT result_json FROM operation WHERE id=?').get(other.id).result_json, null);
    // Simulate legacy persisted corruption/extra fields, then real reopen.
    s.db.prepare('UPDATE operation SET state=\'succeeded\', result_json=?, error_json=? WHERE id=?').run(
      JSON.stringify({ instanceId: U, path: '/secret' }), JSON.stringify({ code: 'IMPORT_FAILED', message: 'legacy /secret/path' }), failed.id,
    );
    reopen(s);
    const extra = s.fresh.get(failed.id);
    assert.equal(extra.result, undefined, 'extra result fields rejected');
    assert.equal(JSON.stringify(extra).includes('/secret'), false);
    // Legacy failed import error scrubbed on fresh read.
    s.db.prepare('UPDATE operation SET state=\'failed\', error_json=? WHERE id=?').run(
      JSON.stringify({ code: 'IMPORT_FAILED', message: '旧错误 /secret/path' }), failed.id,
    );
    reopen(s);
    const legacy = s.fresh.get(failed.id);
    assert.deepEqual(legacy.error, { code: 'IMPORT_FAILED', message: '导入任务失败；未提供本机路径或文件详情。' });
    assert.equal(JSON.stringify(legacy).includes('/secret'), false);
    assert.equal(legacy.result, undefined);
  } finally { cleanup(s); }
});
