import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { get } from 'node:http';
import { LogBuffer } from '../runtime/log-buffer.js';
import { createApp } from '../server/app.js';
import { EventBus } from '../server/events.js';

const events = '/api/v1/events?topics=instance';
const logs = '/api/v1/instances/mine/logs/stream';
const authorization = 'Bearer synthetic';

async function fixture(t, extra = {}, access = {}) {
  const bus = new EventBus({ bufferSize: 4 });
  const buffer = new LogBuffer({ capacity: 3 });
  const { server } = createApp({
    config: {
      host: '127.0.0.1', port: 0, version: 'test',
      limits: {
        heartbeatMs: 60000, sseMaxGlobal: 4, sseMaxPerSession: 2, sseMaxPending: 10,
        authFailuresPerMinute: 5, requestTimeoutMs: 10000, headersTimeoutMs: 5000, keepAliveTimeoutMs: 1000,
      },
    },
    bus,
    services: { instances: { get: id => ({ id }) }, processManager: { logBuffer: () => buffer }, ...extra },
    tokenStore: {
      verify: header => header === authorization ? { sessionId: 'reader', scopes: ['read'], instanceIds: ['mine'], ...access } : null,
      hasScope: (session, scope) => session.scopes.includes(scope),
    },
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => {
    server.close(resolve);
    server.closeAllConnections();
  }));
  const base = 'http://127.0.0.1:' + server.address().port;

  // Delimit replay + live frames with a comment, so absence of an event can
  // be checked without waiting for a timeout or a heartbeat.
  async function read(path, id, live, epoch) {
    let outgoing, closed;
    server.prependOnceListener('request', (_req, res) => {
      outgoing = res;
      closed = once(res, 'close');
    });
    const headers = { authorization };
    if (epoch) headers['X-BlockIsle-Event-Epoch'] = epoch;
    if (id !== undefined) headers['Last-Event-ID'] = String(id);
    const request = get(base + path, { headers, signal: AbortSignal.timeout(3000) });
    const [response] = await once(request, 'response');
    let text = '';
    try {
      assert.equal(response.statusCode, 200);
      const current = response.headers['x-blockisle-event-epoch'];
      assert.match(current, /^[0-9a-f-]{36}$/);
      live?.(outgoing, current);
      outgoing.write(': done\n\n');
      response.setEncoding('utf8');
      for await (const chunk of response) {
        text += chunk;
        if (text.includes(': done\n\n')) break;
      }
      assert.match(text, /: done\n\n$/);
    } finally {
      request.destroy();
      await closed;
    }
    assert.equal(bus.listeners.size, 0);
    return text.split('\n\n').filter(frame => frame && !frame.startsWith(':')).map(frame => {
      const payload = JSON.parse(frame.match(/^data: (.+)$/m)[1]);
      const event = frame.match(/^event: (.+)$/m)[1];
      if (event === 'downloads.summary') {
        assert.doesNotMatch(frame, /^id:/m);
        return { downloads: payload };
      }
      if (event === 'stream.dropped') return { dropped: payload.dropped };
      assert.equal(payload.topic, event);
      assert.equal(frame.match(/^id: (.+)$/m)[1], String(payload.seq));
      if (event === 'stream.reset') {
        assert.equal(payload.instanceId, path.startsWith(logs) ? 'mine' : null);
        assert.deepEqual(payload.data, { firstSeq: payload.firstSeq });
        assert.equal(payload.firstSeq, payload.seq + 1);
        return { reset: payload.seq };
      }
      assert.equal(payload.instanceId, 'mine');
      if (event === 'log.line') assert.equal(payload.seq, payload.data.seq);
      return payload.seq;
    });
  }
  const publish = (topic = 'instance.state', instanceId = 'mine') => bus.publish(topic, {}, { instanceId });
  const line = () => bus.publish('log.line', buffer.append('stdout', 'synthetic'), { instanceId: 'mine' });
  return { server, base, read, publish, line };
}

for (const [name, path, action] of [
  ['global', events + '&lastEventId=900', 'publish'],
  ['log', logs + '?fromSeq=900', 'line'],
]) {
  test(name + ' SSE resets an empty ring and a disconnect after the reset still replays sequence 1', async t => {
    const ctx = await fixture(t);
    const emit = ctx[action];
    const frames = await ctx.read(path);
    assert.deepEqual(frames, [{ reset: 0 }]);
    emit();
    // Last-Event-ID: 0 must take precedence over the old URL cursor.
    assert.deepEqual(await ctx.read(path, frames[0].reset, () => emit()), [1, 2]);
    assert.deepEqual(await ctx.read(path, 2, () => emit()), [3]);
  });

  test(name + ' uses the daemon identity if new sequence numbers have already caught up', async t => {
    const before = await fixture(t);
    before[action]();
    let oldEpoch, newEpoch;
    assert.deepEqual(await before.read(path, 0, (_, e) => { oldEpoch = e; }), [1]);
    const after = await fixture(t);
    after[action]();
    assert.deepEqual(await after.read(path, 1, (_, e) => { newEpoch = e; }, oldEpoch), [{ reset: 0 }, 1]);
    assert.notEqual(newEpoch, oldEpoch);
    after[action]();
    assert.deepEqual(await after.read(path, 1, undefined, oldEpoch), [{ reset: 0 }, 1, 2]);
    assert.deepEqual(await after.read(path, 1, undefined, newEpoch), [2]);
    assert.deepEqual(await after.read(path, 1), [2]);
  });

  test(name + ' SSE accepts the first live event immediately after an empty reset', async t => {
    const ctx = await fixture(t);
    assert.deepEqual(await ctx.read(path, 900, () => ctx[action]()), [{ reset: 0 }, 1]);
  });
}

test('global SSE filters replay and live events after future and expired cursors', async t => {
  const { read, publish } = await fixture(t);
  publish();
  publish();
  publish();
  publish('instance.state', 'other');
  publish('log.line');
  publish('instance.javaBinding.changed');
  for (const id of [undefined, 0, 2]) assert.deepEqual(await read(events, id), [3, 6]);
  for (const id of [1, 900]) {
    const replay = await read(events, id);
    assert.deepEqual(replay, [{ reset: 2 }, 3, 6]);
    assert.deepEqual(await read(events, replay[0].reset), [3, 6]);
  }
  assert.deepEqual(await read(events, 900, () => {
    publish('instance.state', 'other');
    publish('instance.state', null);
    publish('operation.updated');
    publish();
  }), [{ reset: 2 }, 3, 6, 10]);
});

test('log SSE uses the instance high-water mark and keeps exact gap semantics for older cursors', async t => {
  const { read, publish, line, base } = await fixture(t);
  for (let i = 0; i < 10; i++) publish();
  for (let i = 0; i < 5; i++) line();
  assert.deepEqual(await read(logs), [{ dropped: 2 }, 3, 4, 5]);
  assert.deepEqual(await read(logs, 1), [{ dropped: 1 }, 3, 4, 5]);
  assert.deepEqual(await read(logs, 8), [{ reset: 2 }, 3, 4, 5]);
  assert.deepEqual(await read(logs, 2, () => line()), [3, 4, 5, 6]);
  const denied = await fetch(base + logs.replace('mine', 'other') + '?fromSeq=900', { headers: { authorization } });
  assert.equal(denied.status, 403);
  await denied.body.cancel();
});

test('log SSE resumes after backpressure on reset without repeating it or losing the gap', async t => {
  const { server, read, line } = await fixture(t);
  server.prependListener('request', (_req, res) => {
    const write = res.write.bind(res);
    res.write = (chunk, ...args) => write(chunk, ...args) && !chunk.includes('event: stream.reset\n');
  });
  assert.deepEqual(await read(logs, 900, res => {
    for (let i = 0; i < 5; i++) line();
    res.emit('drain');
  }), [{ reset: 0 }, { dropped: 2 }, 3, 4, 5]);
});

const summaryPath = events + ',downloads.summary';

function sample(id, instanceId, bytes = 200) {
  return { id, instanceId, sample: { state: 'downloading', bytes, total: 800, speed: 128, meter: 'active',
    id, filename: 'sensitive-name', url: 'sensitive-url' } };
}

const oneLive = { active: 1, waiting: 0, paused: 0, processing: 0, bytesPerSecond: 128,
  progress: { scope: 'file', receivedBytes: 200, totalBytes: 800 } };

test('only explicit summary subscribers see counts, scoped exactly like the transfer list', async t => {
  let subscriptions = 0;
  let stops = 0;
  let changed;
  const visible = sample('wanted', 'mine');
  const hidden = [sample('private', 'mine'), sample('global', null), sample('other', 'theirs')];
  const ctx = await fixture(t, {
    marketplaceAttempts: { assertOperationAccess(_session, id) {
      if (id === 'private') throw Object.assign(Error('unrelated'), { code: 'OPERATION_NOT_FOUND' });
      if (id === 'unknown') throw Error('read failed');
    } },
    operations: { transfers: { observeDownloads(handler) {
      subscriptions++;
      changed = handler;
      handler([...hidden, visible]);
      return () => { stops++; };
    } } },
  });
  for (const path of [events, '/api/v1/events', '/api/v1/events?topics=downloads']) {
    assert.deepEqual(await ctx.read(path), []);
  }
  assert.equal(subscriptions, 0);
  ctx.publish();
  assert.deepEqual(await ctx.read(summaryPath, 1, () => {
    changed([visible]); // Removing tasks outside this scope makes no change.
    changed([visible, sample('unknown', 'mine')]);
    changed(hidden);
    ctx.publish();
    changed([visible]);
    changed([visible, { ...sample('second', 'mine'), sample: { state: 'downloading', meter: 'starting' } }]);
  }), [{ downloads: oneLive }, { downloads: null }, 2, { downloads: oneLive },
    { downloads: { active: 2, waiting: 0, paused: 0, processing: 0, bytesPerSecond: null } }]);
  assert.equal(stops, 1);
  // Only the instance event can advance or be replayed from the cursor.
  assert.deepEqual(await ctx.read(summaryPath, 1), [2, { downloads: oneLive }]);
  assert.equal(stops, 2);
});

test('global read access does not grant global download access, and deleted instances are excluded', async t => {
  const rows = [sample('wanted', 'mine'), sample('gone', 'deleted'), sample('global', null)];
  const services = {
    instances: { get: id => ({ id, deletedAtMs: id === 'deleted' ? 1 : null }) },
    operations: { transfers: { observeDownloads(fn) { fn(rows); return () => {}; } } },
  };
  for (const [admin, ids, active] of [[true, null, 2], [false, null, 1], [true, ['mine'], 1]]) {
    const { read } = await fixture(t, services, { instanceIds: ids, scopes: admin ? ['read', 'admin'] : ['read'] });
    const frames = await read(summaryPath);
    assert.deepEqual(frames, [{ downloads: active === 1 ? oneLive :
      { active: 2, waiting: 0, paused: 0, processing: 0, bytesPerSecond: 256 } }]);
  }
});

test('a blocked stream coalesces updates after replayable events without queuing stale download readings', async t => {
  let update;
  const { server, read, publish } = await fixture(t, {
    operations: { transfers: { observeDownloads(handler) {
      update = bytes => handler([sample('wanted', 'mine', bytes)]);
      update(200);
      return () => {};
    } } },
  });
  server.prependListener('request', (_req, res) => {
    const write = res.write.bind(res);
    let block = true;
    res.write = (chunk, ...args) => {
      const ok = write(chunk, ...args);
      if (block && chunk.includes('event: downloads.summary')) { block = false; return false; }
      return ok;
    };
  });
  assert.deepEqual(await read(summaryPath, 0, res => {
    publish();
    for (let i = 201; i <= 800; i++) update(i);
    res.emit('drain');
  }), [{ downloads: oneLive }, 1, { downloads: { ...oneLive, progress: { ...oneLive.progress, receivedBytes: 800 } } }]);
});
