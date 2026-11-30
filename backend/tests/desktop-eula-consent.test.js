import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { openDatabase } from '../db/database.js';
import { JavaBindingRepository, RuntimeRepository } from '../db/repositories.js';
import { armConsent, CONSENT_PHRASE, recordConsent, verifyActiveConsent } from '../runtime/eula-consent.js';

const migrations = fileURLToPath(new URL('../db/migrations/', import.meta.url));
const main = process.env.MC001_TEST_DESKTOP_EULA_ENTRY ?? fileURLToPath(new URL('../server/main.js', import.meta.url));
const remoteOrigin = 'https://console.example.test';

async function readyFile(file) {
  for (let i = 0; i < 100; i++) {
    try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { await delay(50); }
  }
  throw new Error('daemon readiness timeout');
}

function ipc(endpoint, message) {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection(endpoint);
    socket.setEncoding('utf8');
    socket.setTimeout(5000, () => { socket.destroy(); reject(new Error('IPC timeout')); });
    socket.once('error', reject);
    socket.once('connect', () => socket.write(JSON.stringify(message) + '\n'));
    let output = '';
    socket.on('data', chunk => { output += chunk; });
    socket.once('end', () => {
      try { resolve(JSON.parse(output)); } catch (error) { reject(error); }
    });
  });
}

test('native-only EULA confirmation is authorized, scoped, durable and used by the real start gate', {
  skip: process.platform !== 'darwin',
}, async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mc001-desktop-eula-'));
  const admin = randomBytes(32).toString('hex');
  const daemon = spawn(process.execPath, [main], { stdio: ['ignore', 'ignore', 'pipe'], env: {
    PATH: process.env.PATH, HOME: process.env.HOME, MC001_DATA_DIR: dataDir, MC001_TOKEN: admin,
    MC001_SHELL_NONCE: randomUUID(), MC001_REMOTE: '1', MC001_REMOTE_ORIGINS: remoteOrigin, MC001_PORT: '0',
  } });
  let stderr = '';
  daemon.stderr.on('data', chunk => { stderr += chunk; });
  const exit = once(daemon, 'exit');
  let db;
  try {
    const { port } = await readyFile(path.join(dataDir, 'daemon.json'));
    const { endpoint, token } = await readyFile(path.join(dataDir, 'runtime/desktop-control.json'));
    db = openDatabase(path.join(dataDir, 'data/mc001.sqlite'), migrations);
    const http = async (route, body, expected, bearer = admin, origin) => {
      const response = await fetch(`http://127.0.0.1:${port}/api/v1${route}`, {
        method: body === undefined ? 'GET' : 'POST',
        headers: { authorization: `Bearer ${bearer}`, 'content-type': 'application/json', ...(origin && { origin }) },
        ...(body !== undefined && { body: JSON.stringify(body) }),
      });
      const result = await response.json();
      assert.equal(response.status, expected, JSON.stringify(result));
      return result;
    };
    const create = async name => (await http('/instances', { name, mcVersion: '1.20.4', core: 'vanilla', eulaAccepted: true }, 201)).instance;
    const [a, b, old] = await Promise.all(['A', 'B', 'old'].map(create));
    const eula = x => path.join(x.isolation.rootDir, 'eula.txt');
    const getText = x => fs.readFileSync(eula(x), 'utf8');
    const prefix = x => `/instances/${x.id}`;
    const request = (action, x, options = {}) => ipc(endpoint, { action, instanceId: x.id, token, sessionToken: admin, ...options });
    const eligible = async x => (await http(prefix(x) + '/startup-eligibility', undefined, 200)).checks.find(c => c.code === 'EULA_CONSENT_PRESENT').ok;
    const audit = () => db.prepare("SELECT instance_id, actor, detail_json FROM audit_log WHERE action='instance.eula.consent'").all();
    const latest = x => verifyActiveConsent(db, x.id, eula(x));

    const now = Date.now();
    const runtime = new RuntimeRepository(db).insert({
      id: randomUUID(), kind: 'user', vendor: 'fixture', version: '17.0.1', major: 17, arch: 'arm64',
      absPath: '/synthetic/java', realPath: '/synthetic/java', state: 'active', createdAtMs: now, updatedAtMs: now,
    });
    new JavaBindingRepository(db).insert({
      id: randomUUID(), instanceId: a.id, runtimeId: runtime.id, resolvedAbsPath: '/synthetic/java', resolvedVendor: 'fixture',
      resolvedVersion: '17.0.1', resolvedArch: 'arm64', resolvedAtMs: now, activatedAtMs: now,
    });
    const tryStart = () => http(prefix(a) + '/actions', {
      action: 'start', trustJar: true, coreReceiptId: 'fixture', eulaAccepted: true,
    }, 409).then(r => r.error);

    assert.equal(getText(a), 'eula=false\n');
    assert.equal(getText(b), 'eula=false\n');
    assert.equal(await eligible(a), false);
    assert.equal((await tryStart()).code, 'EULA_REQUIRED');
    await http(prefix(a) + '/eula-consent', { confirm: true }, 404);

    const { code } = await http('/auth/pair/code', { scopes: ['read', 'operate', 'admin'], instanceIds: [a.id] }, 201);
    const { session } = await http('/auth/pair', { code, clientName: 'static-local' }, 200, admin, remoteOrigin);
    await http(prefix(a) + '/eula-consent', { confirm: true }, 404, session.token, remoteOrigin);
    assert.equal((await request('eula.prepare', a, { token: '0'.repeat(64) })).reason, 'unauthorized');
    assert.equal((await request('eula.prepare', a, { sessionToken: session.token })).reason, 'FORBIDDEN');

    let prompt = await request('eula.prepare', a);
    assert.equal(prompt.state, 'confirm');
    assert.equal(prompt.name, 'A');
    assert.equal(getText(a), 'eula=false\n');
    assert.equal((await request('eula.confirm', b, { challenge: prompt.challenge })).reason, 'EULA_CONFIRMATION_EXPIRED');
    assert.equal((await request('eula.cancel', a, { challenge: prompt.challenge })).state, 'cancelled');
    assert.equal((await request('eula.confirm', a, { challenge: prompt.challenge })).reason, 'EULA_CONFIRMATION_EXPIRED');
    assert.equal(getText(a), 'eula=false\n');
    assert.equal(audit().length, 0);

    prompt = await request('eula.prepare', a);
    fs.writeFileSync(eula(a), '# existing comment\r\neula=false\r\n');
    assert.equal((await request('eula.confirm', a, { challenge: prompt.challenge })).reason, 'EULA_CHANGED');
    assert.equal(audit().length, 0);
    db.exec(`CREATE TRIGGER inject_eula_audit_failure BEFORE INSERT ON audit_log
      WHEN NEW.action='instance.eula.consent' BEGIN SELECT RAISE(ABORT, 'fixture failure'); END`);
    prompt = await request('eula.prepare', a);
    assert.equal((await request('eula.confirm', a, { challenge: prompt.challenge })).reason, 'EULA_WRITE_FAILED');
    assert.equal(getText(a), '# existing comment\r\neula=false\r\n');
    assert.equal((await tryStart()).code, 'EULA_REQUIRED');
    db.exec('DROP TRIGGER inject_eula_audit_failure');

    // A deferred constraint fails COMMIT after the file has been published.
    db.exec(`CREATE TABLE fixture_parent (id INTEGER PRIMARY KEY);
      CREATE TABLE fixture_child (id INTEGER REFERENCES fixture_parent(id) DEFERRABLE INITIALLY DEFERRED);
      CREATE TRIGGER inject_eula_commit_failure AFTER INSERT ON audit_log
      WHEN NEW.action='instance.eula.consent' BEGIN INSERT INTO fixture_child VALUES (1); END`);
    prompt = await request('eula.prepare', a);
    assert.equal((await request('eula.confirm', a, { challenge: prompt.challenge })).reason, 'EULA_WRITE_FAILED');
    assert.match(getText(a), /eula=true/);
    assert.equal(audit().length, 0);
    assert.equal(await eligible(a), false);
    assert.equal((await tryStart()).code, 'EULA_REQUIRED');
    db.exec('DROP TRIGGER inject_eula_commit_failure; DROP TABLE fixture_child; DROP TABLE fixture_parent;');

    prompt = await request('eula.prepare', a);
    const confirmed = await request('eula.confirm', a, { challenge: prompt.challenge });
    assert.equal(confirmed.state, 'accepted', JSON.stringify(confirmed));
    assert.match(getText(a), /^# existing comment\r\neula=true\r\n/);
    assert.equal(latest(a).consentId, confirmed.consentId);
    assert.equal(audit().length, 1);
    assert.equal(audit()[0].instance_id, a.id);
    assert.equal(audit()[0].actor, 'local-shell');
    assert.equal(JSON.parse(audit()[0].detail_json).eulaFileSha256, latest(a).eulaFileSha256);
    assert.equal(await eligible(a), true);
    const postConsent = await tryStart();
    assert.equal(postConsent.details.code, 'CORE_RECEIPT_REQUIRED');
    assert.equal((await request('eula.prepare', a)).consentId, confirmed.consentId);
    assert.equal(audit().length, 1);
    assert.equal(getText(b), 'eula=false\n');
    fs.copyFileSync(eula(a), eula(b));
    assert.equal(await eligible(b), false);

    const historicalText = '# previously accepted\neula=true\n';
    fs.writeFileSync(eula(old), historicalText);
    const historic = recordConsent(db, old.id, {
      nonce: armConsent(db, old.id).nonce, confirmation: CONSENT_PHRASE, by: 'historical-local-user', eulaPath: eula(old),
    });
    assert.equal(await eligible(old), true);
    assert.equal((await request('eula.prepare', old)).consentId, historic.consentId);
    assert.equal(getText(old), historicalText);
    fs.writeFileSync(eula(old), '# hand-edited\neula=true\n');
    assert.equal(await eligible(old), false);
    fs.unlinkSync(eula(old));
    fs.symlinkSync(eula(a), eula(old));
    assert.equal((await request('eula.prepare', old)).reason, 'EULA_REQUIRED');
    fs.unlinkSync(eula(old));
    prompt = await request('eula.prepare', old);
    assert.equal(prompt.state, 'confirm');
    assert.equal((await request('eula.confirm', old, { challenge: prompt.challenge })).state, 'accepted');
    assert.equal(await eligible(old), true);
    assert.equal(fs.lstatSync(eula(old)).isSymbolicLink(), false);
    assert.equal(db.prepare('SELECT COUNT(*) AS count FROM instance_process').get().count, 0);
  } finally {
    db?.close();
    if (daemon.exitCode === null && daemon.signalCode === null) daemon.kill('SIGTERM');
    const stopped = await Promise.race([exit, delay(5000, 'timeout', { ref: false })]);
    if (stopped === 'timeout') {
      daemon.kill('SIGKILL');
      await exit;
    }
    fs.rmSync(dataDir, { recursive: true, force: true });
    assert.notEqual(stopped, 'timeout', stderr);
  }
});
