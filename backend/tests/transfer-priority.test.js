import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setImmediate as turn } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { openDatabase } from '../db/database.js';
import { InstanceRepository } from '../db/repositories.js';
import { OperationService } from '../runtime/operations.js';
import { createApp } from '../server/app.js';
import { EventBus } from '../server/events.js';
import { putPlan } from '../imports/plans.mjs';
import { MarketplaceAttempts } from '../sources/marketplace-attempts.mjs';
import { capacity, runOperation } from '../sources/operations.mjs';
import { TransferCenter, transferFor } from '../sources/transfer-center.mjs';

const idle = { active: 0, queued: 0, pending: 0, maxActive: 2, maxQueue: 16 };

async function fixture(t) {
  assert.deepEqual(capacity(), idle);
  const dataDir = await mkdtemp(join(tmpdir(), 'blockisle-priority-'));
  const db = openDatabase(join(dataDir, 'data.sqlite'), fileURLToPath(new URL('../db/migrations/', import.meta.url)));
  const bus = new EventBus();
  const center = new TransferCenter(dataDir);
  const operations = new OperationService({ db, bus, transfers: center });
  const instances = new InstanceRepository(db);
  const instanceId = randomUUID();
  instances.insert({ id: instanceId, name: 'test', mcVersion: '1.21.4', core: 'paper', rootDir: join(dataDir, instanceId),
    state: 'stopped', createdAtMs: 1, updatedAtMs: 1 });
  const marketplaceAttempts = new MarketplaceAttempts({ db, instances, operations });
  const services = { operations, instances, marketplaceAttempts };
  const admin = { scopes: ['read', 'operate', 'admin'], instanceIds: null };
  const roles = {
    owner: admin, peer: admin, scoped: { ...admin, instanceIds: [instanceId] },
    viewer: { scopes: ['read', 'admin'], instanceIds: null },
    operator: { scopes: ['read', 'operate'], instanceIds: null },
    noRead: { scopes: ['operate', 'admin'], instanceIds: null },
  };
  const tokenStore = {
    verify(header) {
      const sessionId = header.slice(7);
      return Object.hasOwn(roles, sessionId) ? { sessionId, ...roles[sessionId] } : null;
    },
    hasScope: (session, scope) => session.scopes.includes(scope),
  };
  const { server } = createApp({ config: { port: 0, dataDir, limits: { authFailuresPerMinute: 50 } }, services, tokenStore, bus });
  const gates = [];
  function gate() {
    const latch = Promise.withResolvers();
    gates.push(latch);
    return latch;
  }
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => {
    try {
      const running = operations.beginShutdown();
      for (const latch of gates) latch.resolve();
      await Promise.all(running.map(op => op.done));
      assert.deepEqual(capacity(), idle);
    } finally {
      await new Promise(resolve => server.close(resolve));
      db.close();
      await rm(dataDir, { recursive: true, force: true });
    }
  });
  async function request(path = '', status = 200, role = 'owner', body) {
    const response = await fetch('http://127.0.0.1:' + server.address().port + '/api/v1/transfers' + path, {
      method: path ? 'POST' : 'GET', headers: { authorization: 'Bearer ' + role }, body,
    });
    const json = await response.json();
    assert.equal(response.status, status, JSON.stringify(json));
    return json;
  }
  const promote = (op, ...args) => request('/' + op.id + '/prioritize', ...args);
  const starts = [];
  function submit(options = {}, work) {
    const run = ctx => {
      starts.push(ctx.operationId);
      return work?.(ctx);
    };
    if (options.owner) {
      const session = tokenStore.verify('Bearer ' + options.owner);
      const { operation } = marketplaceAttempts.submit({ session, key: randomUUID(), kind: 'import.commit',
        body: { name: randomUUID() }, run });
      return operations.runs.get(operation.id);
    }
    return runOperation({ services, kind: 'core.install', instanceId, ...options, run });
  }
  function block() {
    const latch = gate();
    const op = submit({}, () => latch.promise);
    return { op, release: latch.resolve };
  }
  return { server, operations, instances, instanceId, tokenStore, center, request, promote, starts, submit, gate, block };
}

test('selected .mrpack downloads can move before first contact without revealing the submitted name or archive paths', async t => {
  const { block, request, promote, server } = await fixture(t);
  block(); block();
  const optional = { action: 'optional', size: 100, path: 'private-a.jar' };
  const plan = { format: 'modrinth-mrpack', status: 'ready-for-confirmation', blockers: [],
    game: { minecraft: '1.21.4' }, loader: { kind: 'fabric-loader' },
    files: [optional, { action: 'install', size: 23, path: 'private-b.jar' }] };
  async function enqueue(p, includeOptional = []) {
    const { planId } = putPlan(p, { owner: 'owner' });
    const res = await fetch('http://127.0.0.1:' + server.address().port + '/api/v1/imports', {
      method: 'POST', headers: { authorization: 'Bearer owner', 'content-type': 'application/json' },
      body: JSON.stringify({ confirm: true, planId, name: 'private-instance', includeOptional }),
    });
    const json = await res.json();
    assert.equal(res.status, 202, JSON.stringify(json));
    return json.operation;
  }
  const one = await enqueue(plan);
  const local = await enqueue({ ...plan, files: [optional] });
  const two = await enqueue(plan, [optional.path]);
  const hidden = await enqueue({ ...plan, format: 'server-zip' });
  const view = await request();
  checkPositions(view, [one, two]);
  assert.doesNotMatch(JSON.stringify(view), /private-|\.jar/);
  assert.equal(view.items.find(x => x.id === one.id).pack, undefined);
  const batch = view.items.find(x => x.id === two.id);
  assert.equal(batch.label, 'Fabric 1.21.4');
  assert.deepEqual(batch.pack, { completed: 0, total: 2, verifiedBytes: 0, receivedBytes: 0, totalBytes: 123 });
  await promote(local, 404);
  await promote(hidden, 404);
  await promote(two);
  checkPositions(await request(), [two, one]);
  assert.ok(!(await request('', 200, 'scoped')).items.some(x => x.kind === 'import.commit'));
});

function checkPositions(view, expected) {
  assert.equal(view.canPrioritize, true);
  const numbered = view.items.filter(item => Object.hasOwn(item, 'queuePosition'));
  numbered.sort((a, b) => a.queuePosition - b.queuePosition);
  assert.deepEqual(numbered.map(item => [item.id, item.queuePosition]), expected.map((op, i) => [op.id, i + 1]));
}

test('promote rotates only visible worker slots, preserving private, local, paused and unrelated FIFO entries', async t => {
  const { block, submit, starts, request, promote, operations } = await fixture(t);
  const one = block();
  const two = block();
  const hiddenFirst = submit({ owner: 'peer' });
  const a = submit({ kind: 'core.library.download', instanceId: null });
  const hidden = submit({ owner: 'peer' });
  const b = submit({ kind: 'components.upgrade', remoteFile: true });
  const paused = submit();
  const unrelated = submit({ kind: 'other.operation' });
  const local = submit({ kind: 'components.install' });
  const pack = submit({ owner: 'owner' });
  const d = submit({ kind: 'core.installer.download' });

  await request('/' + paused.id + '/pause');
  const view = await request();
  checkPositions(view, [a, b, pack, d]);
  checkPositions(await request('', 200, 'peer'), [hiddenFirst, a, hidden, b, d]);
  for (const op of [hiddenFirst, hidden, unrelated, local, { id: randomUUID() }]) {
    assert.ok(!JSON.stringify(view).includes(op.id));
    assert.equal((await promote(op, 404)).error.code, 'OPERATION_NOT_FOUND');
  }
  for (const op of [one.op, paused, a]) await promote(op, 409);
  assert.deepEqual(await promote(pack), { ok: true });
  await promote(pack, 409);
  checkPositions(await request(), [pack, a, b, d]);
  checkPositions(await request('', 200, 'peer'), [hiddenFirst, hidden, a, b, d]);
  assert.deepEqual(starts, [one.op.id, two.op.id]);
  assert.deepEqual(capacity(), { ...idle, active: 2, queued: 9 });
  await request('/' + paused.id + '/resume');
  checkPositions(await request(), [pack, a, paused, b, d]);

  // Drain just one worker. Observe actual execution, not only the HTTP order.
  one.release();
  await d.done;
  const expected = [one.op, two.op, hiddenFirst, pack, hidden, a, paused, unrelated, local, b, d];
  assert.deepEqual(starts, expected.map(op => op.id));
  assert.equal(operations.runs.size, expected.length);
  assert.equal(capacity().active, 1);
  await promote(pack, 409);
  two.release();
  await two.op.done;
  assert.ok(expected.every(op => op.state === 'succeeded'));
});

test('concurrent promotions each use the current queue, and a stale target cannot replace its successor', async t => {
  const { block, submit, starts, request, promote } = await fixture(t);
  const one = block();
  const two = block();
  const a = block();
  const [b, c, d] = Array.from({ length: 3 }, () => submit());
  checkPositions(await request(), [a.op, b, c, d]);
  await Promise.all([promote(c), promote(d, 200, 'peer')]);
  const fresh = await request();
  const first = fresh.items.find(item => item.queuePosition === 1);
  const pair = first.id === c.id ? [c, d] : [d, c];
  checkPositions(fresh, [...pair, a.op, b]);
  one.release();
  await pair[1].done;
  await promote(a.op, 409);
  checkPositions(await request(), [b]);
  a.release();
  await b.done;
  assert.deepEqual(starts, [one.op, two.op, ...pair, a.op, b].map(op => op.id));
});

test('only unrestricted administrators see positions or act, and authorization is checked again before rotation', async t => {
  const { block, submit, request, promote, tokenStore, operations, instances, instanceId } = await fixture(t);
  block();
  block();
  const a = submit({ kind: 'core.library.download', instanceId: null });
  const b = submit({ kind: 'components.install', remoteFile: true });
  const committing = submit();
  await turn();
  operations.beginCommit(committing);
  checkPositions(await request(), [a, b]);
  await promote(committing, 409);
  for (const role of ['viewer', 'operator', 'scoped']) {
    const view = await request('', 200, role);
    assert.ok(!Object.hasOwn(view, 'canPrioritize'));
    assert.ok(view.items.some(item => item.id === b.id));
    assert.ok(view.items.every(item => !Object.hasOwn(item, 'queuePosition')));
    await promote(b, 403, role);
    await promote({ id: randomUUID() }, 403, role);
  }
  await promote(b, 403, 'noRead');
  await promote(b, 400, 'owner', '{}');
  await request('/' + b.id + '/prioritize?position=1', 400);
  const verify = tokenStore.verify;
  for (const role of ['scoped', 'viewer', 'operator', 'noRead', 'peer', 'revoked']) {
    let checks = 0;
    tokenStore.verify = header => ++checks === 1 ? verify(header) : verify('Bearer ' + role);
    await promote(b, role === 'revoked' ? 401 : 403);
    tokenStore.verify = verify;
    checkPositions(await request(), [a, b]);
  }
  instances.db.prepare('UPDATE instance SET deleted_at_ms=1 WHERE id=?').run(instanceId);
  await promote(b, 404);
  checkPositions(await request(), [a]);
});

test('paused workers rejoin within the admission bound and cancelling rotated entries cannot strand a slot', async t => {
  const { block, submit, starts, request, promote, operations } = await fixture(t);
  const one = block();
  const two = block();
  const jobs = Array.from({ length: 16 }, () => submit());
  const solo = jobs[3];
  await request('/' + solo.id + '/pause');
  await promote(jobs.at(-1));
  assert.deepEqual(await request('/pause-all'), { changed: 15 });
  checkPositions(await request(), []);
  await promote(jobs[0], 409);
  one.release();
  two.release();
  await Promise.all([one.op.done, two.op.done]);
  await turn();
  assert.deepEqual(capacity(), idle);
  assert.deepEqual(starts, [one.op.id, two.op.id]);

  // Once parked, each job rejoins as a new waiter while continuing to
  // occupy exactly one admission. Another session cannot wake this batch.
  const third = block();
  const fourth = block();
  const full = () => assert.throws(() => submit(), { code: 'OPERATION_QUEUE_FULL' });
  full();
  assert.deepEqual(await request('/resume-all', 200, 'peer'), { changed: 0 });
  assert.deepEqual(await request('/resume-all'), { changed: 15 });
  const others = jobs.filter(op => op !== solo);
  checkPositions(await request(), others);
  await request('/' + solo.id + '/resume');
  checkPositions(await request(), [...others, solo]);
  await promote(solo);
  checkPositions(await request(), [solo, ...others]);
  assert.deepEqual(capacity(), { ...idle, active: 2, queued: 16 });
  full();
  operations.cancel(solo.id);
  operations.cancel(others[0].id);
  await Promise.all([solo.done, others[0].done]);
  await promote(solo, 409);
  const tail = [submit(), submit()];
  full();
  await promote(others.at(-1));
  const order = [others.at(-1), ...others.slice(1, -1), ...tail];
  checkPositions(await request(), order);
  third.release();
  await tail[1].done;
  assert.deepEqual(starts.slice(2), [third.op, fourth.op, ...order].map(op => op.id));
  assert.ok(order.every(op => op.state === 'succeeded'));
  assert.equal(capacity().active, 1);
  fourth.release();
  await fourth.op.done;
  assert.deepEqual(capacity(), idle);
});

test('file-slot waiters never get source positions and priority cannot displace an active stream', async t => {
  const { operations, gate, submit, request, promote } = await fixture(t);
  const streams = [];
  const file = (id, signal, latch) => transferFor(signal).run(10, null, async () => {
    streams.push(id);
    await latch?.promise;
    return { size: 10 };
  });
  // As with Java downloads, these use the file pool directly.
  const first = gate();
  const second = gate();
  const direct = [first, second, null].map(latch => {
    const op = operations.create({ kind: 'runtime.library.install' });
    return operations.start(op, ({ signal }) => file(op.id, signal, latch));
  });
  const viaWorker = () => submit({}, ({ signal, operationId }) => file(operationId, signal));
  const [one, two, a, b] = Array.from({ length: 4 }, viaWorker);
  const view = await request();
  checkPositions(view, [a, b]);
  for (const op of [direct[2], one, two]) {
    assert.equal(view.items.find(row => row.id === op.id).state, 'queued');
    await promote(op, 409);
  }
  await promote(direct[0], 409);
  await promote(b);
  checkPositions(await request(), [b, a]);
  assert.deepEqual(streams, [direct[0].id, direct[1].id]);
  first.resolve();
  await a.done;
  assert.deepEqual(streams, [...direct, one, two, b, a].map(op => op.id));
  second.resolve();
  await direct[1].done;
});

test('a cancellation at the slot handoff does not execute work or lose the worker', async t => {
  const { block, starts, submit, promote, operations } = await fixture(t);
  const first = block();
  const second = block();
  const a = submit();
  const b = submit();
  await promote(b);
  first.release();
  // Catch the handoff after release() detaches the waiter's abort handler
  // and resolves acquire(), just before its awaiting continuation runs.
  for (let i = 0; i < 20 && capacity().queued === 2; i++) await Promise.resolve();
  assert.equal(capacity().queued, 1);
  assert.equal(transferFor(b.controller.signal).status, 'waiting');
  operations.cancel(b.id);
  await Promise.all([b.done, a.done]);
  assert.equal(b.state, 'cancelled');
  assert.deepEqual(starts, [first.op.id, second.op.id, a.id]);
  assert.deepEqual(capacity(), { ...idle, active: 1 });
});
