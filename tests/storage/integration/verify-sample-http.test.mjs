// R4 Round31: production HTTP verify sample validation (1..10000 / null).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { bootTestBackend, startApp, closeApp, httpJson, pollOperation } from './http-boot.mjs';
import { makeWorld } from '../lib/fixtures.mjs';

test('verify sample: 1..10000 accepted, invalid rejected 400', async (t) => {
  const env = bootTestBackend('verify-sample-http');
  t.after(() => closeApp(env));
  const inst = env.instanceService.create({ name: 'Verify Sample', mcVersion: '1.21.4', core: 'paper' });
  const root = inst.isolation.rootDir;
  fs.writeFileSync(path.join(root, 'server.properties'), 'level-name=world\n');
  makeWorld(path.join(root, 'world'), { regionCount: 3, regionMiB: 1, dimRegionCount: 1, playerdataCount: 2 });
  const { base, token } = await startApp(env);
  const snapRes = await httpJson(base, token, 'POST', `/api/v1/instances/${inst.id}/backups`, { kind: 'manual', clone: false });
  assert.equal(snapRes.status, 202);
  const op = await pollOperation(base, token, snapRes.body.operation.id);
  assert.equal(op.state, 'succeeded');
  const list = await httpJson(base, token, 'GET', `/api/v1/instances/${inst.id}/backups`);
  const snapshot = list.body.items[0];
  const url = `/api/v1/instances/${inst.id}/backups/${snapshot.id}/verify`;

  for (const body of [{ sample: 20 }, { sample: 1 }, { sample: 10000 }, { sample: null }, {}]) {
    const r = await httpJson(base, token, 'POST', url, body);
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(r.body.ok, true);
  }
  const first = await httpJson(base, token, 'POST', url, { sample: 1 });
  assert.equal(first.body.checkedCount, 1);
  for (const sample of [0, -1, 1.5, 10001, '20', true]) {
    const r = await httpJson(base, token, 'POST', url, { sample });
    assert.equal(r.status, 400, `sample=${String(sample)}`);
    assert.equal(r.body.error.code, 'BAD_REQUEST');
  }
  // Corrupt body is rejected synchronously by readBody, not surfaced as unhandled rejection.
  const badBody = await fetch(`${base}${url}`, {
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: '{bad json',
  });
  assert.equal(badBody.status, 400);
});
