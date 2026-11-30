// Round30 delivery runner (test-only, new scope). It uses the real manager DB,
// instance service, scoped InstanceLocks and genuine writeCoreArtifact receipt.
// It never starts Minecraft unless explicitly called with execute=true by the
// Lead/QA after review; readiness-only never spawns a JVM/game process.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { openDatabase } from '../../../backend/db/database.js';
import { InstanceRepository, AuditRepository, RuntimeRepository, JavaBindingRepository } from '../../../backend/db/repositories.js';
import { EventBus } from '../../../backend/server/events.js';
import { InstanceService } from '../../../backend/runtime/instance-service.js';
import { CoreReceiptStore } from '../../../backend/runtime/core-receipts.js';
import { InstanceLocks } from '../../../backend/runtime/instance-locks.js';
import { armConsent, recordConsent, CONSENT_PHRASE } from '../../../backend/runtime/eula-consent.js';
import { writeCoreArtifact } from '../../../backend/sources/core-write.mjs';
import { OperationService } from '../../../backend/runtime/operations.js';
import { CANDIDATE_DIR, TOP_LAUNCHER, HIGH_LOOPBACK_PORT, MANAGED_JDK21, inspectPinsAndPlan, copyVerified, sourceSandboxProfile } from './fabric-harness.mjs';

const ROOT = fileURLToPath(new URL('../../../', import.meta.url));
const MAIN = path.join(ROOT, 'backend/server/main.js');
const MIGRATIONS = path.join(ROOT, 'backend/db/migrations');
const sha = (b) => crypto.createHash('sha256').update(b).digest('hex');
const TOP_LAUNCHER_URL = 'https://meta.fabricmc.net/v2/versions/loader/1.21.4/0.20.1/1.1.2/server/jar';
const CANDIDATE_MANIFEST_SHA256 = '43c3d4ae535dee64dc3c5a84b3ac03354231480258e2ca2f4ad3fe533b00363a';
function assertNoSymlinkAncestors(root, target) {
  const realRoot = fs.realpathSync(root);
  const rel = path.relative(root, path.resolve(target));
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) throw new Error('ROUND30_PATH_ESCAPE');
  let cur = realRoot;
  for (const part of rel.split(path.sep).slice(0, -1)) {
    cur = path.join(cur, part);
    try { const st = fs.lstatSync(cur); if (!st.isDirectory() || st.isSymbolicLink() || fs.realpathSync(cur) !== cur) throw new Error('ROUND30_ANCESTOR_UNSAFE'); }
    catch (e) { if (e.code !== 'ENOENT') throw e; }
  }
}

export function makeOwnedBase() {
  const base = fs.mkdtempSync(path.join(process.env.TMPDIR || '/tmp', 'mc001-r30-'));
  const token = crypto.randomBytes(16).toString('hex');
  fs.writeFileSync(path.join(base, '.round30-owner'), JSON.stringify({ token }, null, 2) + '\n', { mode: 0o600 });
  return { base, token };
}
export function cleanupOwned(base, token) {
  const real = fs.realpathSync(base);
  const tmp = fs.realpathSync(process.env.TMPDIR || '/tmp');
  if (!real.startsWith(tmp + path.sep) || !path.basename(real).startsWith('mc001-r30-')) throw new Error('ROUND30_CLEANUP_UNOWNED');
  const marker = JSON.parse(fs.readFileSync(path.join(real, '.round30-owner'), 'utf8'));
  if (marker.token !== token) throw new Error('ROUND30_CLEANUP_TOKEN_MISMATCH');
  fs.rmSync(real, { recursive: true, force: true });
}

export async function prepareManagerDelivery({ base }) {
  const inspected = inspectPinsAndPlan();
  if (sha(fs.readFileSync(path.join(CANDIDATE_DIR, 'candidate-manifest.json'))) !== CANDIDATE_MANIFEST_SHA256) throw new Error('ROUND30_MANIFEST_NOT_FIXED');
  const dataDir = path.join(base, 'manager');
  fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  const db = openDatabase(path.join(dataDir, 'data/mc001.sqlite'), MIGRATIONS);
  const bus = new EventBus({ bufferSize: 100 });
  const instances = new InstanceRepository(db);
  const audit = new AuditRepository(db);
  const runtimes = new RuntimeRepository(db);
  const bindings = new JavaBindingRepository(db);
  const instanceService = new InstanceService({ instances, audit, bus, dataDir, bindings });
  const locks = new InstanceLocks({ db, ownerPid: process.pid, bootId: `r30-prep-${process.pid}`, staleGraceMs: 0 });
  const receipts = new CoreReceiptStore({ db, locks });
  const operations = new OperationService({ db, bus, audit });
  const instance = instanceService.create({ name: 'r30-fabric', mcVersion: '1.21.4', core: 'fabric', port: HIGH_LOOPBACK_PORT }, { actor: 'round30-test', requestId: null });
  const root = instance.isolation.rootDir;
  // Stage the static .fabric plan (exact verified candidate files) first.
  for (const f of inspected.manifest.files) {
    const src = path.join(CANDIDATE_DIR, f.path);
    const dst = path.join(root, f.path);
    assertNoSymlinkAncestors(CANDIDATE_DIR, src);
    fs.mkdirSync(path.dirname(dst), { recursive: true, mode: 0o700 });
    assertNoSymlinkAncestors(root, dst);
    copyVerified(src, dst, { sha256: f.sha256, size: f.size });
  }
  fs.writeFileSync(path.join(root, 'server.properties'), `server-ip=127.0.0.1\nserver-port=${HIGH_LOOPBACK_PORT}\nonline-mode=false\nenable-rcon=false\nenable-query=false\n`, { mode: 0o600 });
  // Explicit isolated-test EULA scope (user authorized); fresh file only.
  const eulaPath = path.join(root, 'eula.txt');
  fs.writeFileSync(eulaPath, '# Round30 isolated test fixture: explicit user authorization for isolated test starts\neula=true\n', { mode: 0o600 });
  const armed = armConsent(db, instance.id, { by: 'round30-test' });
  recordConsent(db, instance.id, { nonce: armed.nonce, confirmation: CONSENT_PHRASE, by: 'round30-test', eulaPath });
  const cachePath = path.join(base, 'top-launcher.jar');
  fs.copyFileSync(TOP_LAUNCHER, cachePath); fs.chmodSync(cachePath, 0o600);
  // Genuine manager receipt path: real DB, scoped lock, and real
  // OperationService commit barrier (not a fake beginCommit function).
  const operation = operations.create({ kind: 'core.install', instanceId: instance.id });
  let meta = null;
  operations.start(operation, async (ctx) => {
    meta = await writeCoreArtifact({
      instanceId: instance.id, root,
      services: { instanceLocks: locks, instanceService, coreReceipts: receipts },
      source: 'fabric',
      resolved: { gameVersion: '1.21.4', loader: { id: 'fabric', version: '0.20.1' }, javaMajor: 21, capabilities: {} },
      artifact: {
        url: TOP_LAUNCHER_URL,
        fileName: 'server.jar',
        hashes: { sha256: inspected.topLauncher.sha256 },
        license: null,
        size: inspected.topLauncher.size,
      },
      downloaded: { cachePath, finalUrl: TOP_LAUNCHER_URL, sha256: inspected.topLauncher.sha256, size: inspected.topLauncher.size, verified: true },
      beginCommit: ctx.beginCommit,
      commitWarning: ctx.commitWarning,
      operationId: operation.id,
    });
    return meta;
  });
  await operation.done;
  if (operation.state !== 'succeeded') throw new Error('ROUND30_OPERATION_FAILED ' + JSON.stringify(operation.error));
  const receipt = db.prepare('SELECT id,provider,instance_core,game_version,artifact_sha256,artifact_size,artifact_path_relative,artifact_source_url,installer_version,install_operation_id,status FROM instance_core_receipt WHERE instance_id=? AND status=\'active\'').get(instance.id);
  if (!receipt || receipt.artifact_sha256 !== inspected.topLauncher.sha256 || receipt.artifact_path_relative !== 'server/server.jar' || receipt.status !== 'active') throw new Error('ROUND30_RECEIPT_INVALID');
  if (receipt.installer_version === 'test-fixture') throw new Error('ROUND30_RECEIPT_BYPASS');
  db.close();
  return { base, dataDir, instanceId: instance.id, port: HIGH_LOOPBACK_PORT, receipt, meta, inspected, root, eulaPath, operation: { id: operation.id, state: operation.state, kind: operation.kind }, topLauncherUrl: TOP_LAUNCHER_URL };
}

export async function startManager(dataDir, token, nonce, root) {
  const home = path.join(path.dirname(dataDir), 'home'); const tmp = path.join(path.dirname(dataDir), 'tmp');
  fs.mkdirSync(home, { recursive: true, mode: 0o700 }); fs.mkdirSync(tmp, { recursive: true, mode: 0o700 });
  const child = spawn(process.execPath, [MAIN], {
    cwd: ROOT,
    env: { PATH: '/usr/bin:/bin:/usr/sbin:/sbin', HOME: home, TMPDIR: tmp, LANG: 'en_US.UTF-8', LC_ALL: 'en_US.UTF-8', TZ: 'Asia/Shanghai', MC001_DATA_DIR: dataDir, MC001_PORT: '0', MC001_TOKEN: token, MC001_SHELL_NONCE: nonce, MC001_BACKUPS_ENABLED: '0', MC001_ALLOW_HOT_BACKUPS: '0', MC001_REMOTE: '0', MC001_PANEL_CREDENTIALS: '0', MC001_PANEL_LISTENER: '0', MC001_JAVA_ROOTS: path.join(ROOT, '.local/managed-jdks') },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let log = ''; child.stdout.on('data', (b) => { log += b.toString(); }); child.stderr.on('data', (b) => { log += b.toString(); });
  for (let i = 0; i < 200; i++) {
    try {
      const id = JSON.parse(fs.readFileSync(path.join(dataDir, 'daemon.json'), 'utf8'));
      if (id.pid === child.pid && id.nonce === nonce) {
        const baseUrl = `http://127.0.0.1:${id.port}`;
        const r = await fetch(`${baseUrl}/health`, { headers: { authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(1000) });
        if (r.ok) return { child, baseUrl, token, root, log: () => log };
      }
    } catch { /* wait */ }
    await new Promise((r) => setTimeout(r, 100));
  }
  child.kill('SIGKILL'); throw new Error('ROUND30_MANAGER_NOT_READY ' + log);
}
export async function api(main, p, opts = {}) {
  return fetch(`${main.baseUrl}${p}`, { ...opts, headers: { authorization: `Bearer ${main.token}`, 'content-type': 'application/json', ...(opts.headers ?? {}) }, signal: AbortSignal.timeout(15000) });
}
export async function readiness(main, instanceId) {
  const imported = await (await api(main, '/api/v1/runtimes/import', { method: 'POST', body: JSON.stringify({ absPath: MANAGED_JDK21, consentToProbeJava: true }) })).json();
  const runtimeId = imported.runtime?.id ?? imported.id;
  if (!runtimeId) throw new Error('ROUND30_JDK21_IMPORT_FAILED');
  const bound = await api(main, `/api/v1/instances/${instanceId}/java-binding`, { method: 'PUT', body: JSON.stringify({ runtimeId, confirm: true }) });
  if (!bound.ok) throw new Error('ROUND30_BINDING_FAILED ' + await bound.text());
  const elig = await (await api(main, `/api/v1/instances/${instanceId}/startup-eligibility`)).json();
  return { imported, binding: await bound.clone().json().catch(() => null), eligibility: elig };
}
export function exactLoopbackListener(pid, port) {
  const out = spawnSync('lsof', ['-nP', '-a', '-p', String(pid), `-iTCP:${port}`, '-sTCP:LISTEN', '-Fn'], { encoding: 'utf8' });
  if (out.status !== 0) return [];
  return out.stdout.split('\n').filter((x) => x.startsWith('n')).map((x) => x.slice(1));
}
export function verifyOwnedJvm({ pid, port, root }) {
  const listeners = exactLoopbackListener(pid, port);
  if (JSON.stringify(listeners) !== JSON.stringify([`127.0.0.1:${port}`])) throw new Error('ROUND30_LISTENER_NOT_EXACT ' + JSON.stringify(listeners));
  const ps = spawnSync('ps', ['-p', String(pid), '-o', 'command='], { encoding: 'utf8' });
  if (ps.status !== 0 || !ps.stdout.includes(MANAGED_JDK21) || !ps.stdout.includes('server/server.jar')) throw new Error('ROUND30_JVM_IDENTITY_MISMATCH');
  const cwdOut = spawnSync('lsof', ['-nP', '-a', '-p', String(pid), '-d', 'cwd', '-Fn'], { encoding: 'utf8' });
  const cwd = cwdOut.status === 0 ? cwdOut.stdout.split('\n').find((x) => x.startsWith('n'))?.slice(1) : null;
  if (!cwd || fs.realpathSync(cwd) !== fs.realpathSync(root)) throw new Error('ROUND30_JVM_CWD_MISMATCH');
  return { pid, listeners, command: ps.stdout.trim(), cwd };
}
export async function stopInstance(main, instanceId, { timeoutMs = 15000 } = {}) {
  const r = await api(main, `/api/v1/instances/${instanceId}/actions`, { method: 'POST', body: JSON.stringify({ action: 'stop', timeoutMs }) });
  if (!r.ok) throw new Error('ROUND30_STOP_FAILED ' + await r.text());
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const view = await (await api(main, `/api/v1/instances/${instanceId}`)).json();
    if (view.instance?.state === 'stopped') return true;
    if (view.instance?.state === 'crashed') throw new Error('ROUND30_JVM_CRASHED_DURING_STOP');
    await new Promise((x) => setTimeout(x, 250));
  }
  throw new Error('ROUND30_STOP_TIMEOUT');
}
export async function integratedStart() {
  // Deliberately held: no live game-start code is enabled until sandboxed
  // process/egress and exact Ready proof are verified by Lead.
  throw new Error('ROUND30_EXECUTE_HELD_NETWORK_PROCESS_UNPROVEN');
}

export async function stopManager(main) {
  try { await api(main, '/api/v1/admin/shutdown', { method: 'POST', body: JSON.stringify({ confirm: true }) }); } catch { /* ignore */ }
  for (let i = 0; i < 100 && main.child.exitCode === null; i++) await new Promise((r) => setTimeout(r, 100));
  if (main.child.exitCode === null) { main.child.kill('SIGTERM'); await new Promise((r) => setTimeout(r, 2000)); }
  if (main.child.exitCode === null) main.child.kill('SIGKILL');
}
