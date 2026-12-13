import assert from 'node:assert/strict';
import { once } from 'node:events';
import { registerHooks } from 'node:module';
import { test } from 'node:test';
import { createTokenStore, generateToken } from '../auth/token.js';
import { loadConfig } from '../core/config.js';

// Check work performed on the first request, not machine-dependent RSS or timing.
// Keep the client on node:http too: fetch itself would initialize Undici.
test('console boot and authenticated reads do not initialize the WebSocket client or managed migration proofs', async t => {
  const http = process.getBuiltinModule('node:http');
  const websocket = t.mock.getter(http, 'WebSocket', () => { throw Error('unexpected WebSocket initialization'); });
  const loaded = new Set();
  const hooks = registerHooks({
    load(url, context, next) {
      loaded.add(url);
      return next(url, context);
    },
  });
  t.after(() => hooks.deregister());
  const [{ createApp }] = await Promise.all([
    import('../server/app.js'),
    import('../runtime/process-manager.js'),
    import('../runtime/managed-migration-operations.js'),
    import('../storage/bootstrap.js'),
  ]);
  const token = generateToken();
  const { server } = createApp({
    config: loadConfig({}), tokenStore: createTokenStore(token),
    services: { instanceService: { list: () => ({ items: [{ name: '松林' }] }) } },
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => server.close(resolve)));
  function get(path, authenticated = true) {
    const headers = authenticated ? { authorization: 'Bearer ' + token } : {};
    return new Promise((resolve, reject) => {
      http.get({ host: '127.0.0.1', port: server.address().port, path, headers }, res => {
        let body = '';
        res.setEncoding('utf8').on('data', chunk => { body += chunk; });
        res.on('end', () => resolve({ status: res.statusCode, body }));
      }).on('error', reject);
    });
  }

  const [meta, list, denied] = await Promise.all([
    get('/api/v1/meta'), get('/api/v1/instances'), get('/api/v1/instances', false),
  ]);
  assert.equal(meta.status, 200);
  assert.equal(JSON.parse(meta.body).capabilities.startupEligibility, true);
  assert.equal(list.status, 200);
  assert.deepEqual(JSON.parse(list.body).items, [{ name: '松林' }]);
  assert.equal(denied.status, 401);
  assert.equal(websocket.mock.callCount(), 0);
  const seen = name => loaded.has(new URL('../runtime/' + name + '.js', import.meta.url).href);
  assert.ok(seen('generation-launch'));
  for (const name of ['generation-postpublish-rollback', 'first-launch-config-cold-observation',
    'new-instance-generation-journal', 'generation-forward-terminal-db', 'start-attempt-ledger']) {
    assert.equal(seen(name), false, name);
  }

  // Entering the managed path must load the proof readers and still fail
  // closed on an unproven gate, including concurrent first callers.
  const { reserveGenerationLaunch } = await import('../runtime/generation-launch.js');
  const reserve = () => assert.rejects(reserveGenerationLaunch({ gate: {} }),
    error => error.details?.code === 'GENERATION_LAUNCH_UNPROVEN' && error.details.reason === 'terminal');
  await Promise.all([reserve(), reserve()]);
  assert.ok(seen('start-attempt-ledger') && seen('generation-forward-terminal-db'));
});
