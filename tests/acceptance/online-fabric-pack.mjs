import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as pause } from 'node:timers/promises';
import { once } from 'node:events';

// Invoke the packaged Node with --authorized-fabric-test-eula PACK JDK_HOME APP.
assert.equal(process.argv.length, 6);
const [authorization, packArg, jdkArg, appArg] = process.argv.slice(2);
assert.equal(authorization, '--authorized-fabric-test-eula');
const pack = fs.realpathSync(packArg);
const jdkHome = fs.realpathSync(jdkArg);
const app = fs.realpathSync(appArg);
assert.equal(path.basename(app), 'MC-001.app');
const runtime = path.join(app, 'Contents/Resources/runtime/node');
assert.equal(fs.realpathSync(process.execPath), runtime);
const backend = path.join(app, 'Contents/Resources/backend');
const java = fs.realpathSync(path.join(jdkHome, 'bin/java'));
assert.equal(java, path.join(jdkHome, 'bin/java'));
const release = JSON.parse(fs.readFileSync(app + '.manifest.release.json', 'utf8'));
assert.equal(release.sourceIdentity.dirty, false);
const digest = (file, algorithm = 'sha256') => createHash(algorithm).update(fs.readFileSync(file)).digest('hex');
const data = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'mc001-online-import-')));
const token = randomBytes(32).toString('hex');
const report = {
  scope: 'synthetic HTTP import, core installation and runtime',
  commit: release.sourceIdentity.commit,
  appTreeHash: release.artifact.treeHash,
};
let daemon, port, pid, uri, game, stopped = false, phase = 'setup';
const childEnv = {
  PATH: '/usr/bin:/bin:/usr/sbin:/sbin',
  HOME: path.join(data, 'home'), TMPDIR: path.join(data, 'tmp'),
  MC001_DATA_DIR: data, MC001_PORT: '0', MC001_TOKEN: token, MC001_JAVA_ROOTS: jdkHome,
};
const wait = async (fn, ms = 60000) => {
  const end = Date.now() + ms;
  do { const ret = await fn(); if (ret) return ret; await pause(200); } while (Date.now() < end);
  throw new Error(`Timed out in ${phase}`);
};
const req = async (href, method = 'GET', body, status = 200) => {
  const ans = await fetch(`http://127.0.0.1:${port}${href}`, {
    method, headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(10000), redirect: 'error',
  });
  const value = await ans.json();
  assert.equal(ans.status, status, `${phase}: ${value.error?.code ?? 'unexpected status'}`);
  return value;
};
const op = id => wait(async () => {
  const { operation } = await req('/api/v1/operations/' + id);
  if (operation.state === 'succeeded') return operation;
  if (['failed','cancelled'].includes(operation.state)) throw new Error(`${phase}: ${operation.error?.code ?? operation.state}`);
}, 180000);
try {
  for (const d of ['home','tmp','imports']) fs.mkdirSync(path.join(data,d),{mode:0o700});
  assert.equal(digest(pack),'0055834475d2a468cec7dc537ae268fbe22e45f569c4b68e8189e224efcc81b4');
  assert.equal(digest(java),'0f642542ea1f0be6957557c0db96653ec128113bb5a4aaa7c2534d1d72ddb51f');
  fs.copyFileSync(pack,path.join(data,'imports','fixture.mrpack'));
  const reservation = net.createServer();
  await new Promise((resolve,reject) => reservation.once('error',reject).listen(0,'127.0.0.1',resolve));
  game = reservation.address().port;
  await new Promise(resolve => reservation.close(resolve));
  daemon = spawn(process.execPath,['server/main.js'],{cwd:backend,env:childEnv,stdio:'ignore'});
  port = await wait(() => {
    if (daemon.exitCode !== null) throw new Error('daemon startup failed');
    try { return JSON.parse(fs.readFileSync(path.join(data,'daemon.json'))).port; } catch { return null; }
  },15000);
  phase = 'inspect';
  const { planId, plan } = await req('/api/v1/imports/inspect','POST',{inboxName:'fixture.mrpack'});
  assert.deepEqual(plan.blockers,[]);
  phase = 'online pack import';
  const queued = await req('/api/v1/imports','POST',{planId,confirm:true,name:'Fabric isolated acceptance',port:game},202);
  const imported = await op(queued.operation.id);
  uri = '/api/v1/instances/' + imported.result.instanceId;
  const instance = (await req(uri)).instance;
  const instanceRoot = fs.realpathSync(path.join(data,'instances',instance.id));
  assert.equal(instance.core.loaderVersion,'0.16.10');
  assert.equal(fs.readFileSync(path.join(instanceRoot, 'eula.txt'), 'utf8'), 'eula=false\n');
  const serverFiles = plan.files.filter(file => file.env?.server === 'required');
  assert.equal(serverFiles.length, 10);
  for (const file of serverFiles) {
    const accepted = fs.realpathSync(path.join(instanceRoot, file.path));
    assert.ok(accepted.startsWith(path.join(instanceRoot, 'mods') + path.sep));
    assert.equal(fs.statSync(accepted).size, file.size);
    assert.equal(digest(accepted, 'sha512'), file.sha512);
  }
  report.import = { instanceId: instance.id, verifiedMods: serverFiles.length };
  phase = 'official Fabric plan';
  const selected = await req(uri+'/core/plan','POST',{source:'fabric',installerVersion:'1.0.1'});
  assert.equal(selected.plan.loader.version,'0.16.10');
  phase = 'official Fabric installation';
  const installed = await req(uri+'/core','POST',{source:'fabric',installerVersion:'1.0.1',loaderVersion:'0.16.10',confirm:true},202);
  await op(installed.operation.id);
  const launcher = path.join(instanceRoot,'server','server.jar');
  assert.equal(digest(launcher),'283d2675e78f9e5670330e2ed048331c533ee2d32f3746f9d56d527a74074e6c');
  report.launcher = { sha256: digest(launcher), game: '1.21.4', loader: '0.16.10', installer: '1.0.1' };
  phase = 'Java and EULA';
  const runtime = (await req('/api/v1/runtimes/import','POST',{absPath:java,consentToProbeJava:true},201)).runtime;
  await req(uri+'/java-binding','PUT',{runtimeId:runtime.id,confirm:true});
  assert.equal((await req(uri+'/startup-eligibility')).eligibility,'blocked');
  fs.writeFileSync(path.join(instanceRoot,'server.properties'), [
    'server-ip=127.0.0.1',`server-port=${game}`,'online-mode=false','enable-rcon=false','enable-query=false',
    'white-list=true','enforce-whitelist=true','view-distance=3','simulation-distance=3','',
  ].join('\n'), { mode:0o600 });
  fs.writeFileSync(path.join(instanceRoot,'eula.txt'),'eula=true\n',{flag:'wx',mode:0o600});
  const cli = [path.join(backend, 'runtime/eula-consent-cli.mjs')];
  const consent = JSON.parse(execFileSync(process.execPath,[...cli,'arm',instance.id],{env:childEnv,stdio:['ignore','pipe','ignore']}));
  execFileSync(process.execPath,[...cli,'record',instance.id,'--nonce',consent.nonce,'--confirm',consent.phrase,'--by','authorized-isolated-test'],{env:childEnv,stdio:'ignore'});
  const eligible = await req(uri+'/startup-eligibility');
  assert.equal(eligible.eligibility,'ready');
  phase = 'first start';
  const started = await req(uri+'/actions','POST',{action:'start',trustJar:true,coreReceiptId:eligible.receipt.id});
  pid = started.result.pid;
  await wait(() => {
    try {
      const log = fs.readFileSync(path.join(instanceRoot,'logs','latest.log'),'utf8');
      return /Done \([^)]+\)! For help/.test(log) && log.includes('Loading Minecraft 1.21.4 with Fabric Loader 0.16.10') && log.includes('Loaded configuration file for Lithium');
    } catch { return false; }
  },120000);
  const listeners = execFileSync('/usr/sbin/lsof',['-nP','-a','-p',String(pid),'-iTCP','-sTCP:LISTEN','-Fn'],{encoding:'utf8'});
  assert.deepEqual(listeners.split('\n').filter(line=>line.startsWith('n')),[`n127.0.0.1:${game}`]);
  const players = await wait(async () => {
    const { metrics } = await req(uri+'/metrics');
    return metrics.players.online === 0 && metrics.players.max > 0 ? metrics.players : null;
  }, 20000);
  report.ready = { java:runtime.version, pid, game, loader:'0.16.10', loadedLithium:true, players };
  phase = 'stop';
  await req(uri+'/actions','POST',{action:'stop',graceful:true,timeoutMs:15000});
  stopped = true;
  assert.equal((await req(uri)).instance.state,'stopped');
} catch (error) {
  report.error = `${phase}: ${error.message.replaceAll(data,'<fixture>')}`;
  if (uri && port) try {
    const current = await req(uri);
    const { items = [] } = await req(uri+'/logs?cursor=0');
    report.instanceState = current.instance.state;
    report.logTail = items.slice(-8).map(item => String(item.line ?? '').replaceAll(data,'<fixture>'));
  } catch { /* retain the primary result */ }
  process.exitCode = 1;
} finally {
  if (pid && !stopped) {
    try { await req(uri+'/actions','POST',{action:'stop',graceful:true,timeoutMs:15000}); }
    catch { report.stopFailed = true; }
  }
  if (daemon?.exitCode === null && daemon?.signalCode === null) {
    daemon.kill('SIGTERM');
    await once(daemon,'exit');
  }
  if (!report.stopFailed) {
    try {
      const dirs = [data];
      while (dirs.length) {
        const current = dirs.pop();
        fs.chmodSync(current, 0o700);
        for (const child of fs.readdirSync(current, { withFileTypes:true })) {
          if (child.isDirectory()) dirs.push(path.join(current, child.name));
        }
      }
      fs.rmSync(data,{recursive:true,force:true});
      report.cleanup = true;
    } catch (error) { report.cleanup = error.code; process.exitCode = 1; }
  }
  console.log(JSON.stringify(report,null,2));
}
