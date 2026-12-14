// macOS arm64 only. Supply an isolated Temurin 17 home and the pinned
// Vanilla 1.20.4 jar. No downloads, browser or existing profile required.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { isolatedEulaFixture } from './isolated-eula.mjs';

const [authorization, home, archive, mode] = process.argv.slice(2);
assert.equal(authorization, '--authorized-isolated-game-eula');
assert.ok(process.argv.length === 5 || (process.argv.length === 6 && mode === '--status-disabled'));
const disabled = mode === '--status-disabled';
assert.equal(process.platform, 'darwin');
assert.equal(process.arch, 'arm64');
const app = process.env.MC001_PACKAGE_APP && fs.realpathSync(process.env.MC001_PACKAGE_APP);
const backend = app ? path.join(app, 'Contents/Resources/backend') : fileURLToPath(new URL('../../backend/', import.meta.url));
if (app) assert.equal(fs.realpathSync(process.execPath), path.join(app, 'Contents/Resources/runtime/node'));
const load = name => import(pathToFileURL(path.join(backend, name)));
const { macArchitectures } = await load('runtime/mac-binary.js');
const { openDatabase } = await load('db/database.js');
const { CoreReceiptStore } = await load('runtime/core-receipts.js');
const { isPortAvailable } = await load('runtime/isolation.js');
const jdk = fs.realpathSync(home);
const java = fs.realpathSync(path.join(jdk, 'bin/java'));
assert.equal(java, path.join(jdk, 'bin/java'));
assert.notEqual(java, '/usr/bin/java');
assert.ok(macArchitectures(java)?.includes('arm64'));
assert.ok(fs.lstatSync(archive).isFile() && fs.statSync(archive).size < 64 * 1024 ** 2);
const bytes = fs.readFileSync(archive);
const sha = id => createHash(id).update(bytes).digest('hex');
assert.equal(sha('sha256'), 'c03fa6f39daa69ddf413c965a3a83084db746a7a138ce535a693293b5472d363');
const fixture = isolatedEulaFixture(authorization);
const { data, nonce } = fixture;
const token = randomBytes(32).toString('hex');
// Sandboxing the daemon itself denies macOS's setuid /bin/ps. Wrap only
// the reviewed game spawn in sandbox-exec, which execs the real JVM in
// place. No PID, start time, port, socket check or status reply is mocked.
const sandbox = '(version 1)\n(allow default)\n(deny network-outbound (remote ip "*:*"))\n' +
  '(allow network-outbound (remote tcp "localhost:*"))\n(deny network-bind (local ip "*:*"))\n' +
  '(allow network-bind (local tcp "localhost:*"))';
const wrapGame = `
  import { syncBuiltinESMExports } from 'node:module';
  import { writeFileSync } from 'node:fs';
  import processes from 'node:child_process';
  const spawn = processes.spawn;
  processes.spawn = (executable, args, options) => {
    if (executable === ${JSON.stringify(java)}) {
      writeFileSync('game-sandbox-requested', '1', { flag: 'wx', mode: 0o600 });
      return spawn('/usr/bin/sandbox-exec', ['-p', ${JSON.stringify(sandbox)}, executable, ...args], options);
    }
    return spawn(executable, args, options);
  };
  syncBuiltinESMExports();
`;
const preload = 'data:text/javascript;base64,' + Buffer.from(wrapGame).toString('base64');
const daemon = spawn(process.execPath, ['--import', preload, path.join(backend, 'server/main.js')], {
  cwd: data, stdio: 'ignore', env: {
    PATH: '/usr/bin:/bin:/usr/sbin:/sbin', LANG: 'en_US.UTF-8', HOME: data, TMPDIR: data,
    MC001_DATA_DIR: data, MC001_PORT: '0', MC001_SHELL_NONCE: nonce, MC001_TOKEN: token, MC001_JAVA_ROOTS: jdk,
  },
});
const exited = once(daemon, 'exit');
let api;
let db;
let target;
let running = false;
async function request(route, method = 'GET', body, expected = 200) {
  const response = await fetch(api + route, {
    method, headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
    body: JSON.stringify(body), redirect: 'error', signal: AbortSignal.timeout(45_000),
  });
  const json = await response.json();
  assert.equal(response.status, expected, json.error?.code ?? 'unexpected response');
  return json;
}
async function stop() {
  const { result } = await request(target + '/actions', 'POST', { action: 'stop', gracefulOnly: true, timeoutMs: 35000 });
  assert.equal(result.stopped, true);
  running = false;
  assert.equal(result.save, 'confirmed');
  assert.equal(result.graceful, true);
}
try {
  const marker = path.join(data, 'daemon.json');
  for (let i = 0; i < 200 && !fs.existsSync(marker) && daemon.exitCode === null; i++) await delay(50);
  assert.ok(fs.existsSync(marker), 'isolated daemon failed to start');
  const { pid, port } = JSON.parse(fs.readFileSync(marker));
  assert.equal(pid, daemon.pid);
  assert.ok(Number.isInteger(port) && port > 0 && port <= 65535);
  api = 'http://127.0.0.1:' + port + '/api/v1';
  assert.equal((await request('/meta')).capabilities.joinCheck, true);
  const create = async name => (await request('/instances', 'POST', { name, core: 'vanilla', mcVersion: '1.20.4' }, 201)).instance;
  const a = await create('Join fixture');
  const b = await create('Control fixture');
  assert.ok(a.port >= 30000 && b.port >= 30000 && a.port !== b.port);
  target = '/instances/' + a.id;
  const check = () => request(target + '/join-check');
  assert.equal((await check()).status, 'stopped');
  const { runtime } = await request('/runtimes/import', 'POST', { absPath: java, consentToProbeJava: true }, 201);
  assert.equal(runtime.major, 17);
  await request(target + '/java-binding', 'PUT', { runtimeId: runtime.id, confirm: true });
  const { root } = fixture.inspect(a.id);
  const properties = path.join(root, 'server.properties');
  assert.ok(fs.lstatSync(properties).isFile() && fs.statSync(properties).nlink === 1);
  fs.appendFileSync(properties, 'level-type=minecraft:flat\nview-distance=3\nsimulation-distance=3\ngenerate-structures=false\nmax-players=7\nmotd=PRIVATE-MOTD\n');
  if (disabled) fs.appendFileSync(properties, 'enable-status=false\n');
  fs.writeFileSync(path.join(root, 'server/server.jar'), bytes, { flag: 'wx' });
  db = openDatabase(path.join(data, 'data/mc001.sqlite'), path.join(backend, 'db/migrations'));
  const receipts = new CoreReceiptStore({ db, allowTestInsert: true });
  receipts.recordFixture({ instanceId: a.id, source: 'mojang', instanceCore: 'vanilla', gameVersion: '1.20.4',
    artifactSha1: sha('sha1'), artifactSha256: sha('sha256'), artifactSize: bytes.length,
    artifactSourceUrl: 'https://piston-data.mojang.com/v1/objects/' + sha('sha1') + '/server.jar' });
  await fixture.confirm(a.id, daemon, token);
  await request(target + '/actions', 'POST', { action: 'start', trustJar: true, coreReceiptId: receipts.getActive(a.id).id });
  running = true;
  assert.ok(fs.existsSync(path.join(data, 'game-sandbox-requested')));
  const first = await check();
  const expected = disabled ? 'disabled' : 'ready';
  assert.ok(['starting', expected].includes(first.status), first.status);
  let sample = first;
  const until = performance.now() + 90_000;
  while (sample.status !== expected && performance.now() < until) {
    await delay(1100);
    sample = await check();
    assert.ok(['starting', 'unresponsive', expected].includes(sample.status), sample.status);
  }
  assert.ok(Number.isSafeInteger(sample.sampledAtMs));
  assert.deepEqual(sample, { status: expected, listenerOwned: true, port: a.port, gameVersion: '1.20.4',
    online: disabled ? null : 0, max: disabled ? null : 7, reportedVersion: disabled ? null : '1.20.4',
    protocol: disabled ? null : 765, sampledAtMs: sample.sampledAtMs });
  await delay(1100);
  const before = fs.readFileSync(properties);
  const repeat = await check();
  assert.ok(repeat.sampledAtMs > sample.sampledAtMs);
  assert.deepEqual(repeat, { ...sample, sampledAtMs: repeat.sampledAtMs });
  assert.ok(before.equals(fs.readFileSync(properties)), 'connection check changed configuration');
  const peer = await request('/instances/' + b.id + '/join-check');
  assert.equal(peer.status, 'stopped');
  assert.equal(peer.port, b.port);
  fixture.inspect(b.id);
  await stop();
  assert.equal((await check()).status, 'stopped');
  assert.ok(await isPortAvailable(a.port));
  console.log(JSON.stringify({ packaged: Boolean(app), first: first.status, sample, peer: peer.status, cleanStop: true, portReleased: true }));
} finally {
  if (running && daemon.exitCode === null) await stop().catch(() => {});
  db?.close();
  if (daemon.exitCode === null && daemon.signalCode === null) daemon.kill('SIGTERM');
  const exit = await Promise.race([exited, delay(45_000, null, { ref: false })]);
  assert.ok(exit && exit[0] === 0, 'daemon exit unconfirmed, isolated test files retained');
  fs.rmSync(data, { recursive: true, force: true });
}
