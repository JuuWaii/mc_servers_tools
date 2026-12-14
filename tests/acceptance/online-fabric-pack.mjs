import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import { isolatedEulaFixture } from './isolated-eula.mjs';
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
assert.ok(['BlockIsle.app', 'MC-001.app'].includes(path.basename(app)));
const runtime = path.join(app, 'Contents/Resources/runtime/node');
assert.equal(fs.realpathSync(process.execPath), runtime);
const backend = path.join(app, 'Contents/Resources/backend');
const java = fs.realpathSync(path.join(jdkHome, 'bin/java'));
assert.equal(java, path.join(jdkHome, 'bin/java'));
const release = JSON.parse(fs.readFileSync(app + '.manifest.release.json', 'utf8'));
assert.equal(release.sourceIdentity.dirty, false);
const digest = (file, algorithm = 'sha256') => createHash(algorithm).update(fs.readFileSync(file)).digest('hex');
const fixture = isolatedEulaFixture(authorization);
const { data } = fixture;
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
  MC001_DATA_DIR: data, MC001_SHELL_NONCE: fixture.nonce, MC001_PORT: '0', MC001_TOKEN: token, MC001_JAVA_ROOTS: jdkHome,
};
const wait = async (fn, ms = 60000) => {
  const end = Date.now() + ms;
  do { const ret = await fn(); if (ret) return ret; await pause(200); } while (Date.now() < end);
  throw new Error(`Timed out in ${phase}`);
};
const req = async (href, method = 'GET', body, status = 200) => {
  const ans = await fetch(`http://127.0.0.1:${port}${href}`, {
    method, headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(body?.action === 'stop' ? 70_000 : 45_000), redirect: 'error',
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
  assert.ok(game >= 30000);
  phase = 'inspect';
  const { planId, plan } = await req('/api/v1/imports/inspect','POST',{inboxName:'fixture.mrpack'});
  assert.deepEqual(plan.blockers,[]);
  phase = 'online pack import';
  const queued = await req('/api/v1/imports','POST',{planId,confirm:true,name:'Fabric isolated acceptance',port:game},202);
  const imported = await op(queued.operation.id);
  uri = '/api/v1/instances/' + imported.result.instanceId;
  const instance = (await req(uri)).instance;
  assert.equal(instance.id, imported.result.instanceId);
  const { root: instanceRoot } = fixture.inspect(instance.id);
  assert.equal(instance.core.loaderVersion,'0.16.10');
  assert.equal(instance.mcVersion, '1.21.4');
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
  const blocked = await req(uri+'/startup-eligibility');
  assert.equal(blocked.eligibility, 'blocked');
  assert.equal(blocked.checks.find(c => c.code === 'EULA_CONSENT_PRESENT')?.ok, false);
  fs.writeFileSync(path.join(instanceRoot,'server.properties'), [
    'server-ip=127.0.0.1',`server-port=${game}`,'online-mode=false','enable-rcon=false','enable-query=false',
    'white-list=true','enforce-whitelist=true','view-distance=3','simulation-distance=3','',
  ].join('\n'), { mode:0o600 });
  await fixture.confirm(instance.id, daemon, token);
  const eligible = await req(uri+'/startup-eligibility');
  assert.equal(eligible.eligibility,'ready');
  const mcJar = path.join(instanceRoot, '.fabric/server/1.21.4-server.jar');
  const prepare = async retainedTempBytes => {
    const url = uri + '/core/fabric-server/';
    const { plan } = await req(url + 'plan', 'POST', {});
    assert.equal(plan.sha1, '4707d00eb834b446575d89a61a11b5d548d8c001');
    assert.equal(plan.size, 56880250);
    assert.equal(plan.gameVersion, instance.mcVersion);
    assert.equal(plan.receiptId, eligible.receipt.id);
    assert.equal(plan.ready, false);
    assert.equal(plan.retainedTempBytes, retainedTempBytes);
    const { operation } = await req(url + 'prepare', 'POST', { confirm: true, fingerprint: plan.fingerprint }, 202);
    assert.equal(operation.kind, 'core.fabric.prepare');
    const completed = await op(operation.id);
    assert.equal(completed.instanceId, instance.id);
    assert.equal(fs.realpathSync(mcJar), mcJar);
    assert.equal(digest(mcJar, 'sha1'), plan.sha1);
    assert.equal(digest(launcher), report.launcher.sha256);
    assert.equal((await req(uri)).instance.state, 'stopped');
    return { sha1: plan.sha1, bytes: plan.size };
  };
  if (process.env.MC001_FABRIC_TEST_PREPARE === '1') {
    phase = 'prepare official server before startup';
    report.prepared = await prepare();
  }
  // The official launcher may fetch the entire Mojang server plus its
  // libraries on first boot. Keep the readiness checks, allow a cold cache.
  phase = 'first start';
  const firstStart = Date.now();
  const started = await req(uri+'/actions','POST',{action:'start',trustJar:true,coreReceiptId:eligible.receipt.id});
  pid = started.result.pid;
  let nextHealthCheck = firstStart;
  await wait(async () => {
    if (Date.now() >= nextHealthCheck) {
      nextHealthCheck = Date.now() + 2000;
      const current = (await req(uri)).instance;
      if (current.state === 'crashed' || current.state === 'stopped') {
        // A failed download can exit before latest.log ever exists. Report
        // that failure immediately. Only skip shutdown for a proven exit.
        try { process.kill(pid, 0); } catch (error) {
          if (error.code === 'ESRCH') stopped = true;
        }
        report.startupExit = current.exitDiagnosis?.code ?? current.state;
        throw new Error('process exited before readiness: ' + report.startupExit);
      }
    }
    try {
      const log = fs.readFileSync(path.join(instanceRoot,'logs','latest.log'),'utf8');
      return /Done \([^)]+\)! For help/.test(log) && log.includes('Loading Minecraft 1.21.4 with Fabric Loader 0.16.10') && log.includes('Loaded configuration file for Lithium');
    } catch { return false; }
  },900_000);
  report.firstStartMs = Date.now() - firstStart;
  const listeners = execFileSync('/usr/sbin/lsof',['-nP','-a','-p',String(pid),'-iTCP','-sTCP:LISTEN','-Fn'],{encoding:'utf8'});
  assert.deepEqual(listeners.split('\n').filter(line=>line.startsWith('n')),[`n127.0.0.1:${game}`]);
  const players = await wait(async () => {
    const { metrics } = await req(uri+'/metrics');
    return metrics.players.online === 0 && metrics.players.max > 0 ? metrics.players : null;
  }, 20000);
  report.ready = { java:runtime.version, pid, game, loader:'0.16.10', loadedLithium:true, players };
  phase = 'stop';
  const { result: stop } = await req(uri+'/actions','POST',{action:'stop',graceful:true,timeoutMs:60000});
  assert.ok(stop.stopped && stop.graceful && stop.save === 'confirmed');
  report.stop = stop;
  stopped = true;
  assert.equal((await req(uri)).instance.state,'stopped');
  if (process.env.MC001_FABRIC_TEST_FAILURE === '1') {
    // Metadata only, no classes or executable payload. Every file is in this run's disposable root.
    phase = 'deliberately missing Fabric dependency';
    const audit = async count => {
      const result = (await req(uri + '/components/fabric-audit', 'POST', {})).audit;
      assert.equal(result.scanned, count);
      assert.equal(result.recognized, count);
      assert.equal(result.skipped, 0);
      assert.ok(result.nested > 0);
      assert.equal(result.incomplete, false);
      return result;
    };
    // C2ME bundles an optional module for newer Java. It cannot be the
    // top-level cause of a failure in this known-working Java 21 pack.
    const baseline = await audit(serverFiles.length);
    assert.equal(baseline.issuesTotal, 0);
    const descriptor = path.join(data, 'imports', 'fabric.mod.json');
    const probe = path.join(instanceRoot, 'mods', 'blockisle-diagnostic-fixture.jar');
    const missingId = 'blockisle_missing_reference';
    fs.writeFileSync(descriptor, JSON.stringify({
      schemaVersion: 1, id: 'blockisle_test_mod', version: '1.0.0', environment: 'server',
      depends: { [missingId]: '>=1.0.0' },
    }), { flag: 'wx', mode: 0o600 });
    assert.equal(fs.realpathSync(path.dirname(probe)), path.join(instanceRoot, 'mods'));
    const archive = execFileSync('/usr/bin/zip', ['-q', '-j', '-', descriptor], { env: { PATH: '/usr/bin:/bin' } });
    fs.writeFileSync(probe, archive, { flag: 'wx', mode: 0o600 });
    const problem = await audit(serverFiles.length + 1);
    assert.equal(problem.issuesTotal, 1);
    const [item] = problem.issues;
    assert.equal(item.kind, 'missing');
    assert.equal(item.modId, 'blockisle_test_mod');
    assert.equal(item.dependency, missingId);
    assert.equal(item.required, '>=1.0.0');
    assert.equal(digest(probe), createHash('sha256').update(archive).digest('hex'));
    assert.equal((await req(uri)).instance.state, 'stopped');
    const launch = async () => {
      const plan = await req(uri + '/startup-eligibility');
      const result = await req(uri + '/actions', 'POST', {
        action: 'start', trustJar: true, coreReceiptId: plan.receipt.id,
      });
      pid = result.result.pid;
      stopped = false;
      assert.ok(Number.isSafeInteger(pid) && pid > 1);
    };
    await launch();
    const failed = await wait(async () => {
      const { instance } = await req(uri);
      assert.notEqual(instance.state, 'stopped');
      return instance.state === 'crashed' && instance;
    });
    stopped = true;
    const clue = failed.exitDiagnosis;
    assert.equal(clue?.code, 'mod-conflict');
    assert.ok(clue.scanned >= 1 && clue.scanned <= 500 && clue.seq > 0);
    assert.deepEqual(Object.keys(clue).sort(), ['code', 'exitedAtMs', 'partial', 'scanned', 'seq']);
    assert.ok(!JSON.stringify(await req('/api/v1/instances')).includes('exitDiagnosis'));
    const { items } = await req(uri + '/logs?cursor=0');
    assert.ok(items.some(item => item.line.includes(missingId)));
    assert.ok(items.some(item => item.seq === clue.seq && /[Ii]ncompatible/.test(item.line)));

    phase = 'confirm a stopped repair without a clean save claim';
    const { repairRevision: revision } = (await req(uri)).instance;
    assert.match(revision, /^[a-f0-9]{32}$/);
    const repair = await req(uri + '/actions', 'POST', { action: 'prepare-repair', confirm: true, revision });
    assert.deepEqual(repair.result, { state: 'stopped', save: 'unconfirmed' });
    const maintenance = (await req(uri)).instance;
    assert.equal(maintenance.stateReason, 'repair-after-crash');
    assert.equal(maintenance.exitDiagnosis, undefined);
    assert.equal(maintenance.repairRevision, undefined);
    assert.ok(fs.existsSync(probe));
    report.repair = repair.result;

    // Test recovery without relying on a real network outage. Keep the
    // verified original and a distinct synthetic temp, both in this fixture.
    let retained;
    if (report.prepared) {
      phase = 'preserve an interrupted launcher download';
      assert.equal(fs.realpathSync(mcJar), mcJar);
      assert.equal(digest(mcJar, 'sha1'), report.prepared.sha1);
      const original = path.join(data, 'imports', 'before-repair.jar');
      assert.equal(fs.existsSync(original), false);
      fs.renameSync(mcJar, original);
      const tmp = mcJar + '.tmp';
      const marker = randomBytes(65537);
      fs.writeFileSync(tmp, marker, { flag: 'wx', mode: 0o600 });
      const stamp = () => {
        const { dev, ino, size, mode, ctimeNs, mtimeNs } = fs.lstatSync(tmp, { bigint: true });
        assert.equal(digest(tmp), createHash('sha256').update(marker).digest('hex'));
        return { dev, ino, size, mode, ctimeNs, mtimeNs };
      };
      const before = stamp();
      retained = () => {
        assert.deepEqual(stamp(), before);
        assert.equal(digest(mcJar, 'sha1'), report.prepared.sha1);
        assert.equal(digest(original), digest(mcJar));
        assert.notEqual(fs.statSync(mcJar).ino, fs.statSync(original).ino);
      };
      await prepare(marker.length);
      retained();
      report.preserved = { syntheticTempBytes: marker.length, prepared: true };
    }

    phase = 'healthy Fabric relaunch';
    fs.unlinkSync(probe);
    const repaired = await audit(serverFiles.length);
    assert.deepEqual(repaired, baseline);
    report.audit = { scanned: baseline.scanned, nested: baseline.nested, missing: true, repaired: true };
    await launch();
    await wait(async () => {
      const { instance } = await req(uri);
      assert.notEqual(instance.state, 'crashed');
      assert.equal(instance.exitDiagnosis, undefined);
      if (instance.state !== 'running') return false;
      const { metrics } = await req(uri + '/metrics');
      return metrics.players.online === 0 && metrics.players.max > 0;
    }, 90000);
    const { result } = await req(uri + '/actions', 'POST', { action: 'stop', graceful: true, timeoutMs: 60000 });
    assert.ok(result.stopped && result.graceful && result.save === 'confirmed');
    stopped = true;
    const ended = (await req(uri)).instance;
    assert.equal(ended.state, 'stopped');
    assert.equal(ended.exitDiagnosis, undefined);
    if (retained) {
      retained();
      report.preserved.afterRestart = true;
    }
    report.diagnosis = { code: clue.code, scanned: clue.scanned, logMatched: true, recovery: true };
  }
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
    try {
      const reply = await req(uri+'/actions','POST',{action:'stop',graceful:true,timeoutMs:60000});
      if (!reply.result?.stopped) report.stopFailed = true;
    } catch { report.stopFailed = true; }
  }
  if (daemon?.exitCode === null && daemon?.signalCode === null) {
    // A slow game may still be saving after the daemon's first graceful
    // shutdown window. Ask our own daemon again instead of waiting forever.
    const exited = once(daemon,'exit').then(() => true);
    for (let i = 0; i < 6 && daemon.exitCode == null && daemon.signalCode == null; ++i) {
      daemon.kill('SIGTERM');
      if (await Promise.race([exited, pause(65_000, false, { ref: false })])) break;
    }
    if (daemon.exitCode == null && daemon.signalCode == null) {
      report.stopFailed = true;
      report.daemonExitUnconfirmed = daemon.pid;
      process.exitCode = 1;
      // Preserve the test data. Do not terminate a JVM during a world save.
      daemon.unref();
    }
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
