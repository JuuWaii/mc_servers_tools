import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { loadConfig } from '../core/config.js';
import { test } from 'node:test';
import { createApp } from '../server/app.js';

const make = (limits) => createApp({ config: { port: 0, limits }, services: {} }).server;

test('partial config and daemon config use the same fixed product timeout defaults', () => {
  const actual = make({ maxBodyBytes: 4096 });
  const config = loadConfig({});
  const full = make(config.limits);
  for (const server of [actual, full]) {
    assert.deepEqual([server.requestTimeout, server.headersTimeout, server.keepAliveTimeout], [30000, 10000, 5000]);
  }
});

test('partial timeouts stay numeric, explicit zero is preserved and invalid policy fails on construction', () => {
  const capped = make({ requestTimeoutMs: 2000, keepAliveTimeoutMs: 0 });
  assert.equal(capped.requestTimeout, 2000);
  assert.equal(capped.headersTimeout, 2000);
  assert.equal(capped.keepAliveTimeout, 0);
  const custom = make({ requestTimeoutMs: 30000, headersTimeoutMs: 10000, keepAliveTimeoutMs: 5000 });
  assert.deepEqual([custom.requestTimeout, custom.headersTimeout, custom.keepAliveTimeout], [30000, 10000, 5000]);
  for (const invalid of [null, '5000', -1, Infinity, 0.5, 2 ** 31]) {
    assert.throws(() => make({ headersTimeoutMs: invalid }), /Invalid HTTP timeout/);
  }
  assert.throws(() => make({ requestTimeoutMs: 100, headersTimeoutMs: 101 }), /must not exceed/);
  for (const invalidLimits of [undefined, null, [], 'limits']) {
    assert.throws(() => make(invalidLimits), /requires a limits configuration object/);
  }
});

test('native connection scan on a loopback server with omitted timeout settings stays healthy', () => {
  const moduleUrl = new URL('../server/app.js', import.meta.url).href;
  const child = spawnSync(process.execPath, ['--input-type=module', '-e', `
    import assert from 'node:assert/strict';
    import { setTimeout as delay } from 'node:timers/promises';
    import { createApp } from ${JSON.stringify(moduleUrl)};
    const {server} = createApp({ config: { port: 0, version: 'test', limits: { maxBodyBytes: 4096 } }, services: {} });
    server.connectionsCheckingInterval = 20;
    try {
      await new Promise(r => server.listen(0, '127.0.0.1', r));
      await delay(120);
      const response = await fetch('http://127.0.0.1:' + server.address().port + '/health');
      assert.equal(response.status, 200);
      await response.text();
    } finally {
      await new Promise(r => server.close(r));
    }
  `], { encoding: 'utf8', timeout: 5000 });
  assert.equal(child.error, undefined);
  assert.equal(child.signal, null, child.stderr);
  assert.equal(child.status, 0, child.stderr);
});
