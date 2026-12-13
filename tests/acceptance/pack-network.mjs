// Explicit public CDN benchmark. No Java, server, login or mod code is run.
// Use a trusted local build with an adjacent release manifest. The same
// harness can measure the previous version without altering either package.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import https from 'node:https';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setTimeout as pause } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';

const [flag, archive, appDir] = process.argv.slice(2);
assert.equal(flag, '--measure-verified-pack');
assert.equal(process.argv.length, 5);
const app = await fs.realpath(appDir);
const resources = path.join(app, 'Contents', 'Resources');
assert.equal(await fs.realpath(process.execPath), path.join(resources, 'runtime', 'node'));
const release = JSON.parse(await fs.readFile(app + '.manifest.release.json', 'utf8'));
assert.equal(release.sourceIdentity.dirty, false);
const root = pathToFileURL(path.join(resources, 'backend') + path.sep);
const hash = (value, algorithm = 'sha256') => createHash(algorithm).update(value).digest('hex');
const before = await fs.stat(archive);
assert.ok(before.isFile());
assert.equal(before.size, 161112);
const input = await fs.readFile(archive);
const pack = hash(input);
assert.equal(pack, '0055834475d2a468cec7dc537ae268fbe22e45f569c4b68e8189e224efcc81b4');

const sockets = new Set(), active = new Set();
let requests = 0, established = 0, reused = 0;
const request = https.request;
// Count connection events only. The released implementation still makes
// every DNS, address, redirection, certificate and download decision.
https.request = function tracked(options, ...args) {
  assert.equal(options.hostname, 'cdn.modrinth.com');
  assert.equal(options.method, 'GET');
  requests++;
  const call = request.call(https, options, ...args);
  call.once('socket', socket => {
    if (sockets.has(socket)) { reused++; return; }
    sockets.add(socket);
    active.add(socket);
    socket.once('secureConnect', () => { established++; });
    socket.once('close', () => active.delete(socket));
  });
  return call;
};
syncBuiltinESMExports();

const dataDir = await fs.mkdtemp(path.join(tmpdir(), 'blockisle-pack-check-'));
try {
  const { inspectMrpack } = await import(new URL('imports/mrpack.mjs', root));
  const { importMrpack } = await import(new URL('imports/import.mjs', root));
  const { TransferCenter } = await import(new URL('sources/transfer-center.mjs', root));
  const copy = path.join(dataDir, 'fixture.mrpack');
  await fs.writeFile(copy, input, { flag: 'wx' });
  const plan = await inspectMrpack(copy);
  assert.deepEqual(plan.blockers, []);
  const files = plan.files.filter(file => file.action === 'install');
  assert.equal(files.length, 10);
  assert.ok(files.every(file => file.size < 8 * 1024 ** 2 && /^[a-f0-9]{128}$/i.test(file.sha512)));
  const center = new TransferCenter(dataDir);
  await center.initialize();
  const op = { id: 'measure', controller: new AbortController(), kind: 'import.commit',
    state: 'running', instanceId: null, createdAtMs: Date.now(), progress: {} };
  center.register(op);
  const start = performance.now();
  const imported = await importMrpack({ plan, dataDir, instanceId: 'baseline', confirmed: true,
    signal: op.controller.signal });
  const elapsedMs = Math.round(performance.now() - start);
  assert.ok(imported.ok);
  op.state = 'succeeded';
  center.finish(op);
  const hashes = [];
  let bytes = 0;
  for (const file of files) {
    const data = await fs.readFile(path.join(imported.instanceDir, file.path));
    assert.equal(data.length, file.size);
    for (const alg of ['sha1', 'sha512']) if (file[alg]) assert.equal(hash(data, alg), file[alg]);
    hashes.push(hash(data));
    bytes += data.length;
  }
  assert.equal(bytes, 13476178);
  await pause(500);
  assert.equal(active.size, 0);
  console.log(JSON.stringify({ commit: release.sourceIdentity.commit, pack, files: files.length, bytes,
    elapsedMs, requests, sockets: sockets.size, established, reused, openAfter: active.size,
    filesDigest: hash(hashes.join('\n')) }));
} finally {
  https.request = request;
  syncBuiltinESMExports();
  for (const socket of active) socket.destroy();
  await fs.rm(dataDir, { recursive: true, force: true });
}
