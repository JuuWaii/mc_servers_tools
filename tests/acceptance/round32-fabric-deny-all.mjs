#!/usr/bin/env node
// Explicit, isolated diagnostics: full network deny, or pinned-derived direct loopback Ready.
// This is not a manager lifecycle, core receipt, or production ingress guarantee.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import net from 'node:net';
import { setTimeout as sleep } from 'node:timers/promises';
import { DENY_ALL_PROFILE } from './round31/offline-policy.mjs';
import { runBenignProbe } from './round31/offline-runner.mjs';
import { prepareIsolatedRoot, sha256File, HIGH_LOOPBACK_PORT, CANDIDATE_MANIFEST, PLAN_V6, TOP_LAUNCHER } from './round30/fabric-harness.mjs';

const args = process.argv.slice(2);
const LOOPBACK_TRIAL = args.length === 1 && args[0] === '--authorized-derived-fixed-loopback-trial';
const denyMode = args[0] === '--authorized-test-eula-and-deny-all' && (args.length === 1 || (args.length === 2 && args[1] === '--derived'));
if (!LOOPBACK_TRIAL && !denyMode) {
  console.error('Diagnostic refused: exact explicit test mode required.');
  process.exit(2);
}
const DERIVED_MODE = LOOPBACK_TRIAL || args.includes('--derived');
const ROOT = path.resolve(new URL('../../', import.meta.url).pathname);
const DERIVED_LAUNCHER = path.join(ROOT, '.local/r41-derived-launcher/fabric-installer-1.1.2-server-derived-launcher.jar');
const DERIVED_SHA256 = '6bcc21eaf34b5b1f4bbed24551c54750a833fb62f374caff24e75f2cc4c776a2';
const DERIVED_SIZE = 373180;
const OFFICIAL_CLASSIFIER_CACHE = path.join(ROOT, '.local/r41-derived-launcher/cache/6af8ea8dcddec6fbdf1df8a8efd5a0d2bc6eb8a34656dbbe024dfe8e0c27274b/blob');
const OFFICIAL_CLASSIFIER_SHA1 = '5720570b2703507e6d4db496c4faf06bc2056084';
const OFFICIAL_CLASSIFIER_SHA256 = '6af8ea8dcddec6fbdf1df8a8efd5a0d2bc6eb8a34656dbbe024dfe8e0c27274b';
const OFFICIAL_CLASSIFIER_SIZE = 180527;
const SHA_JAVA = '0f642542ea1f0be6957557c0db96653ec128113bb5a4aaa7c2534d1d72ddb51f';
const java = fs.realpathSync(new URL('../../.local/managed-jdks/temurin-21/Contents/Home/bin/java', import.meta.url));
assert.equal(sha256File(java).sha256, SHA_JAVA);
assert.equal(sha256File(CANDIDATE_MANIFEST).sha256, '43c3d4ae535dee64dc3c5a84b3ac03354231480258e2ca2f4ad3fe533b00363a');
assert.equal(sha256File(PLAN_V6).sha256, '943f4acc882b11071ae8bd4e96ab04c3610f3fd267b04ea8c100b96c7e308b50');
assert.equal(sha256File(TOP_LAUNCHER).sha256, 'a2b9c645ade32bfc4ddd0281c3427a76e9b68e55000a5e1d2d77c76db39eb4a5');
function sha1File(file) {
  const fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
  try {
    const st = fs.fstatSync(fd);
    if (!st.isFile() || st.nlink !== 1) throw new Error('R32_FILE_UNSAFE');
    const h = crypto.createHash('sha1'); const buf = Buffer.allocUnsafe(1 << 20); let pos = 0;
    while (pos < st.size) { const n = fs.readSync(fd, buf, 0, Math.min(buf.length, st.size - pos), pos); if (n <= 0) throw new Error('R32_SHORT_READ'); h.update(buf.subarray(0, n)); pos += n; }
    const post = fs.fstatSync(fd); if (post.dev !== st.dev || post.ino !== st.ino || post.size !== st.size) throw new Error('R32_FILE_CHANGED');
    return h.digest('hex');
  } finally { fs.closeSync(fd); }
}
if (DERIVED_MODE) {
  const derivedSt = fs.lstatSync(DERIVED_LAUNCHER);
  assert.equal(derivedSt.isFile(), true); assert.equal(derivedSt.isSymbolicLink(), false);
  assert.equal(derivedSt.size, DERIVED_SIZE);
  assert.equal(sha256File(DERIVED_LAUNCHER).sha256, DERIVED_SHA256);
  const baseSt = fs.lstatSync(OFFICIAL_CLASSIFIER_CACHE);
  assert.equal(baseSt.isFile(), true); assert.equal(baseSt.isSymbolicLink(), false); assert.equal(baseSt.size, OFFICIAL_CLASSIFIER_SIZE);
  assert.equal(sha1File(OFFICIAL_CLASSIFIER_CACHE), OFFICIAL_CLASSIFIER_SHA1);
  assert.equal(sha256File(OFFICIAL_CLASSIFIER_CACHE).sha256, OFFICIAL_CLASSIFIER_SHA256);
}
function replaceTopWithDerived(root, stage, token) {
  if (!DERIVED_MODE) return null;
  const serverDir = path.join(root, 'server');
  const dest = path.join(serverDir, 'server.jar');
  assert.equal(fs.realpathSync(root), fs.realpathSync(path.dirname(root)) + path.sep + path.basename(root));
  assert.equal(path.dirname(root), fs.realpathSync(path.dirname(root)));
  const destSt = fs.lstatSync(dest);
  assert.equal(destSt.isFile(), true); assert.equal(destSt.isSymbolicLink(), false);
  const tmp = path.join(serverDir, `.derived-${token}-${crypto.randomBytes(6).toString('hex')}.tmp`);
  const fd = fs.openSync(tmp, 'wx', 0o600);
  try {
    fs.copyFileSync(DERIVED_LAUNCHER, tmp);
    fs.fsyncSync(fd);
  } finally { fs.closeSync(fd); }
  const tm = fs.lstatSync(tmp); assert.equal(tm.isFile(), true); assert.equal(tm.nlink, 1);
  assert.equal(sha256File(tmp).sha256, DERIVED_SHA256);
  fs.chmodSync(tmp, 0o444);
  fs.renameSync(tmp, dest);
  const dirFd = fs.openSync(serverDir, 'r');
  try { fs.fsyncSync(dirFd); } finally { fs.closeSync(dirFd); }
  const final = fs.lstatSync(dest);
  assert.equal(final.isFile(), true); assert.equal(final.isSymbolicLink(), false); assert.equal(final.nlink, 1);
  assert.equal(final.mode & 0o222, 0); assert.equal(final.size, DERIVED_SIZE);
  assert.equal(sha256File(dest).sha256, DERIVED_SHA256);
  const manifest = {
    schema: 'mc001.fabric-r32-stage/v1', topSlot: 'server/server.jar', topLauncherMode: 'derived-from-official-server-classifier',
    derivedSha256: DERIVED_SHA256, derivedSize: DERIVED_SIZE,
    rawGeneratedTopLauncherSha256: 'a2b9c645ade32bfc4ddd0281c3427a76e9b68e55000a5e1d2d77c76db39eb4a5',
    rawGeneratedTopLauncherExecuted: false,
    officialClassifier: { sha1: OFFICIAL_CLASSIFIER_SHA1, sha256: OFFICIAL_CLASSIFIER_SHA256, size: OFFICIAL_CLASSIFIER_SIZE },
    dbReceiptMade: false, managerRun: false, processRowsWritten: false,
    eulaScope: 'fresh isolated test, explicitly authorized',
  };
  const manifestPath = path.join(root, 'round32-stage.json');
  fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + '\n', { flag: 'wx', mode: 0o444 });
  stage.files = stage.files.map((f) => f.path === 'server/server.jar' ? { ...f, sha256: DERIVED_SHA256, size: DERIVED_SIZE } : f);
  return { manifest, manifestPath, manifestSha256: sha256File(manifestPath).sha256 };
}
const listeners = () => {
  const r = spawnSync('/usr/sbin/lsof', ['-nP', `-iTCP:${HIGH_LOOPBACK_PORT}`, '-sTCP:LISTEN', '-Fn'], { encoding: 'utf-8', timeout: 2500 });
  assert.equal(r.error, undefined);
  assert.equal(r.stderr, '');
  assert.ok([0, 1].includes(r.status));
  return r.stdout.trim();
};
assert.equal(listeners(), '');
const probe = await runBenignProbe();
assert.deepEqual(Object.values(probe.result), ['EPERM','EPERM','EPERM','EPERM']);
const tmp = fs.realpathSync(os.tmpdir());
const base = fs.mkdtempSync(path.join(tmp, 'mc001-r32-diagnostic-'));
const token = crypto.randomBytes(16).toString('hex');
const marker = path.join(base, '.owner');
fs.writeFileSync(marker, token, { flag: 'wx', mode: 0o600 });
let child, ended = false, evidence;
try {
  const root = path.join(base, 'run');
  const stage = prepareIsolatedRoot({ destRoot: root, token, writeEula: true });
  assert.equal(stage.files.length, 12);
  const derivedStage = replaceTopWithDerived(root, stage, token);
  if (DERIVED_MODE) {
    assert.equal(derivedStage.manifest.topLauncherMode, 'derived-from-official-server-classifier');
    assert.equal(derivedStage.manifest.rawGeneratedTopLauncherExecuted, false);
    assert.equal(derivedStage.manifest.dbReceiptMade, false);
  }
  const sb = path.join(base, 'deny-all.sb');
  const profile = LOOPBACK_TRIAL ? `${DENY_ALL_PROFILE}\n(deny file-write*)\n(allow file-write* (subpath "${base}") (literal "/dev/null"))\n(allow network-bind (local tcp "localhost:${HIGH_LOOPBACK_PORT}"))\n(allow network-inbound (local tcp "localhost:${HIGH_LOOPBACK_PORT}"))\n(allow network-outbound (remote tcp "localhost:${HIGH_LOOPBACK_PORT}"))\n` : DENY_ALL_PROFILE;
  fs.writeFileSync(sb, profile, { flag: 'wx', mode: 0o400 });
  if (LOOPBACK_TRIAL) {
    const file=path.join(root,'server.properties');
    assert.equal(fs.readFileSync(file,'utf8'),`server-ip=127.0.0.1\nserver-port=${HIGH_LOOPBACK_PORT}\nonline-mode=false\nenable-rcon=false\nenable-query=false\n`);
    fs.appendFileSync(file,'white-list=true\nenforce-whitelist=true\nview-distance=3\nsimulation-distance=3\n');
  }
  const home = fs.mkdirSync(path.join(base, 'home'), { mode: 0o700 }) ?? path.join(base, 'home');
  const temp = fs.mkdirSync(path.join(base, 'tmp'), { mode: 0o700 }) ?? path.join(base, 'tmp');
  assert.equal(listeners(), '');
  let scopedEgressDenied=null;
  if (LOOPBACK_TRIAL) {
    const check=spawnSync('/usr/bin/sandbox-exec',['-f',sb,process.execPath,'-e',`const s=require('node:net').connect(443,'192.0.2.1');s.on('error',e=>{console.log(e.code);process.exit(['EPERM','EACCES'].includes(e.code)?0:1)});s.on('connect',()=>process.exit(2));setTimeout(()=>process.exit(3),1000);`],{encoding:'utf8',timeout:2500});
    assert.equal(check.error,undefined);assert.equal(check.status,0);scopedEgressDenied=check.stdout.trim();
    assert.ok(['EPERM','EACCES'].includes(scopedEgressDenied));
  }
  let log = '', logBytes = 0, limit = false, timedOut = false;
  child = spawn('/usr/bin/sandbox-exec', ['-f', sb, java, '-Xmx768m', '-Djava.net.preferIPv4Stack=true', '-jar', 'server/server.jar', 'nogui'], {
    cwd: root,
    env: { PATH: '/usr/bin:/bin:/usr/sbin:/sbin', HOME: home, TMPDIR: temp, LANG: 'C', LC_ALL: 'C', TZ: 'UTC' },
    stdio: [LOOPBACK_TRIAL ? 'pipe' : 'ignore', 'pipe', 'pipe'],
  });
  const done = new Promise((resolve) => {
    let error;
    child.once('error', (e) => { error = e.code ?? 'ERROR'; });
    child.once('close', (code, signal) => { ended = true; resolve({ code, signal, error }); });
  });
  function output(bytes) {
    logBytes += bytes.length;
    if (logBytes > 256 * 1024) { limit = true; child.kill('SIGKILL'); return; }
    log += bytes.toString('utf8');
  }
  child.stdout.on('data', output);
  child.stderr.on('data', output);
  const timer = setTimeout(() => { timedOut = true; child.kill('SIGKILL'); }, 60000);
  let result, seenAtReady=null, readyListenerFields=null, loopbackHandshake=false, trialError=null;
  if (LOOPBACK_TRIAL) {
    try {
      const end=Date.now()+55000;
      const exactName=`n127.0.0.1:${HIGH_LOOPBACK_PORT}`;
      const handshake=()=>new Promise((resolve)=>{const sock=net.connect(HIGH_LOOPBACK_PORT,'127.0.0.1');sock.once('connect',()=>{sock.destroy();resolve(true);});sock.once('error',()=>resolve(false));sock.setTimeout(1200,()=>{sock.destroy();resolve(false);});});
      while(!ended&&Date.now()<end) {
        const r=spawnSync('/usr/sbin/lsof',['-nP','-a','-p',String(child.pid),'-iTCP','-sTCP:LISTEN','-Fn'],{encoding:'utf8',timeout:2500});
        assert.equal(r.error,undefined);assert.equal(r.stderr,'');assert.ok([0,1].includes(r.status));
        const names=r.stdout.split('\n').filter(x=>x.startsWith('n'));
        if(names.length)assert.deepEqual(names,[exactName]);
        if(names.length===1&&/\[Server thread\/INFO\]: Done \([^)]+\)! For help, type "help"/.test(log)) {
          seenAtReady=names[0].slice(1);readyListenerFields=r.stdout.trim();loopbackHandshake=await handshake();assert.ok(loopbackHandshake);break;
        }
        await sleep(125);
      }
      assert.ok(seenAtReady&&loopbackHandshake,'Fabric did not reach exact Ready');
    } catch(error) { trialError=String(error.message??error); }
    finally {
      if(!ended&&child.stdin.writable) {child.stdin.on('error',()=>{});child.stdin.write('stop\n');}
    }
  }
  try { result = await done; } finally { clearTimeout(timer); }
  const listenerFieldsAfterExit=listeners();
  assert.equal(listenerFieldsAfterExit, '');
  const ready = /\bDone\s*\([^\n]*\)!|^READY\b/m.test(log);
  const fabricIdentified = /Loading Minecraft 1\.21\.4 with Fabric Loader 0\.20\.1/.test(log);
  const bindMessage = /FAILED TO BIND|Failed to bind|BindException/i.test(log);
  const networkPolicyError = /Operation not permitted|Permission denied/.test(log);
  evidence = { schema: 'mc001.fabric-deny-all-diagnostic/v1', derivedMode: DERIVED_MODE,
    managerRun: false, processRowsWritten: false, dbReceiptMade: false,
    ...(LOOPBACK_TRIAL ? { pid: child.pid, readyListenerFields, listenerFieldsAfterExit, noLingeringListenerAfterStop: true, exitedAt: new Date().toISOString(), wildcardGuarantee: false } : { noListener: true }),
    eulaScope: 'fresh isolated test, explicitly authorized', javaBinarySha256: SHA_JAVA,
    topLauncherMode: DERIVED_MODE ? 'derived-from-official-server-classifier' : 'generated-TOFU',
    topLauncherSha256: stage.files.find((f) => f.path === 'server/server.jar').sha256,
    derivedPin: DERIVED_MODE ? DERIVED_SHA256 : null,
    officialClassifierPin: DERIVED_MODE ? { sha1: OFFICIAL_CLASSIFIER_SHA1, sha256: OFFICIAL_CLASSIFIER_SHA256, size: OFFICIAL_CLASSIFIER_SIZE } : null,
    rawGeneratedTopLauncherExecuted: !DERIVED_MODE,
    stageManifest: derivedStage ? { path: 'round32-stage.json', sha256: derivedStage.manifestSha256, contents: derivedStage.manifest } : null,
    probe: probe.result, result, limit, timedOut, fabricIdentified, bindMessage, networkPolicyError, ready,
    fixedLoopbackTrial: LOOPBACK_TRIAL, scopedEgressDenied, readyListener: seenAtReady, loopbackHandshake, trialError,
    stoppingObserved: /\[Server thread\/INFO\]: Stopping server/.test(log),
    log: log.replaceAll(base, '<owned-temp>') };
  console.log(JSON.stringify(evidence, null, 2));
  const observed = LOOPBACK_TRIAL ? (ready && seenAtReady && loopbackHandshake && !trialError && evidence.stoppingObserved && result.code === 0 && !result.signal) : (bindMessage && networkPolicyError && !ready);
  if (!fabricIdentified || !observed || result.error || timedOut || limit) process.exitCode = 1;
} finally {
  if (ended || !child?.pid) {
    assert.equal(fs.realpathSync(base), base);
    assert.equal(path.dirname(base), tmp);
    assert.match(path.basename(base), /^mc001-r32-diagnostic-[A-Za-z0-9]+$/);
    assert.equal(fs.readFileSync(marker, 'utf8'), token);
    fs.rmSync(base, { recursive: true, force: true });
  } else console.error('Test directory retained; child exit not confirmed.');
}
