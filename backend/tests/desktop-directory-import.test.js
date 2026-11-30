import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const main = fileURLToPath(new URL('../server/main.js', import.meta.url));

async function waitFor(read) {
  for (let i = 0; i < 120; i++) {
    const value = await read();
    if (value) return value;
    await delay(50);
  }
  throw Error('fixture timed out');
}

const readyFile = file => waitFor(() => {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; }
});

function ipc(endpoint, message) {
  return new Promise((resolve, reject) => {
    const peer = net.createConnection(endpoint);
    peer.setEncoding('utf8');
    peer.setTimeout(5000, () => peer.destroy(new Error('IPC timed out')));
    peer.once('error', reject);
    peer.once('connect', () => peer.write(JSON.stringify(message) + '\n'));
    let body = '';
    peer.on('data', chunk => { body += chunk; });
    peer.once('end', () => {
      try { resolve(JSON.parse(body)); } catch (error) { reject(error); }
    });
  });
}

test('desktop directory stages are private, session-bound, and cleaned after confirmed atomic import', {
  skip: process.platform !== 'darwin',
}, async () => {
  const data = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'mc001-import-desktop-'));
  const admin = randomBytes(32).toString('hex');
  const remoteOrigin = 'https://console.example.test';
  const child = spawn(process.execPath, [main], { stdio: 'ignore', env: {
    PATH: process.env.PATH, MC001_DATA_DIR: data, MC001_TOKEN: admin,
    MC001_SHELL_NONCE: randomUUID(), MC001_REMOTE: '1', MC001_REMOTE_ORIGINS: remoteOrigin, MC001_PORT: '0',
  } });
  const ended = once(child, 'exit');
  try {
    const { port } = await readyFile(path.join(data, 'daemon.json'));
    const { endpoint, token } = await readyFile(path.join(data, 'runtime/desktop-control.json'));
    const http = async (route, status, body, bearer = admin, origin) => {
      const response = await fetch(`http://127.0.0.1:${port}/api/v1${route}`, {
        method: body === undefined ? 'GET' : 'POST',
        body: body === undefined ? undefined : JSON.stringify(body),
        headers: { authorization: 'Bearer '+bearer, 'content-type': 'application/json', ...(origin && { origin }) },
      });
      const json = await response.json();
      assert.equal(response.status, status, JSON.stringify(json));
      return json;
    };
    const other = await http('/auth/pair/code', 201, { scopes: ['admin', 'operate', 'read'] });
    const paired = await http('/auth/pair', 200, { code: other.code });
    const stageId = randomUUID();
    const stage = path.join(data, 'runtime/desktop-imports', stageId);
    fs.mkdirSync(stage, { recursive: true, mode: 0o700 });
    fs.mkdirSync(path.join(stage, '配置 子目录'), { mode: 0o700 });
    fs.writeFileSync(path.join(stage, '配置 子目录/hello.txt'), '中文 内容');
    fs.writeFileSync(path.join(stage, 'version.json'), '{"id":"1.20.4"}');
    fs.writeFileSync(path.join(stage, 'eula.txt'), 'eula=true\n');
    const inspect = (id, bearer=admin) => ipc(endpoint, {
      action: 'imports.inspect-directory', token, sessionToken: bearer, stageId: id,
    });
    assert.equal((await inspect('/')).reason, 'DIRECTORY_STAGE_INVALID');
    assert.equal((await inspect(stageId, 'wrong')).reason, 'FORBIDDEN');
    const linked = randomUUID();
    fs.symlinkSync(stage, path.join(path.dirname(stage), linked));
    assert.equal((await inspect(linked)).reason, 'DIRECTORY_STAGE_INVALID');
    for (const raw of [stage, data + '/does-not-exist']) {
      const forbidden = await http('/imports/inspect', 403, { path:raw }, paired.session.token, remoteOrigin);
      assert.equal(forbidden.error.code, 'PATH_FORBIDDEN');
    }
    const reply = await inspect(stageId);
    assert.equal(reply.ok, true);
    const view = reply.inspection;
    assert.equal(view.plan.fileCount, 3);
    assert.equal(view.plan.blockerCount, 0);
    assert.equal(view.plan.game.minecraft, '1.20.4');
    assert.ok(!JSON.stringify(view).includes(stage) && !JSON.stringify(view).includes('hello.txt'));
    assert.equal((await http('/instances', 200)).items.length, 0);
    const form = { planId: view.planId, name: '桌面测试', port: null };
    await http('/imports/commit', 400, form);
    await http('/imports/commit', 409, { ...form, confirm:true }, paired.session.token, remoteOrigin);
    const accepted = await http('/imports/commit', 202, { ...form, confirm:true });
    const op = await waitFor(async () => {
      const { operation } = await http('/operations/' + accepted.operation.id, 200);
      return ['succeeded', 'failed', 'cancelled'].includes(operation.state) ? operation : null;
    });
    assert.equal(op.state, 'succeeded', JSON.stringify(op.error));
    const instance = path.join(data, 'instances', op.result.instanceId);
    assert.equal(fs.readFileSync(path.join(instance, '配置 子目录/hello.txt'), 'utf8'), '中文 内容');
    assert.equal(fs.readFileSync(path.join(instance, 'eula.txt'), 'utf8'), 'eula=false\n');
    assert.equal(JSON.parse(fs.readFileSync(path.join(instance, '.mc-import.json'), 'utf8')).source.kind, 'desktop-directory');
    await waitFor(() => !fs.existsSync(stage));
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGTERM');
    await ended;
    fs.rmSync(data, { recursive: true, force: true });
  }
});
