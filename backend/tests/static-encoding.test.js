import assert from 'node:assert/strict';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { request } from 'node:http';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { gunzipSync } from 'node:zlib';
import { createApp } from '../server/app.js';
import { pinKitChecker, kitCheckerBytes } from '../server/kit-checker.js';
import { staticEncoding } from '../server/static-encoding.js';

test('static encoding honors explicit exclusions, wildcards, priorities and older bundles', () => {
  for (const [header, expected] of [
    [undefined, 'identity'], ['', 'identity'], ['br', 'identity'], ['identity', 'identity'],
    ['gzip', 'gzip'], ['br, GZip ; Q=0.5', 'gzip'], ['gzip;q=0.000', 'identity'],
    ['*;q=1, gzip;q=0', 'identity'], ['*', 'gzip'], ['identity;q=1, gzip;q=0.3', 'identity'],
    ['gzip; q=0.5, identity;q=0.2', 'gzip'], ['gzip;q=0.1, *;q=0', 'gzip'],
    ['gzip;q=0, identity;q=0', null], ['*;q=0', null], ['identity, *;q=0', 'identity'],
    ['gzip;q=wrong', 'identity'], ['gzip;q=0, gzip', 'identity'], ['notgzip', 'identity'],
  ]) assert.equal(staticEncoding(header, true), expected, String(header));
  assert.equal(staticEncoding('gzip, br', false), 'identity');
  assert.equal(staticEncoding('gzip, identity;q=0', false), null);
});

const dist = new URL('../../frontend/dist/', import.meta.url);
test('built console JS and CSS negotiate GET and HEAD without changing URLs, CSP, API or identity bytes', {
  skip: !existsSync(new URL('index.html', dist)) && 'build frontend first',
}, async t => {
  const { server } = createApp({
    config: { host: '127.0.0.1', port: 0, version: 'test', limits: { maxBodyBytes: 8192 } },
    services: {}, tokenStore: { verify: () => null },
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));

  const fetchRaw = (path, encoding, method = 'GET') => new Promise((resolve, reject) => {
    const req = request({
      host: '127.0.0.1', port: server.address().port, path, method,
      headers: encoding === undefined ? {} : { 'accept-encoding': encoding },
    }, res => {
      const chunks = [];
      res.on('data', chunk => chunks.push(chunk));
      res.once('error', reject);
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
    });
    req.once('error', reject);
    req.end();
  });

  const index = await fetchRaw('/app/', 'gzip');
  assert.equal(index.status, 200);
  assert.equal(index.headers['cache-control'], 'no-cache');
  assert.equal(index.headers['content-encoding'], undefined);
  assert.equal(index.headers['referrer-policy'], 'same-origin');
  assert.equal(index.headers['content-disposition'], undefined);
  const offline = await fetchRaw('/app/BlockIsle-Check.html', 'gzip');
  assert.equal(offline.status, 200);
  assert.equal(offline.headers['content-disposition'], 'attachment; filename="BlockIsle-Check.html"');
  assert.equal(offline.headers['content-security-policy'], index.headers['content-security-policy']);
  assert.equal(offline.headers['cache-control'], 'no-cache');
  assert.match(offline.body.toString(), /Content-Security-Policy/i);
  const tool = await fetchRaw('/app/BlockIsle-Mods.html', 'gzip');
  assert.equal(tool.status, 200);
  assert.equal(tool.headers['content-disposition'], undefined);
  assert.equal(tool.headers['referrer-policy'], 'no-referrer');
  assert.equal(tool.headers['cache-control'], 'no-cache');
  const policy = tool.headers['content-security-policy'];
  assert.match(policy, /^sandbox allow-scripts allow-downloads allow-popups allow-popups-to-escape-sandbox;/);
  assert.match(policy, /frame-ancestors 'none'; connect-src https:\/\/cdn\.modrinth\.com\/data\/;/);
  assert.doesNotMatch(policy, /allow-same-origin|allow-forms|allow-top-navigation|unsafe-inline/);
  assert.match(tool.body.toString(), /default-src 'none';.*connect-src https:\/\/cdn\.modrinth\.com\/data\/;/);
  assert.doesNotMatch(index.headers['content-security-policy'], /cdn\.modrinth\.com|sandbox/);
  const toolHead = await fetchRaw('/app/BlockIsle-Mods.html', undefined, 'HEAD');
  assert.equal(toolHead.body.length, 0);
  assert.equal(toolHead.headers['content-security-policy'], policy);
  assert.equal(Number(toolHead.headers['content-length']), tool.body.length);
  const checker = pinKitChecker(fileURLToPath(new URL('../../frontend/dist', import.meta.url)));
  assert.ok(kitCheckerBytes(checker).equals(offline.body), 'player kit must use the exact built offline checker');
  assert.equal((await fetchRaw('/app/BlockIsle-Check.html', 'gzip', 'HEAD')).body.length, 0);
  const html = index.body.toString();
  assert.doesNotMatch(html, /encoded\/|\.gz/);
  const files = [...html.matchAll(/(?:src|href)="\.\/(assets\/[\w.-]+\.(?:css|js))"/g)].map(match => match[1]);
  assert.ok(files.some(file => file.endsWith('.js')) && files.some(file => file.endsWith('.css')));
  assert.equal(readdirSync(new URL('assets/', dist)).some(name => name.endsWith('.gz')), false);
  for (const file of files) {
    const path = '/app/' + file;
    const original = readFileSync(new URL(file, dist));
    const gzip = await fetchRaw(path, 'br, gzip');
    assert.equal(gzip.status, 200);
    assert.equal(gzip.headers['content-encoding'], 'gzip');
    assert.ok(gzip.body.length < original.length);
    assert.deepEqual(gunzipSync(gzip.body), original);
    assert.deepEqual(gzip.body, readFileSync(new URL('encoded/' + file + '.gz', dist)));
    for (const encoding of [undefined, 'identity', 'gzip;q=0, *', 'gzip']) {
      const get = await fetchRaw(path, encoding);
      const head = await fetchRaw(path, encoding, 'HEAD');
      assert.equal(get.status, 200);
      assert.equal(head.status, 200);
      assert.equal(head.body.length, 0);
      assert.deepEqual(get.body, encoding === 'gzip' ? gzip.body : original);
      assert.equal(get.headers['content-encoding'], encoding === 'gzip' ? 'gzip' : undefined);
      assert.equal(Number(get.headers['content-length']), get.body.length);
      assert.match(get.headers.vary, /Accept-Encoding/i);
      assert.match(get.headers['content-type'], file.endsWith('.js') ? /javascript/ : /text\/css/);
      assert.match(get.headers['cache-control'], /immutable/);
      assert.equal(get.headers['x-content-type-options'], 'nosniff');
      assert.equal(get.headers['content-security-policy'], index.headers['content-security-policy']);
      for (const key of ['content-length', 'content-type', 'content-encoding', 'cache-control', 'vary', 'content-security-policy']) {
        assert.equal(head.headers[key], get.headers[key]);
      }
    }
    assert.equal((await fetchRaw(path, 'identity;q=0,gzip;q=0')).status, 406);
    assert.equal((await fetchRaw('/app/encoded/' + file + '.gz', 'gzip')).status, 404);
    assert.equal((await fetchRaw(path + '.gz', 'gzip')).status, 404);
  }
  for (const [path, status] of [['/health', 200], ['/api/v1/meta', 401], ['/app/favicon.svg', 200], ['/app/LICENSES.txt', 200]]) {
    const result = await fetchRaw(path, 'gzip');
    assert.equal(result.status, status, path);
    assert.equal(result.headers['content-encoding'], undefined);
  }
});
