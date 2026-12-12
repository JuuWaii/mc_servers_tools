import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { isolatedEulaFixture } from './isolated-eula.mjs';

test('live fixture requires authorization and rejects changed bytes, linked files and linked roots', t => {
  assert.throws(() => isolatedEulaFixture(''), /authorization/);
  const fixture = isolatedEulaFixture('--authorized-loader-test-eula');
  t.after(() => fs.rmSync(fixture.data, { recursive: true, force: true }));
  const id = randomUUID();
  const root = path.join(fixture.data, 'instances', id);
  fs.mkdirSync(root, { recursive: true });
  const file = path.join(root, 'eula.txt');
  assert.throws(() => fixture.inspect('../'));
  assert.throws(() => fixture.inspect(id));
  fs.writeFileSync(file, 'eula=true\n');
  assert.throws(() => fixture.inspect(id));
  fs.writeFileSync(file, 'eula=false\n');
  assert.equal(fixture.inspect(id).root, root);
  const copy = path.join(fixture.data, 'copy');
  fs.linkSync(file, copy);
  assert.throws(() => fixture.inspect(id));
  fs.unlinkSync(file);
  fs.symlinkSync(copy, file);
  assert.throws(() => fixture.inspect(id));
  fs.unlinkSync(file);
  fs.renameSync(copy, file);
  const other = randomUUID();
  fs.symlinkSync(root, path.join(fixture.data, 'instances', other));
  assert.throws(() => fixture.inspect(other));
  assert.equal(fs.readFileSync(file, 'utf8'), 'eula=false\n');
});

test('an isolated desktop challenge records only the designated fresh instance, without any game or download', {
  skip: process.platform !== 'darwin',
}, async t => {
  const app = process.env.MC001_PACKAGE_APP && fs.realpathSync(process.env.MC001_PACKAGE_APP);
  const main = app ? path.join(app, 'Contents/Resources/backend/server/main.js')
    : fileURLToPath(new URL('../../backend/server/main.js', import.meta.url));
  if (app) assert.equal(fs.realpathSync(process.execPath), path.join(app, 'Contents/Resources/runtime/node'));
  const fixture = isolatedEulaFixture('--authorized-fabric-test-eula');
  const { data, nonce } = fixture;
  const token = randomBytes(32).toString('hex');
  const daemon = spawn(process.execPath, [main], { cwd: data, stdio: 'ignore', env: {
    PATH: process.env.PATH, HOME: data, MC001_TOKEN: token, MC001_SHELL_NONCE: nonce, MC001_DATA_DIR: data, MC001_PORT: '0',
  } });
  const exit = once(daemon, 'exit');
  t.after(async () => {
    if (daemon.exitCode === null) daemon.kill('SIGTERM');
    const [code] = await exit;
    assert.equal(code, 0);
    fs.rmSync(data, { recursive: true, force: true });
  });
  const ready = path.join(data, 'daemon.json');
  for (let i = 0; i < 150 && !fs.existsSync(ready) && daemon.exitCode === null; i++) await delay(50);
  const { port, pid } = JSON.parse(fs.readFileSync(ready, 'utf8'));
  assert.equal(pid, daemon.pid);
  async function request(route, body) {
    const response = await fetch(`http://127.0.0.1:${port}/api/v1/instances${route}`, {
      method: body ? 'POST' : 'GET', headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
      body: JSON.stringify(body), redirect: 'error', signal: AbortSignal.timeout(5000),
    });
    assert.equal(response.status, body ? 201 : 200);
    return response.json();
  }
  const create = async name => (await request('', { name, core: 'vanilla', mcVersion: '1.20.4', port: null })).instance.id;
  const accepted = await create('Fixture A');
  const peer = await create('Fixture B');
  const consent = async id => (await request('/' + id + '/startup-eligibility')).checks.find(c => c.code === 'EULA_CONSENT_PRESENT').ok;
  assert.equal(await consent(accepted), false);
  await assert.rejects(fixture.confirm(accepted, { pid: -1 }, token));
  assert.equal(await consent(accepted), false);
  await fixture.confirm(accepted, daemon, token);
  assert.equal(await consent(accepted), true);
  assert.equal(await consent(peer), false);
  fixture.inspect(peer);
  await assert.rejects(fixture.confirm(accepted, daemon, token));
});
