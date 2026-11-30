// Run both supported loader builds through the actual product API with
// an isolated profile, official source network access and explicit test EULA.
import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';

const [authorization, launcher, legacyLauncher] = process.argv.slice(2);
assert.equal(authorization, '--authorized-loader-test-eula');
const java = fs.realpathSync(launcher);
const java17 = legacyLauncher ? fs.realpathSync(legacyLauncher) : null;
const repo = fileURLToPath(new URL('../../', import.meta.url));
const app = process.env.MC001_LOADER_TEST_APP ? fs.realpathSync(process.env.MC001_LOADER_TEST_APP) : null;
const backend = app ? path.join(app, 'Contents/Resources/backend') : path.join(repo, 'backend');
const git = (...args) => execFileSync('git', args, { cwd: repo, encoding: 'utf8' }).trim();
const revision = git('rev-parse', 'HEAD');
const dirty = Boolean(git('status', '--porcelain'));
let treeHash = null;
if (app) {
  assert.equal(fs.realpathSync(process.execPath), path.join(app, 'Contents/Resources/runtime/node'));
  const released = JSON.parse(fs.readFileSync(app + '.manifest.release.json'));
  assert.equal(released.sourceIdentity.commit, revision);
  assert.equal(released.sourceIdentity.dirty, false);
  assert.equal(dirty, false);
  treeHash = released.artifact.treeHash;
}
const { MANAGED_LOADER_MANIFEST, managedLoaderSpec } = await import(pathToFileURL(path.join(backend, 'runtime/managed-loader-spec.js')));
const RIPE = /Done \([^)]+\)! For help/;
const sha256 = file => createHash('sha256').update(fs.readFileSync(file)).digest('hex');

async function until(label, read, ms = 30000) {
  const end = performance.now() + ms;
  do {
    const result = await read();
    if (result) return result;
    await delay(200);
  } while (performance.now() < end);
  throw Error('Timed out waiting for ' + label);
}

async function availablePort() {
  const server = net.createServer();
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const { port } = server.address();
  await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  if (port >= 30000) return port;
  return availablePort();
}

function portHasNoListener(port) {
  if (!port) return true;
  const probe = spawnSync('/usr/sbin/lsof', ['-nP', '-a', '-iTCP:' + port, '-sTCP:LISTEN'], { encoding: 'utf8' });
  return probe.status === 1 && !probe.stdout.trim() && !probe.stderr.trim();
}

async function acceptance(source) {
  const spec = managedLoaderSpec(source, '26.3');
  const data = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'mc001-managed-loader-')));
  const token = randomBytes(32).toString('hex');
  const env = {
    PATH: '/usr/bin:/bin:/usr/sbin:/sbin', LANG: 'en_US.UTF-8',
    MC001_DATA_DIR: data, MC001_PORT: '0', MC001_TOKEN: token,
    MC001_JAVA_ROOTS: [java, java17].filter(Boolean).map(bin => path.dirname(path.dirname(bin))).join(':'),
  };
  const info = { revision, dirty, treeHash, source, gameVersion: spec.gameVersion, build: spec.build, phase: 'preparation' };
  let daemon;
  let apiPort;
  let gamePort;
  let prefix;
  let gamePid;
  let stopped = false;
  let owned = true;

  async function request(route, method = 'GET', input, status = 200) {
    const response = await fetch('http://127.0.0.1:' + apiPort + '/api/v1' + route, {
      method, headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
      body: input === undefined ? undefined : JSON.stringify(input), signal: AbortSignal.timeout(30_000),
    });
    const value = await response.json();
    if (status !== null) assert.equal(response.status, status, route + ' ' + JSON.stringify(value.error ?? {}));
    return { status: response.status, ...value };
  }

  try {
    gamePort = await availablePort();
    daemon = spawn(process.execPath, [path.join(backend, 'server/main.js')], { cwd: data, env, stdio: 'ignore' });
    apiPort = await until('daemon', () => {
      if (daemon.exitCode !== null || daemon.signalCode !== null) throw Error('backend process exited');
      try {
        const current = JSON.parse(fs.readFileSync(path.join(data, 'daemon.json')));
        return current.pid === daemon.pid ? current.port : null;
      } catch { return null; }
    });
    const game = (await request('/instances', 'POST', { name: source + ' isolated QA', mcVersion: spec.gameVersion, core: source, port: gamePort }, 201)).instance;
    const peer = (await request('/instances', 'POST', { name: 'Unchanged peer', mcVersion: '26.3', core: 'vanilla', port: null }, 201)).instance;
    const peerMarker = path.join(data, 'instances', peer.id, 'no-change');
    fs.writeFileSync(peerMarker, 'protected peer\n');
    const peerHash = sha256(peerMarker);
    const root = path.join(data, 'instances', game.id);
    prefix = '/instances/' + game.id;
    if (java17) {
      const incompatible = (await request('/runtimes/import', 'POST', { absPath: java17, consentToProbeJava: true }, 201)).runtime;
      const refused = await request(prefix + '/java-binding', 'PUT', { runtimeId: incompatible.id, confirm: true }, 409);
      assert.equal(refused.error.code, 'JAVA_VERSION_MAJOR_MISMATCH');
      info.wrongJavaRejected = true;
    }
    const registered = (await request('/runtimes/import', 'POST', { absPath: java, consentToProbeJava: true }, 201)).runtime;
    assert.equal(registered.major, spec.javaMajor);
    await request(prefix + '/java-binding', 'PUT', { runtimeId: registered.id, confirm: true });
    info.java = { major: registered.major, version: registered.version, arch: registered.arch };

    info.phase = 'plan and confirm';
    const plan = (await request(prefix + '/core/plan', 'POST', { source, gameVersion: spec.gameVersion })).plan;
    assert.equal(plan.executable, true);
    assert.equal(plan.requiresInstallerTrust, true);
    assert.equal(plan.javaMajor, spec.javaMajor);
    assert.equal(plan.artifact.url, spec.installerUrl);
    assert.equal(plan.artifact.hashes.sha1, spec.installerSha1);
    const input = { source, gameVersion: spec.gameVersion, build: spec.build, confirm: true, installerTrusted: true,
      downloadOnly: false, expectedSha1: spec.installerSha1 };
    const noTrust = await request(prefix + '/core', 'POST', { ...input, installerTrusted: false }, 428);
    assert.equal(noTrust.error.code, 'INSTALLER_TRUST_REQUIRED');
    const wrongSha = await request(prefix + '/core', 'POST', { ...input, expectedSha1: '0'.repeat(40) }, null);
    assert.ok(wrongSha.status >= 400 || wrongSha.status === 202);
    if (wrongSha.status === 202) {
      await until('rejecting stale installer plan', async () => {
        const record = (await request('/operations/' + wrongSha.operation.id)).operation;
        assert.notEqual(record.state, 'succeeded');
        return record.state === 'failed' ? record : null;
      });
    }
    assert.ok(!fs.existsSync(path.join(root, MANAGED_LOADER_MANIFEST)));

    info.phase = 'prepare official loader installation';
    const accepted = (await request(prefix + '/core', 'POST', input, 202)).operation;
    let pendingPhase = null;
    const terminal = await until('installation', async () => {
      const op = (await request('/operations/' + accepted.id)).operation;
      if (op.progress?.phase !== pendingPhase) {
        pendingPhase = op.progress?.phase;
        if (pendingPhase) process.stderr.write(source + ' ' + pendingPhase + '\n');
      }
      if (['failed', 'cancelled'].includes(op.state)) throw Error(JSON.stringify(op.error));
      return op.state === 'succeeded' ? op : null;
    }, 540_000);
    assert.equal(terminal.kind, 'core.installer.install');
    const manifestFile = path.join(root, MANAGED_LOADER_MANIFEST);
    const manifest = JSON.parse(fs.readFileSync(manifestFile));
    assert.equal(manifest.source, source);
    assert.equal(manifest.loaderVersion, spec.build);
    assert.equal(manifest.javaMajor, spec.javaMajor);
    assert.equal(manifest.argsFile, spec.argsFile);
    assert.equal(manifest.files.find(file => file.path === spec.argsFile)?.sha256, spec.argsSha256);
    assert.equal(fs.existsSync(path.join(root, 'run.sh')), false);
    assert.equal(fs.existsSync(path.join(root, 'user_jvm_args.txt')), false);
    assert.equal(fs.readFileSync(path.join(root, 'eula.txt'), 'utf8'), 'eula=false\n');
    const prepared = (await request(prefix)).instance;
    assert.equal(prepared.core.loader, source);
    assert.equal(prepared.core.loaderVersion, spec.build);
    info.install = { verifiedOfficialInstaller: spec.installerSha256, manifestSha256: sha256(manifestFile),
      manifestFiles: manifest.files.length, operationId: accepted.id, autoStarted: false };

    info.phase = 'EULA and receipt';
    fs.writeFileSync(path.join(root, 'server.properties'), [
      'server-ip=127.0.0.1', 'server-port=' + gamePort, 'level-name=world',
      'level-type=minecraft:flat', 'online-mode=false', 'enable-rcon=false', 'enable-query=false',
      'view-distance=3', 'simulation-distance=3', '',
    ].join('\n'), { mode: 0o600 });
    const gated = await request(prefix + '/startup-eligibility');
    assert.equal(gated.eligibility, 'blocked');
    assert.equal(gated.receipt.artifactSha256, info.install.manifestSha256);
    const launchInput = { action: 'start', trustJar: true, coreReceiptId: gated.receipt.id };
    const noEula = await request(prefix + '/actions', 'POST', launchInput, 409);
    assert.equal(noEula.error.code, 'EULA_REQUIRED');
    fs.writeFileSync(path.join(root, 'eula.txt'), 'eula=true\n', { flag: 'wx', mode: 0o600 });
    const ceremony = path.join(backend, 'runtime/eula-consent-cli.mjs');
    const armed = JSON.parse(execFileSync(process.execPath, [ceremony, 'arm', game.id], { env, stdio: ['ignore', 'pipe', 'ignore'] }));
    execFileSync(process.execPath, [ceremony, 'record', game.id, '--nonce', armed.nonce, '--confirm', armed.phrase,
      '--by', 'authorized-isolated-test'], { env, stdio: 'ignore' });
    assert.equal((await request(prefix + '/startup-eligibility')).eligibility, 'ready');
    const dataFile = path.join(spec.shim ? root : path.dirname(manifestFile), manifest.argsFile);
    const original = fs.readFileSync(dataFile);
    const mode = fs.statSync(dataFile).mode & 0o777;
    fs.chmodSync(dataFile, mode | 0o200);
    try {
      fs.appendFileSync(dataFile, '\n');
      const altered = await request(prefix + '/actions', 'POST', launchInput, 409);
      assert.equal(altered.error.details.code, 'CORE_LOADER_UNVERIFIED');
      info.changedArgumentFileRejected = true;
    } finally {
      fs.writeFileSync(dataFile, original);
      fs.chmodSync(dataFile, mode);
    }

    info.phase = 'managed server start and readiness';
    gamePid = (await request(prefix + '/actions', 'POST', launchInput)).result.pid;
    assert.ok(Number.isInteger(gamePid));
    const ready = await until('actual Minecraft Ready', async () => {
      const { items } = await request(prefix + '/logs?limit=200');
      if ((await request(prefix)).instance.state === 'crashed') {
        throw Error('server crashed ' + items.slice(-12).map(entry => entry.line).join('\n'));
      }
      return items.find(entry => RIPE.test(entry.line));
    }, 105_000);
    const listeners = execFileSync('/usr/sbin/lsof', ['-nP', '-a', '-p', String(gamePid), '-iTCP', '-sTCP:LISTEN', '-Fn'], { encoding: 'utf8' });
    assert.deepEqual(listeners.split('\n').filter(line => line.startsWith('n')), ['n127.0.0.1:' + gamePort]);
    const status = await until('real Minecraft status', async () => {
      const { metrics } = await request(prefix + '/metrics');
      return metrics.players?.online === 0 && metrics.players.max > 0 ? metrics.players : null;
    }, 25_000);
    info.ready = { line: ready.line, pid: gamePid, port: gamePort, players: status };
    assert.ok((await request(prefix + '/actions', 'POST', { action: 'stop' })).result.stopped);
    stopped = true;
    assert.equal((await request(prefix)).instance.state, 'stopped');
    assert.equal(sha256(peerMarker), peerHash);
    assert.equal((await request('/instances/' + peer.id)).instance.state, 'stopped');
    info.peerUnchanged = true;
    info.phase = 'complete';
  } catch (error) {
    info.error = String(error?.message ?? error).replaceAll(data, '<fixture>');
    if (gamePid && prefix) {
      try {
        const { items } = await request(prefix + '/logs?limit=30');
        info.logTail = items.map(entry => entry.line.replaceAll(data, '<fixture>'));
      } catch { /* retain the original error */ }
    }
  } finally {
    if (gamePid && prefix && !stopped) {
      try { stopped = (await request(prefix + '/actions', 'POST', { action: 'stop' })).result.stopped; }
      catch { /* The owning daemon also stops its child on termination. */ }
    }
    if (daemon?.exitCode === null && daemon?.signalCode === null) {
      daemon.kill('SIGTERM');
      try { await until('owned daemon exit', () => daemon.exitCode !== null || daemon.signalCode !== null, 18000); }
      catch {
        owned = false;
        daemon.kill('SIGKILL');
        await until('owned daemon force exit', () => daemon.exitCode !== null || daemon.signalCode !== null, 5000);
      }
    }
    const allPortsClosed = portHasNoListener(apiPort) && portHasNoListener(gamePort);
    if (allPortsClosed && owned) {
      const clear = root => {
        fs.chmodSync(root, 0o700);
        for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
          if (entry.isDirectory()) clear(path.join(root, entry.name));
        }
      };
      clear(data);
      fs.rmSync(data, { recursive: true, force: true });
    }
    info.cleanup = { daemonPortReleased: portHasNoListener(apiPort), gamePortReleased: portHasNoListener(gamePort), rootRemoved: !fs.existsSync(data) };
    info.passed = info.phase === 'complete' && Object.values(info.cleanup).every(Boolean);
  }
  console.log(JSON.stringify(info));
  return info.passed;
}

const variants = (process.env.MC001_LOADER_SOURCES ?? 'forge,neoforge').split(',');
assert.ok(variants.length && variants.every(source => ['forge','neoforge'].includes(source)));
for (const source of variants) {
  if (!await acceptance(source)) process.exitCode = 1;
}
