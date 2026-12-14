// Test-only. Accept no existing profile path, and use the daemon's local
// desktop challenge so its normal locks, state checks and audit all apply.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';

const profiles = new Map([
  ['--authorized-loader-test-eula', 'mc001-managed-loader-'],
  ['--authorized-fabric-test-eula', 'mc001-online-import-'],
  ['--authorized-isolated-game-eula', 'mc001-join-check-'],
]);

function readPrivateFile(file, limit) {
  assert.equal(fs.realpathSync(file), file);
  const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  try {
    const st = fs.fstatSync(fd);
    assert.ok(st.isFile() && st.nlink === 1 && st.size <= limit);
    return { text: fs.readFileSync(fd, 'utf8'), dev: st.dev, ino: st.ino };
  } finally { fs.closeSync(fd); }
}

async function ipc(endpoint, message) {
  const socket = net.createConnection(endpoint);
  socket.setTimeout(5000, () => socket.destroy(new Error('fixture desktop control timeout')));
  try {
    socket.write(JSON.stringify(message) + '\n');
    let body = '';
    for await (const chunk of socket) body += chunk;
    return JSON.parse(body);
  } finally { socket.destroy(); }
}

export function isolatedEulaFixture(authorization) {
  const prefix = profiles.get(authorization);
  assert.ok(prefix, 'explicit isolated test authorization required');
  const nonce = randomUUID();
  const data = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  const owner = fs.lstatSync(data);
  function inspect(id) {
    assert.match(id, /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i);
    const current = fs.lstatSync(data);
    assert.ok(current.isDirectory() && current.dev === owner.dev && current.ino === owner.ino);
    const root = path.join(data, 'instances', id);
    assert.equal(fs.realpathSync(root), root);
    const file = readPrivateFile(path.join(root, 'eula.txt'), 64);
    assert.ok(file.text === 'eula=false\n', 'expected a fresh eula=false fixture');
    return { root, dev: file.dev, ino: file.ino };
  }

  async function confirm(id, daemon, sessionToken) {
    const original = inspect(id);
    const record = path.join(data, 'runtime', 'desktop-control.json');
    const { pid, nonce: actual, token, endpoint } = JSON.parse(readPrivateFile(record, 4096).text);
    assert.ok(pid === daemon.pid && daemon.exitCode === null && daemon.signalCode === null && actual === nonce);
    assert.ok(fs.lstatSync(endpoint).isSocket() && fs.realpathSync(endpoint) === endpoint);
    const request = (action, challenge) => ipc(endpoint, { action, instanceId: id, token, sessionToken, challenge });
    const prompt = await request('eula.prepare');
    assert.ok(prompt.daemonPid === pid && prompt.ok && prompt.instanceId === id && prompt.state === 'confirm' && prompt.challenge);
    assert.deepEqual(inspect(id), original);
    const result = await request('eula.confirm', prompt.challenge);
    assert.ok(result.daemonPid === pid && result.ok && result.instanceId === id && result.state === 'accepted' && result.consentId);
  }
  return { data, nonce, inspect, confirm };
}
