import assert from 'node:assert/strict';
import { createServer } from 'node:net';
import { once } from 'node:events';
import { test } from 'node:test';
import { queryMinecraftPlayerStatus } from '../runtime/minecraft-player-status.js';

async function probe(t, send) {
  const server = createServer(socket => socket.once('data', () => send(socket)));
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => server.close(resolve)));
  return queryMinecraftPlayerStatus(server.address().port);
}

function frame(status) {
  const json = Buffer.from(JSON.stringify(status));
  assert.ok(json.length < 125);
  return Buffer.concat([Buffer.from([2 + json.length, 0, json.length]), json]);
}

test('Minecraft Status accepts a fragmented response and returns only player counts', async t => {
  const bytes = frame({ version: { name: 'Vanilla' }, players: { online: 0, max: 20, sample: [{ name: 'hidden' }] } });
  const result = await probe(t, socket => {
    socket.write(bytes.subarray(0, 2));
    setTimeout(() => socket.end(bytes.subarray(2)), 15);
  });
  assert.deepEqual(result, { online: 0, max: 20, reason: null });
});

test('Minecraft Status reports unavailable counts for missing players and malformed/oversized frames', async t => {
  assert.equal(await probe(t, socket => socket.end(frame({ players: { online: '0', max: 20 } }))), null);
  assert.equal(await probe(t, socket => socket.end(Buffer.from([0x80, 0x80, 0x04]))), null);
  assert.equal(await queryMinecraftPlayerStatus(-1), null);
});
