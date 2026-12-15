import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { crc32 } from 'node:zlib';
import { createTokenStore } from '../auth/token.js';
import { listEntries, readEntryBuffer } from '../imports/zip.mjs';
import { clientArchive } from '../runtime/client-pack/archive.js';
import { playerKit } from '../runtime/client-pack/kit.js';
import { createApp } from '../server/app.js';
import { modrinthLoopback } from './fixtures/modrinth-loopback.js';

const sha = (data, format = 'hex') => createHash('sha256').update(data).digest(format);
const htmlName = 'BlockIsle-Check.html';
const modsName = 'BlockIsle-Mods.html';
const cdn = 'https://cdn.modrinth.com/data/';
const owner = '11'.repeat(32);
function checkerPage(script = 'const literal = "<script>";', download = false) {
  const style = 'div{color:black}';
  const policy = "default-src 'none'; base-uri 'none'; form-action 'none'; connect-src " + (download ? cdn : "'none'") + "; " +
    "object-src 'none'; frame-src 'none'; worker-src 'none'; img-src data:; " +
    "script-src 'sha256-" + sha(script, 'base64') + "'; style-src 'sha256-" + sha(style, 'base64') + "'";
  return Buffer.from([
    '<!doctype html>',
    '<html lang="zh-CN"><head>',
    '<meta charset="utf-8">',
    '<meta http-equiv="Content-Security-Policy" content="' + policy + '">',
    '<meta name="referrer" content="no-referrer">',
    '<meta http-equiv="x-dns-prefetch-control" content="off">',
    '<meta name="viewport" content="width=device-width, initial-scale=1">',
    '<meta name="color-scheme" content="light dark">',
    '<title>' + (download ? '下载玩家模组' : '离线核对玩家模组') + ' · 方屿 BlockIsle</title>',
    '<link rel="icon" type="image/png" href="data:image/png;base64,QUJD">',
    '<style>' + style + '</style>',
    '</head><body><div id="root">检查页</div>',
    '<details class="offline-licenses"><summary>第三方软件许可</summary><pre>许可证</pre></details>',
    '<script>' + script + '</script>',
    '</body></html>',
    '',
  ].join('\n'));
}
const checker = checkerPage();
const script = 'const source = "' + cdn + '"; const download = name => fetch(source + name);';
const downloader = checkerPage(script, true);

async function fixture(t, beforeStart, maxBodyBytes = 4096) {
  const base = fs.mkdtempSync(join(fs.realpathSync(tmpdir()), 'player-kit-'));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const frontend = join(base, 'frontend');
  const dist = join(frontend, 'dist');
  const file = join(dist, htmlName);
  const modsFile = join(dist, modsName);
  const dataDir = join(base, 'data');
  const id = randomUUID();
  const rootDir = join(dataDir, 'instances', id);
  const instance = { id, rootDir, name: 'PRIVATE-INSTANCE', mcVersion: '1.21.4', core: 'vanilla' };
  fs.mkdirSync(rootDir, { recursive: true });
  fs.writeFileSync(join(rootDir, 'server.properties'), 'server-ip=private.invalid\nrcon.password=PRIVATE-SECRET\n');
  fs.writeFileSync(join(rootDir, htmlName), 'PRIVATE-INSTANCE-CHECKER');
  fs.mkdirSync(dist, { recursive: true });
  fs.writeFileSync(join(dist, 'index.html'), '<html>PRIVATE-CONSOLE</html>');
  fs.writeFileSync(file, checker);
  fs.writeFileSync(modsFile, downloader);
  fs.writeFileSync(join(dist, 'player-receive.html'), 'PRIVATE-RECEIVER');
  fs.writeFileSync(join(rootDir, modsName), 'PRIVATE-INSTANCE-DOWNLOADER');
  beforeStart?.({ base, dist, file, modsFile, frontend });
  const viewer = '22'.repeat(32), other = '33'.repeat(32), noRead = '44'.repeat(32);
  const tokenStore = createTokenStore([
    { token: owner, scopes: ['read', 'operate'], instanceIds: [id] },
    { token: viewer, scopes: ['read'] }, { token: other, instanceIds: [randomUUID()] },
    { token: noRead, scopes: ['operate'], instanceIds: [id] },
  ]);
  const { server } = createApp({
    staticDir: dist,
    config: { dataDir, port: 0, limits: { maxBodyBytes, authFailuresPerMinute: 50 } },
    services: { instances: { get: key => key === id ? instance : null } }, tokenStore,
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => server.close(resolve)));
  const api = 'http://127.0.0.1:' + server.address().port + '/api/v1/';
  const url = api + 'instances/' + id + '/client-pack';
  const get = (suffix = '/kit', token = owner, headers = {}, method = 'GET') => fetch(url + suffix, {
    method, headers: { authorization: 'Bearer ' + token, ...headers },
  });
  const meta = async () => (await (await fetch(api + 'meta', { headers: { authorization: 'Bearer ' + owner } })).json()).capabilities;
  return { base, dist, file, modsFile, frontend, dataDir, instance, id, url, get, tokenStore, meta, viewer, other, noRead };
}

function reference(f, suffix = '', { token = owner, body = { versions: ['Version1'] }, headers, signal } = {}) {
  return fetch(f.url + '/reference' + suffix, {
    method: 'POST', signal,
    headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json', ...headers },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });
}

test('reference API enforces the JSON contract, roles, exact URL and strong confirmation even with no manual mods', async t => {
  const f = await fixture(t, undefined, 16384);
  assert.equal((await f.meta()).clientPackReference, true);
  const ordinary = await (await f.get('')).json();
  const tag = '"' + ordinary.versionId + '"';
  assert.equal(Object.hasOwn(ordinary, 'referenceMatches'), false);
  const versions = Array.from({ length: 512 }, (_, i) => String(i).padStart(8, '0'));
  const valid = await reference(f, '', { body: { versions } });
  assert.equal(valid.status, 200);
  assert.deepEqual(await valid.json(), { ...ordinary, referenceMatches: 0 });
  for (const suffix of ['', '/download', '/kit', '/kit-mods']) {
    assert.equal((await fetch(f.url + '/reference' + suffix, { method: 'POST' })).status, 401);
    for (const token of [f.viewer, f.other, f.noRead]) assert.equal((await reference(f, suffix, { token })).status, 403);
    assert.equal((await f.get('/reference' + suffix)).status, 405);
    // fetch drops an empty query, so send the raw target including "?".
    const target = new URL(f.url + '/reference' + suffix);
    for (const s of ['/', '?test=1', '?']) {
      const req = request(target, { path: target.pathname + s, method: 'POST', headers: {
        authorization: 'Bearer ' + owner, 'content-type': 'application/json', 'if-match': tag,
      } });
      req.end(JSON.stringify({ versions: ['Version1'] }));
      const [res] = await once(req, 'response');
      res.resume();
      assert.equal(res.statusCode, 400);
    }
  }
  assert.equal((await reference(f, '/other')).status, 404);
  for (const body of ['{}', 'null', '{}junk', [], { versions, name: 'private' }, { versions: [] },
    { versions: ['Version1', 'Version1'] }, { versions: [...versions, 'Version1'] },
    ...['1234567', '123456789', '1234567\n', '版本000000', '../test1', 'Version_', ['Version1'], 12345678, null]
      .map(id => ({ versions: [id] }))]) {
    assert.equal((await reference(f, '', { body })).status, 400);
  }
  for (const headers of [{ 'content-type': 'text/plain' }, { 'content-encoding': 'gzip' }, { range: 'bytes=1-' }]) {
    assert.equal((await reference(f, '', { headers })).status, 400);
  }
  assert.equal((await reference(f, '', { body: ' '.repeat(8193) })).status, 413);
  for (const suffix of ['/download', '/kit', '/kit-mods']) {
    assert.equal((await reference(f, suffix)).status, 400);
    for (const value of [ordinary.versionId, '*', 'W/' + tag, tag + ', ' + tag]) {
      assert.equal((await reference(f, suffix, { headers: { 'if-match': value } })).status, 400);
    }
    const reply = await reference(f, suffix, { headers: { 'if-match': tag } });
    assert.equal(reply.status, 200);
    assert.deepEqual(await reply.arrayBuffer(), await (await f.get(suffix)).arrayBuffer());
  }
});

test('reference verification rechecks the same read and operate session before looking up files and before returning', async t => {
  const f = await fixture(t);
  const { versionId } = await (await f.get('')).json();
  const verify = f.tokenStore.verify;
  for (const suffix of ['', '/download', '/kit', '/kit-mods']) {
    for (const [at, replacement, status] of [[2, null, 401], [3, null, 401], [3, { scopes: ['operate'] }, 403],
      [3, { scopes: ['read'] }, 403], [3, { instanceIds: [] }, 403], [3, { sessionId: 'other-session' }, 403]]) {
      let calls = 0;
      f.tokenStore.verify = header => ++calls === at ? replacement && { ...verify(header), ...replacement } : verify(header);
      const res = await reference(f, suffix, { headers: { 'if-match': '"' + versionId + '"' } });
      assert.equal(res.status, status);
      assert.equal(calls, at);
      assert.equal(res.headers.has('content-disposition'), false);
      assert.equal(res.headers.has('x-blockisle-sha256'), false);
    }
  }
});

test('real HTTP reference preview, kit and download re-read official records, sending only public IDs', async t => {
  const f = await fixture(t);
  Object.assign(f.instance, { core: 'forge', loaderVersion: '54.0.1' });
  const bytes = Buffer.from('PRIVATE-MOD-BYTES');
  const dir = join(f.instance.rootDir, 'mods');
  fs.mkdirSync(dir);
  const file = join(dir, 'PRIVATE-RENAMED.jar');
  fs.writeFileSync(file, bytes);
  const jar = { filename: 'public.jar', size: bytes.length, url: 'https://cdn.modrinth.com/data/Project1/versions/Version1/public.jar',
    hashes: { sha512: createHash('sha512').update(bytes).digest('hex'), sha1: createHash('sha1').update(bytes).digest('hex') } };
  const version = { id: 'Version1', project_id: 'Project1', status: 'listed', files: [jar],
    loaders: ['forge'], game_versions: ['1.21.4'], dependencies: [] };
  const project = { id: 'Project1', status: 'approved', project_type: 'mod', title: 'Public Mod',
    license: { id: 'MIT' }, client_side: 'required', server_side: 'optional' };
  const requests = await modrinthLoopback(t, (req, res) => {
    res.end(JSON.stringify([req.url.startsWith('/v2/versions?') ? version : project]));
  });
  assert.equal((await (await f.get('')).json()).code, 'SOURCE');
  assert.equal((await f.get('/download')).status, 409);
  assert.equal((await f.get('/kit')).status, 409);
  assert.equal((await f.get('/kit-mods')).status, 409);
  assert.equal((await reference(f, '/download')).status, 400);
  assert.equal(requests.length, 0);
  const preview = await (await reference(f)).json();
  assert.equal(preview.ready, true);
  assert.equal(preview.referenceMatches, 1);
  assert.equal(preview.mods[0].client, 'required');
  assert.doesNotMatch(JSON.stringify(preview), /PRIVATE|https:|\.jar/);
  const headers = { 'if-match': '"' + preview.versionId + '"' };
  const download = await reference(f, '/download', { headers });
  const kit = await reference(f, '/kit', { headers });
  const extended = await reference(f, '/kit-mods', { headers });
  assert.equal(requests.length, 8);
  for (const res of [download, kit, extended]) {
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('etag'), headers['if-match']);
    assert.equal(res.headers.get('cache-control'), 'no-store');
    assert.equal(res.headers.get('content-type'), 'application/zip');
  }
  const mrpack = Buffer.from(await download.arrayBuffer());
  const zip = Buffer.from(await kit.arrayBuffer());
  assert.equal(sha(mrpack), download.headers.get('x-blockisle-sha256'));
  assert.equal(sha(zip), kit.headers.get('x-blockisle-sha256'));
  assert.ok(!zip.includes('PRIVATE'));
  assert.deepEqual((await entries(f.base, zip, preview.versionId)).mrpack, mrpack);
  const extendedZip = Buffer.from(await extended.arrayBuffer());
  assert.equal(extended.headers.get('content-disposition'), 'attachment; filename="blockisle-kit-' + f.id + '.zip"');
  assert.equal(sha(extendedZip), extended.headers.get('x-blockisle-sha256'));
  assert.equal(extendedZip.length, Number(extended.headers.get('content-length')));
  assert.ok(!extendedZip.includes('PRIVATE'));
  assert.deepEqual((await entries(f.base, extendedZip, preview.versionId, true)).mrpack, mrpack);
  project.client_side = 'optional';
  const changed = await reference(f, '/download', { headers });
  assert.equal(changed.status, 409);
  assert.equal((await changed.json()).error.details.code, 'CHANGED');
  assert.equal((await reference(f, '/kit-mods', { headers })).status, 409);
  project.client_side = 'required';
  fs.writeFileSync(file, 'PRIVATE-CHANGED');
  const unmatched = await reference(f, '/kit', { headers });
  assert.equal(unmatched.status, 409);
  assert.equal((await unmatched.json()).error.details.code, 'SOURCE');
  assert.equal(requests.length, 13);
  for (const [i, options] of requests.entries()) {
    assert.equal(options.hostname, 'api.modrinth.com');
    assert.equal(options.method, 'GET');
    assert.equal(options.path, i % 2 === 0 ? '/v2/versions?ids=%5B%22Version1%22%5D' : '/v2/projects?ids=%5B%22Project1%22%5D');
    for (const secret of [owner, f.id, f.base, 'PRIVATE', jar.hashes.sha1, jar.hashes.sha512, sha(bytes)]) {
      assert.ok(!JSON.stringify(options).includes(secret));
    }
  }
  fs.writeFileSync(file, bytes);
  fs.unlinkSync(f.modsFile);
  assert.equal((await reference(f, '/kit-mods', { headers })).status, 503);
  assert.equal(requests.length, 13, 'missing page is rejected before source lookup');
  fs.writeFileSync(f.file, 'changed offline checker');
  assert.equal((await reference(f, '/kit', { headers })).status, 503);
  assert.equal((await (await f.get('')).json()).code, 'SOURCE');
  assert.deepEqual(fs.readdirSync(dir), ['PRIVATE-RENAMED.jar']);
  assert.deepEqual(fs.readFileSync(file), bytes);
});

async function entries(base, zip, versionId, withMods = false) {
  const name = 'BlockIsle-client-' + versionId.slice(0, 12) + '.mrpack';
  const path = join(base, 'result.zip');
  fs.writeFileSync(path, zip);
  const { entries: list, blockers } = await listEntries(path);
  assert.deepEqual(blockers, []);
  assert.deepEqual(list.map(row => row.path), ['README.txt', name, htmlName, ...(withMods ? [modsName] : []), 'SHA256SUMS']);
  const data = [];
  for (const { entry } of list) {
    assert.equal(entry.compressionMethod, 0);
    assert.equal(entry.generalPurposeBitFlag, 0);
    assert.equal(entry.compressedSize, entry.uncompressedSize);
    const bytes = await readEntryBuffer(path, entry.fileName);
    assert.equal(crc32(bytes), entry.crc32);
    data.push(bytes);
  }
  const [readme, mrpack, html] = data;
  if (withMods) assert.deepEqual(data[3], downloader);
  const sums = data.at(-1);
  const expected = list.slice(0, -1).map(({ path }, i) => sha(data[i]) + '  ' + path + '\n').join('');
  assert.equal(sums.toString(), expected);
  assert.equal(readme.toString('utf8').includes('\ufffd'), false);
  return { readme: readme.toString('utf8'), name, mrpack, html };
}

test('kit has the reviewed version, exactly four stored files, correct hashes and no instance details', async t => {
  const f = await fixture(t);
  assert.equal((await f.meta()).clientPackKit, true);
  const preview = await (await f.get('')).json();
  const etag = '"' + preview.versionId + '"';
  const original = await f.get('/download', owner, { 'if-match': etag });
  assert.equal(original.status, 200);
  const bytes = Buffer.from(await original.arrayBuffer());
  // Golden value captured with the pre-kit archive writer on 9cf7ea5.
  assert.equal(sha(bytes), 'a6097516604f64ef8678efc6f01fa0a2d8e998dbd84399c720237e865236a538');
  const response = await f.get('/kit', owner, { 'if-match': etag });
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('content-type'), 'application/zip');
  assert.equal(response.headers.get('cache-control'), 'no-store');
  assert.equal(response.headers.get('etag'), original.headers.get('etag'));
  assert.equal(response.headers.get('content-disposition'), 'attachment; filename="blockisle-kit-' + f.id + '.zip"');
  const zip = Buffer.from(await response.arrayBuffer());
  // Four-entry layout and guide from the original writer on edbe44b3582c.
  assert.equal(sha(zip), '3e281a194fd71ac44c8c8a30e30767c703402067bb7132b116adff42598f8b72');
  assert.equal(Number(response.headers.get('content-length')), zip.length);
  assert.ok(zip.length < 8 * 1024 ** 2);
  assert.equal(sha(zip), response.headers.get('x-blockisle-sha256'));
  assert.equal(sha(Buffer.from(await (await f.get()).arrayBuffer())), sha(zip));
  for (const text of [f.id, owner, f.base, 'PRIVATE', 'private.invalid', 'server.properties']) {
    assert.ok(!zip.includes(text));
  }
  const { name, readme, mrpack, html } = await entries(f.base, zip, preview.versionId);
  assert.ok(!zip.includes(modsName));
  assert.deepEqual(mrpack, bytes);
  assert.deepEqual(html, checker);
  for (const text of [name, htmlName, '1.21.4', '原版', '必需模组 0 个，可选模组 0 个', '解压', '正版账号',
    '联网下载', 'SHA256SUMS', '不能证明来源', '地址请另向服主索取']) assert.ok(readme.includes(text), text);
});

test('kit-mods adds only the pinned downloader and guide steps, preserving the archive and offline checker', async t => {
  const f = await fixture(t);
  assert.equal((await f.meta()).clientPackKitMods, true);
  const { versionId } = await (await f.get('')).json();
  const etag = '"' + versionId + '"';
  const res = await f.get('/kit-mods', owner, { 'if-match': etag });
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('etag'), etag);
  assert.equal(res.headers.get('content-type'), 'application/zip');
  assert.equal(res.headers.get('cache-control'), 'no-store');
  assert.equal(res.headers.get('content-disposition'), 'attachment; filename="blockisle-kit-' + f.id + '.zip"');
  const zip = Buffer.from(await res.arrayBuffer());
  assert.equal(zip.length, Number(res.headers.get('content-length')));
  assert.ok(zip.length < 8 * 1024 ** 2);
  assert.equal(sha(zip), res.headers.get('x-blockisle-sha256'));
  assert.deepEqual(Buffer.from(await (await f.get('/kit-mods')).arrayBuffer()), zip);
  for (const text of [f.id, owner, f.base, 'PRIVATE', 'private.invalid', 'server.properties']) assert.ok(!zip.includes(text));
  const { name, readme, mrpack, html } = await entries(f.base, zip, versionId, true);
  assert.deepEqual(mrpack, Buffer.from(await (await f.get('/download')).arrayBuffer()));
  assert.deepEqual(html, checker);
  for (const text of [name, htmlName, modsName, '点击下载后', 'Modrinth 官方 CDN', '离线核对', '不能证明来源']) {
    assert.ok(readme.includes(text), text);
  }
});

test('kit reads no instance, mod title or upstream version text into the guide', async t => {
  const f = await fixture(t);
  const dependencies = { minecraft: '1.21.4', 'fabric-loader': '0.16.10' };
  const mods = ['required', 'optional', 'required'].map(client => ({ client, title: 'PRIVATE', number: '<img src=x>' }));
  const files = mods.map(({ client }, n) => ({
    path: 'mods/Project' + n + '-Version' + n + '.jar',
    hashes: { sha1: '1'.repeat(40), sha512: '2'.repeat(128) },
    env: { client, server: 'optional' },
    downloads: ['https://cdn.modrinth.com/data/Project' + n + '/versions/Version' + n + '/public.jar'],
    fileSize: 42,
  }));
  const { versionId, archive } = clientArchive(dependencies, files);
  const preview = { ready: true, versionId, dependencies, mods };
  const kit = playerKit(preview, archive, checker);
  const { readme, mrpack } = await entries(f.base, kit, versionId);
  assert.deepEqual(mrpack, archive);
  assert.ok(!kit.includes('PRIVATE'));
  assert.match(readme, /Fabric Loader 0\.16\.10/);
  assert.match(readme, /必需模组 2 个，可选模组 1 个/);
  assert.doesNotMatch(readme, /PRIVATE|<img/);
  for (const input of [{ versionId: '../escape' }, { dependencies: { minecraft: '1.21.4\nserver-ip' } },
    { dependencies: { ...dependencies, 'fabric-loader': '0.16.10+PRIVATE' } },
    { dependencies: { ...dependencies, forge: '54.0.1' } }, { mods: [{ client: 'unknown' }] }]) {
    assert.throws(() => playerKit({ ...preview, ...input }, archive, checker), { code: 'CONFLICT' });
  }
  assert.throws(() => playerKit(preview, Buffer.alloc(8 * 1024 ** 2), checker), { code: 'PAYLOAD_TOO_LARGE' });
  assert.throws(() => playerKit(preview, Buffer.alloc(7 * 1024 ** 2), checker, Buffer.alloc(1024 ** 2)),
    { code: 'PAYLOAD_TOO_LARGE' });
  assert.throws(() => playerKit(preview, archive, checker, null), { code: 'CONFLICT' });
});

for (const route of ['/kit', '/kit-mods']) test(route + ' uses the management API only, the exact URL and a current quoted If-Match', async t => {
  const f = await fixture(t);
  assert.equal((await fetch(f.url + route)).status, 401);
  for (const token of [f.viewer, f.other, f.noRead]) assert.equal((await f.get(route, token)).status, 403);
  for (const suffix of [route + '/', route + '?path=test', route + '?version=1.21.4', '/' + route]) {
    assert.equal((await f.get(suffix)).status, 400);
  }
  assert.equal((await f.get(route + '/download')).status, 404);
  for (const method of ['HEAD', 'POST', 'PUT', 'DELETE']) assert.equal((await f.get(route, owner, {}, method)).status, 405);
  const req = request(f.url + route, { method: 'GET', headers: {
    authorization: 'Bearer ' + owner, 'content-length': 2,
  } });
  req.end('{}');
  const [res] = await once(req, 'response');
  res.resume();
  assert.equal(res.statusCode, 400);
  const { versionId } = await (await f.get('')).json();
  const tag = '"' + versionId + '"';
  for (const invalid of [versionId, 'W/' + tag, '*', tag + ', ' + tag]) {
    assert.equal((await f.get(route, owner, { 'if-match': invalid })).status, 409);
  }
  f.instance.mcVersion = '1.20.1';
  const stale = await f.get(route, owner, { 'if-match': tag });
  assert.equal(stale.status, 409);
  assert.equal((await stale.json()).error.details.code, 'CHANGED');
  f.instance.core = 'fabric';
  assert.equal((await f.get(route)).status, 409);
  assert.equal((await f.get('/download')).status, 409);
});

test('revocation, a narrower scope or a different session after the inventory check prevents delivery', async t => {
  const f = await fixture(t);
  const verify = f.tokenStore.verify;
  for (const [override, status] of [[null, 401], [{ scopes: ['read'] }, 403], [{ instanceIds: [] }, 403],
    [{ sessionId: 'another-session' }, 403]]) {
    for (const suffix of ['/kit', '/kit-mods']) {
      let calls = 0;
      f.tokenStore.verify = header => ++calls === 1 ? verify(header) : override && { ...verify(header), ...override };
      const response = await f.get(suffix);
      assert.equal(response.status, status);
      assert.equal(response.headers.has('content-disposition'), false);
      assert.equal(calls, 2);
    }
  }
});

async function unavailable(f, suffix = '/kit') {
  const res = await f.get(suffix);
  assert.equal(res.status, 503);
  assert.equal(res.headers.has('content-disposition'), false);
  assert.equal(res.headers.has('x-blockisle-sha256'), false);
  const { error } = await res.json();
  assert.equal(error.code, 'CLIENT_PACK_KIT_UNAVAILABLE');
  assert.ok(!JSON.stringify(error).includes(f.base));
  assert.doesNotMatch(JSON.stringify(error), /PRIVATE/);
  assert.equal((await f.get('/download')).status, 200);
}

test('absent, oversized, linked or incomplete static assets fail closed without breaking the old download', async t => {
  for (const [label, alter] of [
    ['missing', ({ file }) => fs.unlinkSync(file)],
    ['empty', ({ file }) => fs.truncateSync(file, 0)],
    ['no console', ({ dist }) => fs.unlinkSync(join(dist, 'index.html'))],
    ['over 1 MiB', ({ file }) => fs.truncateSync(file, 1024 ** 2 + 1)],
    ['hard link', ({ base, file }) => fs.linkSync(file, join(base, 'linked'))],
    ...['file', 'frontend', 'dist'].map(key => ['symlink to ' + key, paths => {
      const original = paths[key];
      fs.renameSync(original, original + '.moved');
      fs.symlinkSync(original + '.moved', original);
    }]),
  ]) {
    await t.test(label, async t => {
      const f = await fixture(t, alter);
      assert.equal((await f.meta()).clientPackKit, undefined);
      assert.equal((await f.meta()).clientPackKitMods, undefined);
      await unavailable(f, '/kit-mods');
      await unavailable(f);
    });
  }
});

test('truncated, corrupted or unrelated HTML is not sent as the offline checker', async t => {
  for (const [from, to] of [
    ['</body></html>', ''], ['color:black', 'color:white'], ['const literal', 'const changed'],
    ["connect-src 'none'", 'connect-src *'], ['</head>', '<img src="https://private.invalid"></head>'],
    ['<details class="offline-licenses">', '<details>'],
  ]) {
    const f = await fixture(t, ({ file }) => fs.writeFileSync(file, checker.toString().replace(from, to)));
    assert.equal((await f.meta()).clientPackKitMods, undefined);
    await unavailable(f, '/kit-mods');
    await unavailable(f);
  }
  const networked = await fixture(t, ({ file }) => fs.writeFileSync(file, checkerPage('fetch("/api/v1/meta")')));
  await unavailable(networked);
});

test('replacement of a pinned file or parent while reviewing the pack prevents the response', async t => {
  for (const key of ['file', 'dist', 'frontend']) {
    const f = await fixture(t);
    const verify = f.tokenStore.verify;
    let calls = 0;
    f.tokenStore.verify = header => {
      if (++calls === 2) {
        fs.renameSync(f[key], f[key] + '.old');
        fs.cpSync(f[key] + '.old', f[key], { recursive: true });
      }
      return verify(header);
    };
    await unavailable(f);
    assert.deepEqual(fs.readFileSync(f.file), checker);
  }
});

test('the descriptor must keep its identity and size through short reads and concurrent truncation', async t => {
  const f = await fixture(t);
  let truncate = false;
  const read = fs.readSync;
  t.mock.method(fs, 'readSync', (fd, buffer, offset, length, position) => {
    if (buffer.length !== checker.length) return read(fd, buffer, offset, length, position);
    const count = read(fd, buffer, offset, Math.min(length, 100), position);
    if (truncate && position === 0) fs.truncateSync(f.file, count);
    return count;
  });
  assert.equal((await f.get()).status, 200);
  truncate = true;
  await unavailable(f);
});

test('unsafe optional download pages never enable kit-mods or disable a standalone four-file kit', async t => {
  for (const [label, alter] of [
    ['missing', file => fs.unlinkSync(file)],
    ['empty', file => fs.truncateSync(file, 0)],
    ['over 1 MiB', file => fs.truncateSync(file, 1024 ** 2 + 1)],
    ['hard link', file => fs.linkSync(file, file + '.copy')],
    ['symlink', file => { fs.renameSync(file, file + '.copy'); fs.symlinkSync(file + '.copy', file); }],
    ['offline checker', file => fs.writeFileSync(file, checker)],
    ['management API', file => fs.writeFileSync(file, checkerPage(script + 'fetch("/api/v1/meta")', true))],
    ['credentials', file => fs.writeFileSync(file, checkerPage(script + 'document.cookie', true))],
    ['wrong source', file => fs.writeFileSync(file, checkerPage('fetch("https://private.invalid/")', true))],
    ...[
      ['color:black', 'color:red'], ['const source', 'const changed'],
      ['connect-src ' + cdn, 'connect-src https://cdn.modrinth.com/'],
      ['connect-src ' + cdn, "connect-src 'none'"], ['</head>', '<script src="app.js"></script></head>'],
    ].map(([from, to]) => [to, file => fs.writeFileSync(file, downloader.toString().replace(from, to))]),
  ]) {
    await t.test(label, async t => {
      const f = await fixture(t, ({ modsFile }) => alter(modsFile));
      const meta = await f.meta();
      assert.equal(meta.clientPackKit, true);
      assert.equal(meta.clientPackKitMods, undefined);
      await unavailable(f, '/kit-mods');
      const legacy = await f.get();
      assert.equal(legacy.status, 200);
      assert.ok(!Buffer.from(await legacy.arrayBuffer()).includes(modsName));
    });
  }
});

test('kit-mods never adopts a download page installed or replaced after startup', async t => {
  for (const state of ['missing', 'removed', 'replaced']) {
    const f = await fixture(t, ({ modsFile }) => { if (state === 'missing') fs.unlinkSync(modsFile); });
    assert.equal((await f.meta()).clientPackKitMods, state === 'missing' ? undefined : true);
    if (state !== 'missing') fs.renameSync(f.modsFile, f.modsFile + '.old');
    if (state !== 'removed') fs.writeFileSync(f.modsFile, downloader);
    assert.equal((await f.meta()).clientPackKitMods, undefined);
    await unavailable(f, '/kit-mods');
    assert.equal((await f.get()).status, 200);
  }
});

test('kit-mods rechecks both pages when the downloader is being read', async t => {
  for (const replace of ['checker', 'downloader', 'dist']) {
    await t.test(replace, async t => {
      const f = await fixture(t);
      assert.equal((await f.meta()).clientPackKitMods, true);
      const read = fs.readSync;
      let change = false;
      t.mock.method(fs, 'readSync', (fd, buffer, offset, length, position) => {
        if (buffer.length !== downloader.length) return read(fd, buffer, offset, length, position);
        const count = read(fd, buffer, offset, Math.min(length, 100), position);
        if (change && position === 0) {
          if (replace === 'downloader') fs.truncateSync(f.modsFile, count);
          else {
            const target = replace === 'checker' ? f.file : f.dist;
            fs.renameSync(target, target + '.old');
            fs.cpSync(target + '.old', target, { recursive: true });
          }
        }
        return count;
      });
      assert.equal((await f.get('/kit-mods')).status, 200);
      change = true;
      await unavailable(f, '/kit-mods');
      assert.equal((await f.meta()).clientPackKitMods, undefined);
    });
  }
});
