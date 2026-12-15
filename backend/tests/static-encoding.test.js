import assert from 'node:assert/strict';
import { existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { gunzipSync, gzipSync } from 'node:zlib';
import { createApp } from '../server/app.js';
import { pinKitChecker, pinKitDownloader, kitCheckerBytes } from '../server/kit-checker.js';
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

async function serve(t, staticDir, overrides = {}) {
  const { server } = createApp({
    config: { host: '127.0.0.1', port: 0, version: 'test', limits: { maxBodyBytes: 8192 }, ...overrides },
    services: {}, staticDir, tokenStore: { verify: () => { throw Error('Unexpected authentication'); } },
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));

  // Keep the original HTTP target, including an empty '?' and dot segments.
  return (path, encoding, method = 'GET', headers = {}, body) => new Promise((resolve, reject) => {
    const req = request({
      host: '127.0.0.1', port: server.address().port, path, method,
      headers: { ...headers, ...(encoding !== undefined && { 'accept-encoding': encoding }) },
    }, res => {
      const chunks = [];
      res.on('data', chunk => chunks.push(chunk));
      res.once('error', reject);
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
    });
    req.once('error', reject);
    req.end(body);
  });
}

const frame = '/app/player-mods.html';
const receive = '/app/player-receive.html';
const toolName = 'BlockIsle-Mods.html';
const consolePolicy = "default-src 'self'; img-src 'self' data:; connect-src 'self'; style-src 'self' 'unsafe-inline'; script-src 'self'";
const toolLimits = "connect-src https://cdn.modrinth.com/data/; object-src 'none'; worker-src 'none'; base-uri 'none'; form-action 'none'";
const framePolicy = "sandbox allow-scripts allow-downloads; frame-ancestors 'self'; frame-src 'none'; " + toolLimits;

function staticFixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'blockisle-player-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, 'index.html'), 'CONSOLE');
  writeFileSync(join(dir, 'BlockIsle-Check.html'), 'OFFLINE');
  // A physical file at the virtual route must never be used.
  writeFileSync(join(dir, 'player-mods.html'), 'SHADOW');
  return dir;
}

test('only the literal guest frame aliases the standalone tool; both HTML policies and the attachment stay separate', async t => {
  const dir = staticFixture(t);
  const remote = 'https://friend.example';
  const bytes = Buffer.from('玩家工具');
  writeFileSync(join(dir, toolName), bytes);
  const fetchRaw = await serve(t, dir, { remoteEnabled: true, remoteOrigins: [remote] });
  for (const method of ['GET', 'HEAD']) {
    const response = await fetchRaw(frame, 'gzip', method, { 'sec-fetch-dest': 'iframe', 'sec-fetch-site': 'same-origin' });
    assert.equal(response.status, 200);
    const h = response.headers;
    assert.equal(h['content-type'], 'text/html; charset=utf-8');
    assert.equal(h['content-length'], String(bytes.length));
    assert.equal(h['content-security-policy'], framePolicy);
    assert.equal(h['x-frame-options'], 'SAMEORIGIN');
    assert.equal(h['referrer-policy'], 'no-referrer');
    assert.equal(h['cache-control'], 'no-store');
    assert.equal(h['x-content-type-options'], 'nosniff');
    for (const name of ['set-cookie', 'access-control-allow-origin', 'content-disposition', 'content-encoding']) {
      assert.equal(h[name], undefined);
    }
    assert.deepEqual(response.body, method === 'GET' ? bytes : Buffer.alloc(0));
  }
  const remoteRead = await fetchRaw(frame, undefined, 'GET', { origin: remote });
  assert.equal(remoteRead.headers['access-control-allow-origin'], undefined);
  assert.equal(remoteRead.headers['content-security-policy'], framePolicy);
  for (const target of ['/app', '/app/', '/app/instances', '/app/BlockIsle-Check.html', '/app/BlockIsle-Mods.html',
    '/app/%42lockIsle-Mods.html', '/app//BlockIsle-Mods.html?frame=true']) {
    const res = await fetchRaw(target);
    assert.equal(res.status, 200);
    assert.equal(res.headers['x-frame-options'], 'DENY');
    if (target.includes('Mods')) {
      assert.deepEqual(res.body, bytes);
      assert.equal(res.headers['content-security-policy'],
        "sandbox allow-scripts allow-downloads allow-popups allow-popups-to-escape-sandbox; frame-ancestors 'none'; " + toolLimits);
      assert.equal(res.headers['referrer-policy'], 'no-referrer');
    } else {
      assert.equal(res.headers['content-security-policy'], consolePolicy);
      assert.equal(res.headers['referrer-policy'], 'same-origin');
      if (target.includes('Check')) {
        assert.equal(res.headers['content-disposition'], 'attachment; filename="BlockIsle-Check.html"');
      }
    }
  }
});

test('only the dedicated player receiver permits the child ZIP blob, with local assets and no external CORS', async t => {
  const dir = staticFixture(t);
  const remote = 'https://friend.example';
  const html = Buffer.from('<title>领取客户端包</title><script type="module" src="./assets/receive.js"></script>');
  writeFileSync(join(dir, 'player-receive.html'), html);
  writeFileSync(join(dir, toolName), 'TOOL');
  mkdirSync(join(dir, 'assets'));
  const files = ['assets/receive.js', 'assets/receive.worker.js', 'assets/receive.css', 'favicon.svg'];
  for (const file of files) writeFileSync(join(dir, file), file);
  const fetchRaw = await serve(t, dir, { remoteEnabled: true, remoteOrigins: [remote] });
  for (const method of ['GET', 'HEAD']) {
    const { status, headers, body } = await fetchRaw(receive, 'gzip', method, { origin: remote });
    assert.equal(status, 200);
    assert.deepEqual(body, method === 'GET' ? html : Buffer.alloc(0));
    assert.equal(headers['content-type'], 'text/html; charset=utf-8');
    assert.equal(headers['content-length'], String(html.length));
    assert.equal(headers['content-security-policy'], consolePolicy +
      "; worker-src 'self'; frame-src 'self' blob:; frame-ancestors 'none'; object-src 'none'; base-uri 'none'; form-action 'none'");
    assert.equal(headers['x-frame-options'], 'DENY');
    assert.equal(headers['referrer-policy'], 'same-origin');
    assert.equal(headers['x-content-type-options'], 'nosniff');
    assert.equal(headers['cache-control'], 'no-store');
    for (const name of ['access-control-allow-origin', 'set-cookie', 'content-disposition', 'content-encoding']) {
      assert.equal(headers[name], undefined);
    }
  }
  for (const file of ['index.html', ...files]) {
    const { status, headers, body } = await fetchRaw('/app/' + file);
    assert.equal(status, 200);
    assert.equal(body.toString(), file === 'index.html' ? 'CONSOLE' : file);
    assert.equal(headers['content-security-policy'], consolePolicy);
    assert.equal(headers['x-frame-options'], 'DENY');
  }
  assert.equal((await fetchRaw(frame)).headers['content-security-policy'], framePolicy);
  assert.doesNotMatch((await fetchRaw('/app/' + toolName)).headers['content-security-policy'], /blob:/);
});

test('normalized paths, alternate casing, credentials, bodies and methods cannot select either guest document', async t => {
  const dir = staticFixture(t);
  writeFileSync(join(dir, toolName), 'TOOL');
  writeFileSync(join(dir, 'player-receive.html'), 'RECEIVER');
  const fetchRaw = await serve(t, dir);
  async function rejected(path, status, method = 'GET', headers, body) {
    const res = await fetchRaw(path, undefined, method, headers, body);
    assert.equal(res.status, status, method + ' ' + path);
    assert.equal(res.headers['x-frame-options'], 'DENY');
    assert.equal(res.headers['content-security-policy'], undefined);
    assert.doesNotMatch(res.body.toString(), /TOOL|SHADOW|CONSOLE|OFFLINE|RECEIVER|secret/);
  }
  for (const target of [frame, receive]) {
    const name = target.slice('/app/'.length);
    for (const path of [target + '?', target + '?code=secret', target + '/', target + '/other',
      '/app/' + name.toUpperCase(), target.replace('.', '%2e'), target.replace('.', '%252e'), target.replace('player', '%70layer'),
      target + '/%2e%2e', target.replace('-', '%2d') + '%2f..', target + '/../index.html',
      '/app//' + name, '/app/%2F' + name, '/app/unused/../' + name, '/app/unused/%2e%2e/' + name,
      '/app/unused%2f..%2f' + name, '/app\\' + name, '/app/./' + name, 'http://localhost' + target,
      '/app/encoded/' + name, target + '.gz']) {
      await rejected(path, 404);
    }
    await rejected(target + '?secret', 404, 'HEAD');
    for (const method of ['POST', 'DELETE', 'OPTIONS', 'PUT', 'PATCH']) await rejected(target, 405, method);
    for (const header of [{ authorization: 'Bearer secret' }, { 'proxy-authorization': 'Basic secret' },
      { cookie: 'sid=secret' }, { range: 'bytes=0-1' }, { 'content-encoding': 'gzip' }]) {
      await rejected(target, 400, 'GET', header);
    }
    await rejected(target, 400, 'GET', { 'content-length': '6' }, 'secret');
    await rejected(target, 400, 'GET', { 'transfer-encoding': 'chunked' }, 'secret');
    await rejected(target, 403, 'GET', { origin: 'https://foreign.example' });
    await rejected(target, 403, 'GET', { host: 'foreign.example' });
  }
  await rejected('/app/blockisle-mods.html', 404);
  await rejected('/app/BLOCKISLE-CHECK.HTML', 404);
  await rejected('/app/BlockIsle-Mods.html/other', 404);
  await rejected('/app/%invalid', 400);
});

test('missing, linked, empty or directory builds never substitute another guest document or the console', async t => {
  const dir = staticFixture(t);
  const index = join(dir, 'index.html');
  const fetchRaw = await serve(t, dir);
  for (const [target, file] of [[frame, join(dir, toolName)], [receive, join(dir, 'player-receive.html')]]) {
    for (const populate of [() => {}, () => writeFileSync(file, ''), () => symlinkSync(index, file),
      () => linkSync(index, file), () => { mkdirSync(file); writeFileSync(join(file, 'index.html'), 'SHADOW'); }]) {
      populate();
      for (const method of ['GET', 'HEAD']) {
        const res = await fetchRaw(target, undefined, method);
        assert.equal(res.status, 404);
        assert.equal(res.headers['x-frame-options'], 'DENY');
        assert.equal(res.headers['content-security-policy'], undefined);
        assert.doesNotMatch(res.body.toString(), /CONSOLE|SHADOW/);
      }
      rmSync(file, { recursive: true, force: true });
    }
  }
  rmSync(index);
  writeFileSync(join(dir, toolName), 'TOOL');
  writeFileSync(join(dir, 'player-receive.html'), 'RECEIVER');
  const noBuild = await serve(t, dir);
  assert.equal((await noBuild(frame)).status, 404);
  assert.equal((await noBuild(receive)).status, 404);
});

test('static reads recheck negotiated files, directory indexes and path boundaries on every request', async t => {
  const dir = staticFixture(t);
  const elsewhere = staticFixture(t);
  const js = 'entry.js';
  const asset = '/app/assets/' + js;
  const encoded = join(dir, 'encoded', 'assets', js + '.gz');
  mkdirSync(join(dir, 'assets'));
  mkdirSync(join(dir, 'encoded', 'assets'), { recursive: true });
  writeFileSync(join(dir, 'assets', js), 'initial');
  const read = await serve(t, dir);
  assert.equal((await read(asset, 'gzip')).body.toString(), 'initial');
  assert.equal((await read(asset, 'gzip, identity;q=0')).status, 406);
  writeFileSync(encoded, gzipSync('initial'));
  assert.equal(gunzipSync((await read(asset, 'gzip')).body).toString(), 'initial');
  rmSync(encoded);
  symlinkSync(join(elsewhere, 'index.html'), encoded);
  assert.equal((await read(asset, 'gzip')).status, 404);
  writeFileSync(join(dir, 'assets', js), 'updated');
  assert.equal((await read(asset, 'gzip;q=0')).body.toString(), 'updated');
  writeFileSync(join(dir, 'assets', js), '');
  assert.equal((await read(asset)).body.length, 0);
  assert.equal((await read('/app/console')).body.toString(), 'CONSOLE');
  mkdirSync(join(dir, 'console'));
  const index = join(dir, 'console', 'index.html');
  writeFileSync(index, 'DIRECTORY');
  assert.equal((await read('/app/console/')).body.toString(), 'DIRECTORY');
  rmSync(index);
  symlinkSync(join(elsewhere, 'index.html'), index);
  assert.equal((await read('/app/console/')).status, 404);
  symlinkSync(elsewhere, join(dir, 'redirect'));
  assert.equal((await read('/app/redirect/index.html')).status, 404);
  assert.notEqual((await read('/app/..%2Foutside')).status, 200);
});

const dist = new URL('../../frontend/dist/', import.meta.url);
test('built console JS and CSS negotiate GET and HEAD without changing URLs, CSP, API or identity bytes', {
  skip: !existsSync(new URL('index.html', dist)) && 'build frontend first',
}, async t => {
  const fetchRaw = await serve(t);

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
  assert.equal(tool.headers['x-frame-options'], 'DENY');
  const framed = await fetchRaw(frame);
  assert.equal(framed.status, 200);
  assert.deepEqual(framed.body, tool.body);
  assert.equal(framed.headers['content-security-policy'], framePolicy);
  assert.equal(framed.headers['x-frame-options'], 'SAMEORIGIN');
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
  const downloader = pinKitDownloader(fileURLToPath(new URL('../../frontend/dist', import.meta.url)));
  assert.ok(kitCheckerBytes(downloader).equals(tool.body), 'extended kit must use the exact standalone downloader');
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
