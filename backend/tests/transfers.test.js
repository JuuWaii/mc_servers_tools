import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';
import { ERRORS } from '../core/errors.js';
import { createApp } from '../server/app.js';
import { EventBus } from '../server/events.js';
import { TransferCenter, transferFor } from '../sources/transfer-center.mjs';

test('transfer routes isolate private attempts, instances, global downloads and pause vs commit permissions', async t => {
  const root = await mkdtemp(join(tmpdir(), 'blockisle-transfer-acl-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const center = new TransferCenter(root);
  await center.initialize();
  const sessions = {
    owner: { scopes: ['read', 'operate', 'admin'], instanceIds: null },
    reader: { scopes: ['read'], instanceIds: ['A'] },
    operator: { scopes: ['read', 'operate'], instanceIds: ['A'] },
    limited: { scopes: ['read', 'operate', 'admin'], instanceIds: ['B'] },
  };
  const tokenStore = {
    verify: value => {
      const key = value?.slice(7);
      return Object.hasOwn(sessions, key) ? { ...sessions[key], sessionId: key } : null;
    },
    hasScope: (session, scope) => session.scopes.includes(scope),
  };
  const app = createApp({
    config: { dataDir: root, port: 0, host: '127.0.0.1', limits: { maxBodyBytes: 65536, authFailuresPerMinute: 100,
      requestTimeoutMs: 10000, headersTimeoutMs: 5000, keepAliveTimeoutMs: 1000 } },
    bus: new EventBus({ bufferSize: 10 }), tokenStore,
    services: {
      operations: { transfers: center }, instances: { get: id => id === 'deleted' ? null : { name: '服务器 ' + id } },
      marketplaceAttempts: { assertOperationAccess(session, id) {
        if (id === 'private' && session.sessionId !== 'operator') throw ERRORS.OPERATION_NOT_FOUND();
      } },
    },
  });
  app.server.listen(0, '127.0.0.1');
  await once(app.server, 'listening');
  t.after(() => new Promise(resolve => app.server.close(resolve)));
  const request = async (role, path = '', body) => {
    const result = await fetch('http://127.0.0.1:' + app.server.address().port + '/api/v1/transfers' + path, {
      method: body ? 'PUT' : path ? 'POST' : 'GET',
      headers: { authorization: 'Bearer ' + role, 'content-type': 'application/json' },
      body: body && JSON.stringify(body),
    });
    return { status: result.status, body: await result.json() };
  };
  function register(id, instanceId, kind = 'core.install') {
    const op = { controller: new AbortController(), id, kind, instanceId, state: 'running',
      progress: { phase: 'download', url: 'private-path', detail: 'private-path' }, cancellable: true };
    center.register(op);
    const task = transferFor(op.controller.signal);
    task.status = 'downloading';
    task.hasFile = true;
    task.measure(400, 1000);
    return op;
  }
  const a = register('first', 'A');
  register('second', 'B');
  register('private', 'A', 'components.install');
  register('java', 'A', 'runtime.provision');
  register('global', null, 'runtime.library.install');
  register('removed', 'deleted');
  const reader = await request('reader');
  assert.equal(reader.status, 200);
  assert.deepEqual(reader.body.items.map(i => i.id), ['java', 'first']);
  assert.ok(reader.body.items.every(i => !i.pausable && !i.cancellable && i.instanceName === '服务器 A'));
  assert.doesNotMatch(JSON.stringify(reader.body), /private-path/);
  assert.equal((await request('reader', '/first/pause')).status, 403);
  const op = (await request('operator')).body;
  assert.deepEqual(op.items.map(i => i.id), ['java', 'private', 'first']);
  assert.equal(op.items[0].pausable, false);
  assert.equal(op.canConfigure, false);
  assert.equal((await request('operator', '/java/pause')).status, 403);
  assert.equal((await request('operator', '/second/pause')).status, 404);
  assert.equal((await request('owner', '/private/pause')).status, 404);
  assert.equal((await request('operator', '/first/pause')).status, 200);
  assert.equal((await request('operator', '/first/pause')).status, 409);
  assert.equal((await request('operator')).body.items.at(-1).state, 'paused');
  assert.equal((await request('operator', '/first/resume')).status, 200);
  a.committing = true;
  assert.equal((await request('owner', '/first/pause')).status, 409);
  assert.deepEqual((await request('limited')).body.items.map(i => i.id), ['second']);
  assert.equal((await request('limited', '/preferences', { parallelism: 4 })).status, 403);
  assert.equal((await request('owner', '/preferences', { parallelism: 8 })).status, 400);
  assert.equal((await request('owner', '/preferences', { parallelism: 4, url: 'untrusted' })).status, 400);
  assert.equal((await request('owner', '/preferences', { parallelism: 4 })).status, 200);
  const admin = (await request('owner')).body;
  assert.equal(admin.parallelism, 4);
  assert.equal(admin.canConfigure, true);
  assert.equal(admin.canControlQueue, true);
  assert.equal(reader.body.canControlQueue, false);
  assert.equal(admin.limitKiBps, 0);
  assert.equal((await request('reader', '/pause-all')).status, 403);
  assert.equal((await request('limited', '/preferences', { limitKiBps: 12 })).status, 403);
  assert.equal((await request('operator', '/preferences', { limitKiBps: 120 })).status, 403);
  assert.equal((await request('owner', '/preferences', { limitKiBps: 12.5 })).status, 400);
  assert.deepEqual((await request('owner', '/preferences', { limitKiBps: 777 })).body, { parallelism: 4, limitKiBps: 777 });
  assert.equal((await request('reader')).body.limitKiBps, 777);

  // Committing A and admin-only Java are ineligible. The scoped operator
  // owns the private attempt, which is still invisible to the global owner.
  assert.equal((await request('operator', '/pause-all')).body.changed, 1);
  assert.equal((await request('operator')).body.items.find(i => i.id === 'private').batchPaused, true);
  assert.equal((await request('limited', '/second/pause')).status, 200);
  assert.equal((await request('owner', '/pause-all')).body.changed, 2);
  assert.equal((await request('owner', '/pause-all')).body.changed, 0);
  assert.equal((await request('limited', '/resume-all')).body.changed, 0);
  assert.equal((await request('owner', '/resume-all')).body.changed, 2);
  assert.equal((await request('limited')).body.items[0].state, 'paused');
  assert.equal((await request('operator', '/resume-all')).body.changed, 1);
  assert.equal((await request('limited', '/second/resume')).status, 200);
  assert.equal((await request('limited', '/pause-all')).body.changed, 1);
  const other = (await request('owner')).body;
  assert.equal(other.items.find(i => i.id === 'second').batchPaused, false);
  assert.doesNotMatch(JSON.stringify(other), /batchSession|sessionId|limited|private/);
  assert.equal((await request('owner', '/resume-all')).body.changed, 0);
  delete sessions.limited;
  assert.equal((await request('limited', '/resume-all')).status, 401);
  assert.equal((await request('owner', '/second/resume')).status, 200);

  // Revoke during asynchronous persistence, before the atomic rename.
  const original = center.store.write.bind(center.store);
  center.store.write = (name, value, authorize) => original(name, value, () => {
    delete sessions.owner;
    authorize();
  });
  assert.equal((await request('owner', '/preferences', { limitKiBps: 0 })).status, 401);
  assert.equal(center.limitKiBps, 777);
  assert.equal((await center.store.read('preferences.json')).limitKiBps, 777);
  assert.deepEqual(admin.items.map(i => i.id), ['global', 'java', 'second', 'first']);
});
