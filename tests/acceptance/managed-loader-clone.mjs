// Real, optional test for a stopped, isolated Forge-family instance. The
// target is a fresh manager-owned world. Never take a data path from the CLI.
import assert from 'node:assert/strict';
import { randomUUID, createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const hash = file => createHash('sha256').update(fs.readFileSync(file)).digest('hex');

export async function prepareClone({ request, until, prefix, root, fixture, spec, game, launchInput,
  manifest, manifestPath, apiPort, token, stage }) {
  const name = spec.source === 'forge' ? '枫林工坊' : '海湾试验服';
  const route = prefix + '/clone';
  const settings = path.join(root, 'server.properties');
  const world = path.join(root, 'world/level.dat');
  const original = [hash(settings), hash(world)];
  const marker = 'private-' + randomUUID() + '.txt';
  fs.writeFileSync(path.join(root, marker), 'only in the source', { flag: 'wx', mode: 0o600 });
  const meta = await request('/meta');
  assert.equal(meta.canCloneInstance, true);
  assert.equal(meta.capabilities.core.managedLoaderClone, true);
  const make = (copyWorld, attemptId) => ({ name, port: null, copyWorld, attemptId });
  stage('reject unsupported world clone');
  const rejected = await request(route, 'POST', make(true, randomUUID()), 409);
  assert.equal(rejected.error.code, 'CLONE_SOURCE_INVALID');

  stage('offline clone with clean world');
  const attempt = { id: randomUUID() };
  const tools = process.env.MC001_LOADER_CLONE_UI;
  let ui = null;
  if (tools) {
    const { submitClone } = await import('../ui/loader-clone.mjs');
    ui = await submitClone({ id: game.id, sourcePort: game.port, port: apiPort, name, token, spec,
      tools, output: process.env.MC001_LOADER_CLONE_EVIDENCE, attempt, stage });
  } else {
    const accepted = await request(route, 'POST', make(false, attempt.id), 202);
    assert.equal(accepted.operation.kind, 'instance.clone');
  }

  stage('verify clone identity and file inventory');
  const lookup = () => request(route + '?attemptId=' + attempt.id);
  const op = await until('real clone job', async () => {
    const { operation } = await lookup();
    if (['failed', 'cancelled'].includes(operation.state)) throw Error(operation.error?.code ?? operation.state);
    return operation.state === 'succeeded' ? operation : null;
  }, 60_000);
  assert.equal(op.kind, 'instance.clone');
  assert.equal(op.instanceId, game.id);
  const id = op.result.instanceId;
  assert.ok(id && id !== game.id);
  if (ui) assert.equal(ui.target, id);
  const replay = await request(route, 'POST', make(false, attempt.id), 202);
  assert.equal(replay.operation.id, op.id);
  assert.equal((await lookup()).operation.result.instanceId, id);
  const copy = '/instances/' + id;
  const detail = (await request(copy)).instance;
  const source = (await request(prefix)).instance;
  assert.equal(source.state, 'stopped');
  assert.equal(detail.name, name);
  assert.equal(detail.state, 'stopped');
  assert.deepEqual(detail.core, source.core);
  assert.equal(detail.javaBinding.runtimeId, source.javaBinding.runtimeId);
  assert.equal(detail.mcVersion, spec.gameVersion);
  assert.ok(Number.isSafeInteger(detail.port) && detail.port > 0 && detail.port !== source.port);
  const target = fixture.inspect(id).root;
  assert.notEqual(root, target);
  for (const empty of ['world', 'logs', 'backups']) assert.deepEqual(fs.readdirSync(path.join(target, empty)), []);
  for (const denied of ['ops.json', 'whitelist.json', 'run.sh', 'run.bat', 'user_jvm_args.txt', marker]) {
    assert.ok(!fs.existsSync(path.join(target, denied)), 'unexpected clone entry ' + denied);
  }
  const props = fs.readFileSync(path.join(target, 'server.properties'), 'utf8');
  assert.match(props, /^online-mode=true$/m);
  assert.match(props, /^server-ip=127\.0\.0\.1$/m);
  assert.ok(props.split('\n').includes('server-port=' + detail.port));
  assert.doesNotMatch(props, /^level-seed=/m);
  const check = (rel, expected) => {
    const a = path.join(root, rel);
    const b = path.join(target, rel);
    assert.equal(fs.realpathSync(b), b);
    const from = fs.statSync(a, { bigint: true });
    const to = fs.statSync(b, { bigint: true });
    assert.ok(to.isFile() && to.nlink === 1n);
    assert.ok(from.dev !== to.dev || from.ino !== to.ino);
    assert.equal(hash(a), expected);
    assert.equal(hash(b), expected);
  };
  check(manifestPath, hash(path.join(root, manifestPath)));
  for (const entry of manifest.files) {
    check(spec.shim ? entry.path : path.join(path.dirname(manifestPath), entry.path), entry.sha256);
  }
  const gated = await request(copy + '/startup-eligibility');
  assert.equal(gated.eligibility, 'blocked');
  assert.notEqual(gated.receipt.id, launchInput.coreReceiptId);
  assert.equal(gated.receipt.artifactSha256, hash(path.join(target, manifestPath)));
  const input = { ...launchInput, coreReceiptId: gated.receipt.id };
  const needed = await request(copy + '/actions', 'POST', input, 409);
  assert.equal(needed.error.code, 'EULA_REQUIRED');
  assert.deepEqual([hash(settings), hash(world)], original);
  const evidence = { distinctReceipt: true, blockedWorld: true, independentFiles: manifest.files.length + 1,
    newWorld: true, freshEula: true, replaySameJob: true, differentPort: true, onlineMode: true,
    ui: ui && { width: ui.width, requests: ui.requests, recovered: ui.recovered, viewport: ui.viewport } };
  function recheckSource() {
    assert.deepEqual([hash(settings), hash(world)], original);
    assert.equal(fs.readFileSync(path.join(root, marker), 'utf8'), 'only in the source');
    assert.ok(fs.statSync(path.join(target, 'world/level.dat')).size > 0);
  }
  return { copy, id, port: detail.port, input, evidence, recheckSource };
}
