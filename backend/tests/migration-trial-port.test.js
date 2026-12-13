import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createSocket } from 'node:dgram';
import { EventEmitter, once } from 'node:events';
import { createServer } from 'node:net';
import { reserveTrialPort } from '../runtime/migration-trial-port.js';

async function bindTcp(port) {
  const server = createServer();
  const ready = once(server, 'listening');
  server.listen({ host: '127.0.0.1', port, exclusive: true });
  await ready;
  return server;
}

async function bindUdp(port) {
  const socket = createSocket('udp4');
  try {
    const ready = once(socket, 'listening');
    socket.bind({ address: '127.0.0.1', port, exclusive: true });
    await ready;
    return socket;
  } catch (error) {
    socket.close();
    throw error;
  }
}

test('simultaneous trials keep distinct loopback ports through the Java startup gap', async t => {
  const leases = await Promise.all(Array.from({ length: 5 }, () => reserveTrialPort()));
  t.after(() => Promise.all(leases.map(lease => lease.release())));
  assert.equal(new Set(leases.map(lease => lease.port)).size, leases.length);
  for (const { port } of leases) {
    assert.ok(port >= 40000 && port < 40100);
    const tcp = await bindTcp(port);
    t.after(() => tcp.close());
  }
});

test('a different process cannot claim the same trial number before the JVM starts', { timeout: 15000 }, async t => {
  const first = await reserveTrialPort();
  t.after(() => first.release());
  const moduleUrl = new URL('../runtime/migration-trial-port.js', import.meta.url).href;
  const child = spawn(process.execPath, ['--input-type=module', '--eval', [
    'import { reserveTrialPort } from ' + JSON.stringify(moduleUrl) + ';',
    'const second = await reserveTrialPort();',
    'console.log(second.port);',
    'await second.release();',
  ].join('\n')], { stdio: ['ignore', 'pipe', 'inherit'] });
  let output = '';
  child.stdout.on('data', chunk => { output += chunk; });
  const [code] = await once(child, 'close');
  assert.equal(code, 0);
  const other = Number(output.trim());
  assert.ok(other >= 40000 && other < 40100);
  assert.notEqual(other, first.port);
});

test('an occupied TCP port is skipped and the rejected reservation is released', async t => {
  const candidate = await reserveTrialPort();
  t.after(() => candidate.release());
  const tcp = await bindTcp(candidate.port);
  t.after(() => tcp.close());
  await candidate.release();
  const next = await reserveTrialPort();
  t.after(() => next.release());
  assert.notEqual(next.port, candidate.port);
  const available = await bindUdp(candidate.port);
  available.close();
});

test('failure during a trial keeps its number until child close and releases exactly once', async t => {
  const lease = await reserveTrialPort();
  const child = new EventEmitter();
  t.after(async () => { child.emit('close'); await lease.release(); });
  lease.track(child);
  await lease.release();
  await assert.rejects(bindUdp(lease.port), { code: 'EADDRINUSE' });
  child.emit('close');
  await lease.release();
  const available = await bindUdp(lease.port);
  available.close();
});

test('normal child exit retains the reservation through final evidence collection', async t => {
  const lease = await reserveTrialPort();
  t.after(() => lease.release());
  const child = new EventEmitter();
  lease.track(child);
  child.emit('close');
  await assert.rejects(bindUdp(lease.port), { code: 'EADDRINUSE' });
  await lease.release();
  const available = await bindUdp(lease.port);
  available.close();
});
