// Run exact supported loader builds through the actual product API with
// an isolated profile, official source network access and explicit test EULA.
import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import { isolatedEulaFixture } from './isolated-eula.mjs';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';

const [authorization, launcher, legacyLauncher] = process.argv.slice(2);
assert.equal(authorization, '--authorized-loader-test-eula');
const java = fs.realpathSync(launcher);
const incompatibleJava = legacyLauncher ? fs.realpathSync(legacyLauncher) : null;
const repo = fileURLToPath(new URL('../../', import.meta.url));
const app = process.env.MC001_LOADER_TEST_APP ? fs.realpathSync(process.env.MC001_LOADER_TEST_APP) : null;
const backend = app ? path.join(app, 'Contents/Resources/backend') : path.join(repo, 'backend');
const git = (...args) => execFileSync('git', args, { cwd: repo, encoding: 'utf8' }).trim();
const revision = git('rev-parse', 'HEAD');
const dirty = Boolean(git('status', '--porcelain'));
let treeHash = null;
if (app) {
  assert.equal(fs.realpathSync(process.execPath), path.join(app, 'Contents/Resources/runtime/node'));
  assert.equal(dirty, false);
  const proofPath = process.env.MC001_LOADER_INSTALLER_PROOF;
  const manifest = fs.readFileSync(path.join(app, 'Contents/Resources/BUILD_MANIFEST.json'));
  const identity = JSON.parse(manifest);
  assert.equal(identity.sourceIdentity.commit, revision);
  assert.equal(identity.sourceIdentity.dirty, false);
  const manifestHash = createHash('sha256').update(manifest).digest('hex');
  if (proofPath) {
    // A mounted release DMG has no build-directory sidecar. Its independently
    // verified installer record must bind to this app and this exact revision.
    const proof = JSON.parse(fs.readFileSync(proofPath));
    assert.equal(proof.nativeNodeTest, true);
    assert.equal(proof.manifest, manifestHash);
    assert.equal(proof.arch, process.arch);
    assert.equal(proof.commit, revision);
    assert.equal(proof.version, identity.appVersion);
    treeHash = proof.tree;
  } else {
    const released = JSON.parse(fs.readFileSync(app + '.manifest.release.json'));
    assert.equal(released.sourceIdentity.commit, revision);
    assert.equal(released.sourceIdentity.dirty, false);
    assert.equal(released.artifact.manifestSha256, manifestHash);
    treeHash = released.artifact.treeHash;
  }
  assert.match(treeHash, /^[0-9a-f]{64}$/);
}
const { MANAGED_LOADER_MANIFEST, managedLoaderSpec } = await import(pathToFileURL(path.join(backend, 'runtime/managed-loader-spec.js')));
const { loaderLibraries, serverMappings } = await import(pathToFileURL(path.join(backend, 'sources/loader-library-pins.mjs')));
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

// Even on a warm install the complete dependency stage may fit between
// two polls. Observe the same scoped progress stream as the console.
async function observeCopies(apiPort, token, signal) {
  const stream = await fetch('http://127.0.0.1:' + apiPort + '/api/v1/events?topics=operation.progress', {
    headers: { authorization: 'Bearer ' + token, accept: 'text/event-stream' }, redirect: 'error', signal,
  });
  assert.equal(stream.status, 200);
  const snapshots = new Map();
  let failure;
  const reading = (async () => {
    let buffer = '';
    // Keep cancellation attached to the reader as well. A long install
    // can outlive fetch's request object. Aborting must still wake an idle
    // read before we wait for it and then shut down the daemon.
    for await (const chunk of stream.body.pipeThrough(new TextDecoderStream(), { signal })) {
      const frames = (buffer + chunk).split('\n\n');
      buffer = frames.pop();
      for (const frame of frames) {
        const line = frame.split('\n').find(row => row.startsWith('data: '));
        if (!line) continue;
        const { instanceId, data } = JSON.parse(line.slice(6));
        if (data?.kind !== 'core.installer.install' || !data.progress) continue;
        const { phase, libraryCount, libraryVerified, libraryReused } = data.progress;
        if (!libraryCount && phase !== 'installing') continue;
        const key = data.operationId;
        const previous = snapshots.get(key);
        if (phase === 'installing') {
          assert.deepEqual([libraryCount, libraryVerified, libraryReused], [0, 0, 0]);
          if (previous) previous.reset = true;
          continue;
        }
        assert.equal(phase, 'downloading');
        assert.ok([libraryCount, libraryVerified, libraryReused].every(Number.isSafeInteger));
        assert.ok(libraryVerified >= (previous?.verified ?? 0) && libraryVerified <= libraryCount);
        assert.ok(libraryReused >= (previous?.reused ?? 0) && libraryReused <= libraryVerified);
        snapshots.set(key, { instanceId, total: libraryCount, verified: libraryVerified, reused: libraryReused });
      }
    }
  })().catch(error => { if (!signal.aborted) failure = error; });
  return { reading, summary(id, instanceId, total, reused) {
    if (failure) throw failure;
    const row = snapshots.get(id);
    assert.deepEqual(row, { instanceId, total, verified: total, reused, reset: true });
    return { verified: row.verified, reused: row.reused, reset: row.reset };
  } };
}

async function acceptance(source) {
  const gameVersion = process.env.MC001_LOADER_GAME_VERSION ?? '26.3';
  const spec = managedLoaderSpec(source, gameVersion);
  assert.ok(spec, 'Unsupported managed release');
  const mapping = serverMappings(spec);
  const fixture = isolatedEulaFixture(authorization);
  const { data } = fixture;
  const token = randomBytes(32).toString('hex');
  const env = {
    PATH: '/usr/bin:/bin:/usr/sbin:/sbin', LANG: 'en_US.UTF-8',
    HOME: path.join(data, 'home'), TMPDIR: path.join(data, 'tmp'),
    MC001_DATA_DIR: data, MC001_SHELL_NONCE: fixture.nonce, MC001_PORT: '0', MC001_TOKEN: token,
    MC001_JAVA_ROOTS: [java, incompatibleJava].filter(Boolean).map(bin => path.dirname(path.dirname(bin))).join(':'),
  };
  const info = { revision, dirty, treeHash, source, gameVersion: spec.gameVersion, build: spec.build, phase: 'preparation' };
  let daemon;
  let apiPort;
  let gamePort;
  let prefix;
  let gamePid;
  let stopped = false;
  let owned = true;
  const watching = new AbortController();
  let copies;

  async function request(route, method = 'GET', input, status = 200) {
    const response = await fetch('http://127.0.0.1:' + apiPort + '/api/v1' + route, {
      method, headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
      body: input === undefined ? undefined : JSON.stringify(input), signal: AbortSignal.timeout(input?.action === 'restart' ? 110_000 : input?.action === 'stop' ? 70_000 : 45_000), redirect: 'error',
    });
    const value = await response.json();
    if (status !== null) assert.equal(response.status, status, route + ' ' + JSON.stringify(value.error ?? {}));
    return { status: response.status, ...value };
  }

  try {
    for (const dir of [env.HOME, env.TMPDIR]) fs.mkdirSync(dir, { mode: 0o700 });
    gamePort = await availablePort();
    daemon = spawn(process.execPath, [path.join(backend, 'server/main.js')], { cwd: data, env, stdio: 'ignore' });
    apiPort = await until('daemon', () => {
      if (daemon.exitCode !== null || daemon.signalCode !== null) throw Error('backend process exited');
      try {
        const current = JSON.parse(fs.readFileSync(path.join(data, 'daemon.json')));
        return current.pid === daemon.pid ? current.port : null;
      } catch { return null; }
    });
    const game = (await request('/instances', 'POST', { name: source === 'forge' ? '白桦林' : '落日峡谷', mcVersion: spec.gameVersion, core: source, port: gamePort }, 201)).instance;
    const peer = (await request('/instances', 'POST', { name: 'Unchanged peer', mcVersion: '26.3', core: 'vanilla', port: null }, 201)).instance;
    const peerMarker = path.join(data, 'instances', peer.id, 'no-change');
    fs.writeFileSync(peerMarker, 'protected peer\n');
    const peerHash = sha256(peerMarker);
    const { root } = fixture.inspect(game.id);
    prefix = '/instances/' + game.id;
    if (incompatibleJava) {
      const incompatible = (await request('/runtimes/import', 'POST', { absPath: incompatibleJava, consentToProbeJava: true }, 201)).runtime;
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

    await request('/transfers/preferences', 'PUT', { parallelism: 4 });
    const warm = process.env.MC001_LOADER_WARM_CACHE === '1';
    if (warm) {
      info.phase = 'prepare verified Vanilla library entry';
      const library = '/sources/core-library';
      const selection = { source: 'mojang', gameVersion: spec.gameVersion, build: spec.gameVersion };
      const { plan } = await request(library + '/plan', 'POST', selection);
      assert.equal(plan.artifact.hashes.sha1, spec.vanilla.sha1);
      const { operation } = await request(library, 'POST', { ...selection, expectedKey: plan.key, confirm: true }, 202);
      await until('library download', async () => {
        const op = (await request('/operations/' + operation.id)).operation;
        if (['failed', 'cancelled'].includes(op.state)) throw Error(JSON.stringify(op.error));
        return op.state === 'succeeded';
      }, 600_000);
      const verified = await request(library + '/' + plan.key + '/verify', 'POST', {});
      assert.equal(verified.verified, true);
      assert.equal(verified.sha256, spec.vanilla.sha256);
    }
    const libraries = loaderLibraries(spec);
    const external = libraries.filter(entry => !entry.bundled);
    const expectedInputs = { 'forge@26.3': 49, 'neoforge@26.3': 30, 'forge@1.20.1': 63, 'neoforge@1.21.1': 70 };
    assert.equal(libraries.length, expectedInputs[source + '@' + gameVersion]);
    const cacheFile = entry => path.join(data, 'cache', 'loader-libraries', entry.sha256, 'blob');
    const stats = file => fs.lstatSync(file, { bigint: true });
    const sameFile = (a, b) => b.ino === a.ino && b.dev === a.dev && b.mtimeNs === a.mtimeNs;
    const staged = new Map();
    const libraryStats = info.libraries = {
      count: libraries.length, external: external.length,
      externalBytes: external.reduce((sum, entry) => sum + entry.size, 0),
      lastObservedIndex: 0, unchangedExternal: 0,
    };
    const started = performance.now();
    info.prefetch = { warm, stages: [], peakConnections: 0, bytesObserved: 0, resumedBytes: 0 };
    info.phase = 'prepare official loader installation';
    copies = await observeCopies(apiPort, token, watching.signal);
    const accepted = (await request(prefix + '/core', 'POST', input, 202)).operation;
    let pendingPhase = null;
    let stagedServer;
    const terminal = await until('installation', async () => {
      const op = (await request('/operations/' + accepted.id)).operation;
      if (op.progress?.phase !== pendingPhase) {
        pendingPhase = op.progress?.phase;
        info.prefetch.stages.push({ phase: pendingPhase, ms: Math.round(performance.now() - started) });
        if (pendingPhase) process.stderr.write(source + ' ' + pendingPhase + '\n');
      }
      if (pendingPhase === 'downloading') {
        if (op.progress?.libraryCount) {
          assert.equal(op.progress.libraryCount, libraries.length);
          assert.ok(op.progress.libraryIndex >= 1 && op.progress.libraryIndex <= libraries.length);
          const n = op.progress.libraryIndex;
          if (libraryStats.lastObservedIndex !== n) process.stderr.write(source + ' library ' + n + '/' + libraries.length + '\n');
          libraryStats.lastObservedIndex = n;
        } else if (op.progress?.total === spec.vanilla.size) {
          info.prefetch.sawServerDownload = true;
        }
        const transfers = (await request('/transfers')).items;
        const current = transfers.find(row => row.id === accepted.id);
        if (current?.total === spec.vanilla.size) {
          info.prefetch.peakConnections = Math.max(info.prefetch.peakConnections, current.connections);
          info.prefetch.bytesObserved = Math.max(info.prefetch.bytesObserved, current.bytes);
          info.prefetch.resumedBytes = Math.max(info.prefetch.resumedBytes, current.resumedBytes);
        }
      }
      if (pendingPhase === 'installing' && !stagedServer) {
        // Record the file seen by the actual installer, without changing the
        // payload, its permissions or the installer's network access.
        const staging = path.join(data, 'loader-staging');
        const jobs = fs.readdirSync(staging).filter(name => name.startsWith('install-'));
        assert.equal(jobs.length, 1);
        const file = path.join(staging, jobs[0], 'work', spec.serverJarPath);
        const stat = fs.lstatSync(file, { bigint: true });
        assert.ok(stat.isFile() && stat.size === BigInt(spec.vanilla.size));
        assert.equal(sha256(file), spec.vanilla.sha256);
        stagedServer = stat;
        for (const item of libraries) {
          const input = path.join(staging, jobs[0], 'work', item.path);
          assert.equal(sha256(input), item.sha256, item.path);
          staged.set(item.path, stats(input));
          if (!item.bundled) {
            const cached = cacheFile(item);
            assert.equal(sha256(cached), item.sha256);
            assert.equal(stats(cached).mode & 0o222n, 0n);
            assert.notEqual(stats(cached).ino, staged.get(item.path).ino);
          }
        }
      }
      if (['failed', 'cancelled'].includes(op.state)) throw Error(JSON.stringify(op.error));
      return op.state === 'succeeded' ? op : null;
    }, 1_200_000); // ten minutes for the installer, separate allowance for the managed GETs
    libraryStats.installMs = Math.round(performance.now() - started);
    libraryStats.initialCounts = copies.summary(accepted.id, game.id, libraries.length, 0);
    assert.equal(terminal.kind, 'core.installer.install');
    const manifestFile = path.join(root, MANAGED_LOADER_MANIFEST);
    const manifest = JSON.parse(fs.readFileSync(manifestFile));
    assert.equal(manifest.source, source);
    assert.equal(manifest.loaderVersion, spec.build);
    assert.equal(manifest.javaMajor, spec.javaMajor);
    assert.equal(manifest.argsFile, spec.argsFile);
    assert.equal(manifest.files.find(file => file.path === spec.argsFile)?.sha256, spec.argsSha256);
    assert.equal(manifest.files.find(file => file.path === spec.serverJarPath)?.sha256, spec.vanilla.sha256);
    const serverFile = path.join(spec.shim ? root : path.dirname(manifestFile), spec.serverJarPath);
    if (spec.bootstrap === 'modlauncher') {
      assert.ok(mapping);
      const file = path.join(path.dirname(manifestFile), mapping.path);
      assert.equal(fs.statSync(file).size, mapping.size);
      assert.equal(sha256(file), mapping.sha256);
      assert.equal(manifest.files.find(entry => entry.path === mapping.path)?.sha256, mapping.sha256);
      info.mappingVerified = true;
    }
    const published = fs.lstatSync(serverFile, { bigint: true });
    assert.equal(sha256(serverFile), spec.vanilla.sha256);
    assert.ok(stagedServer && published.ino === stagedServer.ino && published.dev === stagedServer.dev);
    assert.equal(published.mtimeNs, stagedServer.mtimeNs);
    info.prefetch.unchangedInput = true;
    info.prefetch.sha256 = spec.vanilla.sha256;
    if (warm) {
      assert.equal(info.prefetch.peakConnections, 0);
      assert.ok(!info.prefetch.sawServerDownload);
    }
    const libraryBase = spec.shim ? root : path.dirname(manifestFile);
    for (const item of libraries) {
      const destination = path.join(libraryBase, item.path);
      assert.equal(manifest.files.find(f => f.path === item.path)?.sha256, item.sha256);
      assert.equal(sha256(destination), item.sha256);
      if (!item.bundled && sameFile(staged.get(item.path), stats(destination))) libraryStats.unchangedExternal++;
    }
    if (process.env.MC001_LOADER_REPEAT === '1') {
      // A second, never-started instance uses the same verified input cache.
      // Verify the real published output; a fast operation alone is not proof.
      info.phase = 'second installation from verified cache';
      const previous = external.map(item => stats(cacheFile(item)));
      const fresh = (await request('/instances', 'POST', {
        name: source + ' cache test', mcVersion: spec.gameVersion, core: source, port: null,
      }, 201)).instance;
      const suffix = '/instances/' + fresh.id;
      await request(suffix + '/java-binding', 'PUT', { runtimeId: registered.id, confirm: true });
      const again = (await request(suffix + '/core/plan', 'POST', { source, gameVersion: spec.gameVersion })).plan;
      assert.ok(again.executable && again.requiresInstallerTrust && again.artifact.hashes.sha1 === input.expectedSha1);
      const start = performance.now();
      const receipt = (await request(suffix + '/core', 'POST', input, 202)).operation;
      await until('second installation', async () => {
        const current = (await request('/operations/' + receipt.id)).operation;
        if (['failed', 'cancelled'].includes(current.state)) throw Error(JSON.stringify(current.error));
        return current.state === 'succeeded';
      }, 1_200_000);
      libraryStats.secondMs = Math.round(performance.now() - start);
      libraryStats.repeatCounts = copies.summary(receipt.id, fresh.id, libraries.length, external.length);
      const againRoot = fixture.inspect(fresh.id).root;
      const againFile = path.join(againRoot, MANAGED_LOADER_MANIFEST);
      const againManifest = JSON.parse(fs.readFileSync(againFile));
      const againBase = spec.shim ? againRoot : path.dirname(againFile);
      for (const item of libraries) {
        const file = path.join(againBase, item.path);
        assert.equal(againManifest.files.find(f => f.path === item.path)?.sha256, item.sha256);
        assert.equal(sha256(file), item.sha256);
        assert.notEqual(stats(file).ino, stats(path.join(libraryBase, item.path)).ino);
      }
      assert.equal(sha256(path.join(againBase, spec.serverJarPath)), spec.vanilla.sha256);
      if (mapping) assert.equal(sha256(path.join(againBase, mapping.path)), mapping.sha256);
      for (const [i, item] of external.entries()) {
        assert.ok(sameFile(previous[i], stats(cacheFile(item))));
        assert.equal(sha256(cacheFile(item)), item.sha256);
      }
      libraryStats.cachedAfterRepeat = previous.length;
    }
    assert.equal(fs.existsSync(path.join(root, 'run.sh')), false);
    assert.equal(fs.existsSync(path.join(root, 'user_jvm_args.txt')), false);
    assert.equal(fixture.inspect(game.id).root, root);
    const prepared = (await request(prefix)).instance;
    assert.equal(prepared.core.loader, source);
    assert.equal(prepared.core.loaderVersion, spec.build);
    info.install = { verifiedOfficialInstaller: spec.installerSha256, manifestSha256: sha256(manifestFile),
      manifestFiles: manifest.files.length, operationId: accepted.id, autoStarted: false };

    info.phase = 'EULA and receipt';
    fs.writeFileSync(path.join(root, 'server.properties'), [
      'server-ip=127.0.0.1', 'server-port=' + gamePort, 'level-name=world',
      'level-type=minecraft:flat',
      'generator-settings={"biome":"minecraft:plains","layers":[{"block":"minecraft:bedrock","height":1},{"block":"minecraft:grass_block","height":2}]}',
      'online-mode=false', 'enable-rcon=false', 'enable-query=false',
      'view-distance=3', 'simulation-distance=3', '',
    ].join('\n'), { mode: 0o600 });
    const gated = await request(prefix + '/startup-eligibility');
    assert.equal(gated.eligibility, 'blocked');
    assert.equal(gated.receipt.artifactSha256, info.install.manifestSha256);
    const launchInput = { action: 'start', trustJar: true, coreReceiptId: gated.receipt.id };
    const noEula = await request(prefix + '/actions', 'POST', launchInput, 409);
    assert.equal(noEula.error.code, 'EULA_REQUIRED');
    await fixture.confirm(game.id, daemon, token);
    fixture.inspect(peer.id);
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

    if (mapping) {
      info.phase = 'reject modified server mappings';
      const file = path.join(libraryBase, mapping.path);
      const bytes = fs.readFileSync(file);
      const permissions = fs.statSync(file).mode & 0o777;
      fs.chmodSync(file, permissions | 0o200);
      try {
        const changed = Buffer.from(bytes);
        changed[changed.length - 1] ^= 1;
        fs.writeFileSync(file, changed);
        const rejected = await request(prefix + '/actions', 'POST', launchInput, 409);
        assert.equal(rejected.error.details.code, 'CORE_LOADER_UNVERIFIED');
        info.changedMappingRejected = true;
      } finally {
        fs.writeFileSync(file, bytes);
        fs.chmodSync(file, permissions);
      }
    }

    info.phase = 'managed server start and readiness';
    gamePid = (await request(prefix + '/actions', 'POST', launchInput)).result.pid;
    assert.ok(Number.isInteger(gamePid));
    async function waitForGame(afterSeq) {
      const ready = await until('actual Minecraft Ready', async () => {
        const { items } = await request(prefix + '/logs?limit=200');
        if ((await request(prefix)).instance.state === 'crashed') {
          throw Error('server crashed ' + items.slice(-12).map(entry => entry.line).join('\n'));
        }
        return items.find(entry => entry.seq > afterSeq && entry.stream === 'stdout'
          && !entry.truncated && RIPE.test(entry.line));
      }, 105_000);
      const listeners = execFileSync('/usr/sbin/lsof', ['-nP', '-a', '-p', String(gamePid), '-iTCP', '-sTCP:LISTEN', '-Fn'], { encoding: 'utf8' });
      assert.deepEqual(listeners.split('\n').filter(line => line.startsWith('n')), ['n127.0.0.1:' + gamePort]);
      const status = await until('real Minecraft status', async () => {
        const { metrics } = await request(prefix + '/metrics');
        return metrics.players?.online === 0 && metrics.players.max > 0 ? metrics.players : null;
      }, 25_000);
      return { seq: ready.seq, line: ready.line, pid: gamePid, port: gamePort, players: status };
    }
    info.ready = await waitForGame(0);
    info.phase = 'manual save';
    info.manualSave = (await request(prefix + '/actions', 'POST', { action: 'save' })).result;
    assert.equal(info.manualSave.saved, true);

    info.phase = 'managed restart';
    const { lastSeq } = await request(prefix + '/logs?limit=1');
    assert.ok(lastSeq >= info.ready.seq);
    const previousPid = gamePid;
    const { result: restart } = await request(prefix + '/actions', 'POST', { ...launchInput, action: 'restart' });
    info.restart = { previousPid: restart.previousPid, pid: restart.pid, save: restart.save, state: restart.state };
    assert.equal(restart.previousPid, previousPid);
    assert.equal(restart.save, 'confirmed');
    assert.equal(restart.state, 'running');
    assert.ok(Number.isInteger(restart.pid) && restart.pid !== previousPid);
    gamePid = restart.pid;
    info.restarted = await waitForGame(lastSeq);

    info.phase = 'confirmed shutdown';
    const { result: stop } = await request(prefix + '/actions', 'POST', { action: 'stop', timeoutMs: 60_000 });
    info.stop = stop;
    assert.ok(stop.stopped && stop.graceful && stop.save === 'confirmed');
    assert.equal(stop.pid, gamePid);
    stopped = true;
    const final = (await request(prefix)).instance;
    assert.equal(final.state, 'stopped');
    assert.equal(final.stateReason, 'stop-save-confirmed');
    assert.ok(portHasNoListener(gamePort));
    if (process.env.MC001_LOADER_CLONE === '1') {
      const { prepareClone } = await import('./managed-loader-clone.mjs');
      const clone = await prepareClone({ request, until, prefix, root, fixture, spec, game, launchInput,
        manifest, manifestPath: MANAGED_LOADER_MANIFEST, apiPort, token, stage: phase => { info.phase = phase; } });
      info.clone = clone.evidence;
      prefix = clone.copy;
      gamePort = clone.port;
      info.phase = 'fresh consent, Java and receipt checks for cloned server';
      await fixture.confirm(clone.id, daemon, token);
      assert.equal((await request(prefix + '/startup-eligibility')).eligibility, 'ready');
      const untrusted = await request(prefix + '/actions', 'POST', { ...clone.input, trustJar: false }, 409);
      assert.equal(untrusted.error.code, 'JAR_TRUST_REQUIRED');
      const foreign = await request(prefix + '/actions', 'POST', launchInput, 409);
      assert.equal(foreign.error.details.code, 'CORE_RECEIPT_PAIR_INCONSISTENT');
      info.clone.foreignReceiptRejected = true;
      info.clone.freshTrust = true;
      info.phase = 'clone readiness and save';
      stopped = false;
      gamePid = (await request(prefix + '/actions', 'POST', clone.input)).result.pid;
      assert.ok(Number.isInteger(gamePid) && gamePid !== stop.pid);
      const live = await waitForGame(0);
      assert.equal(live.port, clone.port);
      assert.equal((await request('/instances/' + game.id)).instance.state, 'stopped');
      assert.ok(portHasNoListener(info.ready.port));
      assert.equal((await request(prefix + '/actions', 'POST', { action: 'save' })).result.saved, true);
      const { result } = await request(prefix + '/actions', 'POST', { action: 'stop', timeoutMs: 60_000 });
      assert.ok(result.stopped && result.graceful && result.pid === gamePid && result.save === 'confirmed');
      stopped = true;
      assert.ok(portHasNoListener(clone.port));
      clone.recheckSource();
      Object.assign(info.clone, { sourceUnchanged: true, ready: true, manualSave: true, stopped: true, save: result.save });
    }
    assert.equal(sha256(peerMarker), peerHash);
    assert.equal((await request('/instances/' + peer.id)).instance.state, 'stopped');
    info.peerUnchanged = true;
    info.phase = 'complete';
  } catch (error) {
    const redact = line => line.replaceAll(data, '<fixture>').replace(/mc001:save_[0-9a-f]{32}/g, '<save-marker>');
    info.error = redact(String(error?.message ?? error));
    if (gamePid && prefix) {
      try {
        const { items } = await request(prefix + '/logs?limit=30');
        info.logTail = items.map(entry => redact(entry.line));
      } catch { /* retain the original error */ }
    }
  } finally {
    watching.abort();
    await copies?.reading;
    if (gamePid && prefix && !stopped) {
      try { stopped = (await request(prefix + '/actions', 'POST', { action: 'stop', timeoutMs: 60_000 })).result.stopped; }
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
