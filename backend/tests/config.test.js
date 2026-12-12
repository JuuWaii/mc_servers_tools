import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash, randomUUID } from 'node:crypto';
import { reserveLoopbackPort } from '../runtime/isolation.js';

import { openDatabase } from '../db/database.js';
import { InstanceRepository, AuditRepository, RuntimeRepository, JavaBindingRepository } from '../db/repositories.js';
import { EventBus } from '../server/events.js';
import { createApp } from '../server/app.js';
import { InstanceService } from '../runtime/instance-service.js';
import { applyServerProperties, describeServerProperties } from '../runtime/server-properties-editor.js';
import { ConfigService } from '../runtime/config-service.js';
import { InstanceLocks } from '../runtime/instance-locks.js';

const MIGRATIONS = fileURLToPath(new URL('../db/migrations/', import.meta.url));
const TOKEN = '7c'.repeat(32);
const READ_TOKEN = '6b'.repeat(32);
const OPERATE_TOKEN = '8d'.repeat(32);
let readOnlyInstanceId;
let scopedOperatorInstanceId;
const AUTH = { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' };
let ctx;

before(async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mc001-config-test-'));
  const config = {
    host: '127.0.0.1',
    port: 0,
    dataDir: dir,
    dbFile: path.join(dir, 'data', 'mc001.sqlite'),
    tokenFile: path.join(dir, 'runtime', 'session-token'),
    token: TOKEN,
    version: 'test',
    limits: {
      maxBodyBytes: 1024 * 1024,
      eventBufferSize: 100,
      heartbeatMs: 60000,
      requestTimeoutMs: 10000,
      headersTimeoutMs: 5000,
      keepAliveTimeoutMs: 1000,
      sseMaxPerSession: 2,
      sseMaxGlobal: 8,
      sseMaxPending: 10,
      authFailuresPerMinute: 100,
    },
  };
  const db = openDatabase(config.dbFile, MIGRATIONS);
  const bus = new EventBus({ bufferSize: 100 });
  const instances = new InstanceRepository(db);
  const audit = new AuditRepository(db);
  const bindings = new JavaBindingRepository(db);
  const runtimes = new RuntimeRepository(db);
  const instanceService = new InstanceService({ instances, audit, bus, dataDir: dir, bindings });
  const locks = new InstanceLocks({ db });
  const configService = new ConfigService({ instances, audit, bus, locks });
  const app = createApp({
    config,
    bus,
    services: { instances, audit, bindings, runtimes, instanceService, configService },
    tokenStore: {
      verify(h) {
        if (readOnlyInstanceId && h === `Bearer ${READ_TOKEN}`) return {
          actor: 'reader', scopes: ['read'], instanceIds: [readOnlyInstanceId],
        };
        if (scopedOperatorInstanceId && h === `Bearer ${OPERATE_TOKEN}`) return {
          actor: 'scoped-operator', scopes: ['read', 'operate'], instanceIds: [scopedOperatorInstanceId],
        };
        return h === `Bearer ${TOKEN}` ? { actor: 'admin', scopes: ['read', 'operate', 'admin'], instanceIds: null } : null;
      },
      hasScope(s, scope) {
        return s.scopes.includes(scope);
      },
    },
    logger: { error() {} },
  });
  await new Promise((resolve) => app.server.listen(0, '127.0.0.1', resolve));
  const created = await fetch(`http://127.0.0.1:${app.server.address().port}/api/v1/instances`, {
    method: 'POST',
    headers: AUTH,
    body: JSON.stringify({ name: '配置服', mcVersion: '1.21.4', core: 'paper', port: 35001 }),
  }).then((r) => r.json());
  ctx = { dir, db, app, locks, instances, configService, base: `http://127.0.0.1:${app.server.address().port}`, id: created.instance.id, root: created.instance.isolation.rootDir };
  fs.writeFileSync(path.join(ctx.root, 'server.properties'), '# comment\nserver-port=35001\nlevel-name=world\nrcon.password=secret\nmotd=hello\n');
  fs.writeFileSync(path.join(ctx.root, 'config', 'app.json'), '{"token":"abc","name":"x"}');
  fs.writeFileSync(path.join(ctx.root, 'server', 'server.jar'), 'binary');
  fs.writeFileSync(path.join(ctx.root, 'eula.txt'), 'eula=false');
  fs.writeFileSync(path.join(ctx.root, 'config', 'nested.json'), JSON.stringify({ token: 'json-secret', nested: { password: 'nested-secret', keep: 'ok' }, arr: [{ secret: 'arr-secret' }] }));
  fs.writeFileSync(path.join(ctx.root, 'config', 'escaped.properties'), 'rcon\\.password=prop-secret\n# keep-comment\ndb.token=abc\\\n  def\n');
});

after(async () => {
  await new Promise((resolve) => ctx.app.server.close(resolve));
  ctx.db.close();
  fs.rmSync(ctx.dir, { recursive: true, force: true });
});

async function json(res) {
  return { status: res.status, headers: res.headers, body: await res.json() };
}

test('GET config redacts sensitive properties and returns ETag', async () => {
  const r = await json(await fetch(`${ctx.base}/api/v1/instances/${ctx.id}/config?path=server.properties`, { headers: AUTH }));
  assert.equal(r.status, 200);
  assert.match(r.body.raw, /rcon\.password=\*\*\*REDACTED\*\*\*/);
  assert.ok(r.body.redactedKeys.includes('rcon.password'));
  assert.ok(r.body.etag.startsWith('"sha256-'));
  assert.equal(r.body.errors.filter((e) => e.severity !== 'warning').length, 0);
});

test('PUT config preserves comments, restores redacted secrets and requires If-Match', async () => {
  const read = await json(await fetch(`${ctx.base}/api/v1/instances/${ctx.id}/config?path=server.properties`, { headers: AUTH }));
  const modified = read.body.raw.replace('motd=hello', 'motd=updated');
  const put = await json(
    await fetch(`${ctx.base}/api/v1/instances/${ctx.id}/config?path=server.properties`, {
      method: 'PUT',
      headers: { ...AUTH, 'if-match': read.body.etag },
      body: JSON.stringify({ content: modified }),
    }),
  );
  assert.equal(put.status, 200);
  assert.equal(put.body.restartRequired, true);
  const onDisk = fs.readFileSync(path.join(ctx.root, 'server.properties'), 'utf8');
  assert.match(onDisk, /# comment/);
  assert.match(onDisk, /motd=updated/);
  assert.match(onDisk, /rcon\.password=secret/, 'masked value must restore the original secret');

  const stale = await json(
    await fetch(`${ctx.base}/api/v1/instances/${ctx.id}/config?path=server.properties`, {
      method: 'PUT',
      headers: { ...AUTH, 'if-match': read.body.etag },
      body: JSON.stringify({ content: modified }),
    }),
  );
  assert.equal(stale.status, 412);
});

test('JSON config validation blocks broken JSON and redacts token values', async () => {
  const read = await json(await fetch(`${ctx.base}/api/v1/instances/${ctx.id}/config?path=config/app.json`, { headers: AUTH }));
  assert.equal(read.status, 200);
  assert.match(read.body.raw, /\*\*\*REDACTED\*\*\*/);
  const bad = await json(
    await fetch(`${ctx.base}/api/v1/instances/${ctx.id}/config?path=config/app.json`, {
      method: 'PUT',
      headers: { ...AUTH, 'if-match': read.body.etag },
      body: JSON.stringify({ content: '{"token":"x",' }),
    }),
  );
  assert.equal(bad.status, 400);
});

test('files listing is sandboxed; binary jars are not editable; traversal rejected', async () => {
  const list = await json(await fetch(`${ctx.base}/api/v1/instances/${ctx.id}/files?path=`, { headers: AUTH }));
  assert.equal(list.status, 200);
  assert.ok(list.body.entries.some((e) => e.name === 'server.properties' && e.editable));
  const server = await json(await fetch(`${ctx.base}/api/v1/instances/${ctx.id}/files?path=server`, { headers: AUTH }));
  assert.equal(server.body.entries.find((e) => e.name === 'server.jar').editable, false);

  const escape = await json(await fetch(`${ctx.base}/api/v1/instances/${ctx.id}/files?path=../../etc`, { headers: AUTH }));
  assert.equal(escape.status, 400);
  assert.equal(escape.body.error.code, 'PATH_ESCAPE');

  const jar = await json(await fetch(`${ctx.base}/api/v1/instances/${ctx.id}/files/content?path=server/server.jar`, { headers: AUTH }));
  assert.equal(jar.status, 403);
  assert.equal(jar.body.error.code, 'FORBIDDEN');
});


test('level-name escape and eula.txt writes are rejected', async () => {
  const read = await json(await fetch(`${ctx.base}/api/v1/instances/${ctx.id}/config?path=server.properties`, { headers: AUTH }));
  const evil = read.body.raw.replace('level-name=world', 'level-name=../../etc');
  const put = await json(
    await fetch(`${ctx.base}/api/v1/instances/${ctx.id}/config?path=server.properties`, {
      method: 'PUT',
      headers: { ...AUTH, 'if-match': read.body.etag },
      body: JSON.stringify({ content: evil }),
    }),
  );
  assert.equal(put.status, 400);
  assert.equal(put.body.error.code, 'PATH_ESCAPE');

  const eula = await json(await fetch(`${ctx.base}/api/v1/instances/${ctx.id}/config?path=eula.txt`, { headers: AUTH }));
  assert.equal(eula.status, 403);
  assert.equal(eula.body.error.code, 'FORBIDDEN');
});


test('JSON edits preserve the source newline convention and final newline through masking', async () => {
  for (const [ending, tail] of [['\r\n', '\r\n'], ['\n', ''], ['\r', '\r']]) {
    const relative = 'config/line-endings.json';
    const file = path.join(ctx.root, relative);
    const raw = ['{', '  "token": "synthetic-only",', '  "n": 1', '}'].join(ending) + tail;
    fs.writeFileSync(file, raw);
    const doc = ctx.configService.read(ctx.id, relative);
    assert.equal(doc.raw, raw.replace('synthetic-only', '***REDACTED***'));
    await ctx.configService.write(ctx.id, relative, { content: doc.raw.replace('1', '2').replaceAll('\r\n', '\n'), ifMatch: doc.etag });
    assert.equal(fs.readFileSync(file, 'utf8'), raw.replace('1', '2'));
    const updated = ctx.configService.read(ctx.id, relative);
    await assert.rejects(ctx.configService.write(ctx.id, relative, {
      content: updated.raw.replace('***REDACTED***', 'changed'), ifMatch: updated.etag,
    }), { code: 'BAD_REQUEST' });
    assert.equal(fs.readFileSync(file, 'utf8'), raw.replace('1', '2'));
  }
});

test('JSON parsed never leaks secrets (nested/array); write restores masked values and types', async () => {
  const read = await json(await fetch(`${ctx.base}/api/v1/instances/${ctx.id}/config?path=config/nested.json`, { headers: AUTH }));
  assert.equal(read.status, 200);
  const serialized = JSON.stringify(read.body);
  assert.equal(serialized.includes('json-secret'), false);
  assert.equal(serialized.includes('nested-secret'), false);
  assert.equal(serialized.includes('arr-secret'), false);
  assert.equal(read.body.parsed.nested.keep, 'ok');
  assert.equal(read.body.parsed.nested.password, '***REDACTED***');
  assert.equal(read.body.parsed.arr[0].secret, '***REDACTED***');

  const write = await json(
    await fetch(`${ctx.base}/api/v1/instances/${ctx.id}/config?path=config/nested.json`, {
      method: 'PUT',
      headers: { ...AUTH, 'if-match': read.body.etag },
      body: JSON.stringify({ content: read.body.raw }),
    }),
  );
  assert.equal(write.status, 200);
  const onDisk = JSON.parse(fs.readFileSync(path.join(ctx.root, 'config', 'nested.json'), 'utf8'));
  assert.equal(onDisk.token, 'json-secret', 'masked values restored, not overwritten');
  assert.equal(onDisk.nested.password, 'nested-secret');
  assert.equal(onDisk.arr[0].secret, 'arr-secret');
});

test('Java properties escaped keys and continuations are redacted/restored', async () => {
  const read = await json(await fetch(`${ctx.base}/api/v1/instances/${ctx.id}/config?path=config/escaped.properties`, { headers: AUTH }));
  assert.equal(read.status, 200);
  assert.equal(read.body.raw.includes('prop-secret'), false);
  assert.equal(read.body.raw.includes('abc'), false);
  assert.ok(read.body.redactedKeys.includes('rcon.password'));
  assert.ok(read.body.redactedKeys.includes('db.token'));

  const write = await json(
    await fetch(`${ctx.base}/api/v1/instances/${ctx.id}/config?path=config/escaped.properties`, {
      method: 'PUT',
      headers: { ...AUTH, 'if-match': read.body.etag },
      body: JSON.stringify({ content: read.body.raw }),
    }),
  );
  assert.equal(write.status, 200);
  const onDisk = fs.readFileSync(path.join(ctx.root, 'config', 'escaped.properties'), 'utf8');
  assert.match(onDisk, /rcon\\\.password=prop-secret/);
  assert.match(onDisk, /db\.token=abc\\\n\s*def/);
});

test('symlink and hardlink aliases to eula/protected files are rejected', async () => {
  fs.symlinkSync(path.join(ctx.root, 'eula.txt'), path.join(ctx.root, 'config', 'eula-link.properties'));
  fs.linkSync(path.join(ctx.root, 'eula.txt'), path.join(ctx.root, 'config', 'eula-hard.properties'));
  for (const file of ['config/eula-link.properties', 'config/eula-hard.properties']) {
    const res = await json(await fetch(`${ctx.base}/api/v1/instances/${ctx.id}/config?path=${file}`, { headers: AUTH }));
    assert.equal(res.status, 403, file);
    assert.equal(res.body.error.code, 'FORBIDDEN');
  }
  // Normal config still works.
  const normal = await json(await fetch(`${ctx.base}/api/v1/instances/${ctx.id}/config?path=config/nested.json`, { headers: AUTH }));
  assert.equal(normal.status, 200);
});

test('escaped/continued level-name cannot escape the instance root', async () => {
  const read = await json(await fetch(`${ctx.base}/api/v1/instances/${ctx.id}/config?path=server.properties`, { headers: AUTH }));
  const evilUnicode = read.body.raw.replace('level-name=world', 'level-name=\\u002e\\u002e/out');
  let put = await json(
    await fetch(`${ctx.base}/api/v1/instances/${ctx.id}/config?path=server.properties`, {
      method: 'PUT',
      headers: { ...AUTH, 'if-match': read.body.etag },
      body: JSON.stringify({ content: evilUnicode }),
    }),
  );
  assert.equal(put.status, 400);
  assert.equal(put.body.error.code, 'PATH_ESCAPE');

  const evilContinuation = read.body.raw.replace('level-name=world', 'level-name=..\\\n/out');
  put = await json(
    await fetch(`${ctx.base}/api/v1/instances/${ctx.id}/config?path=server.properties`, {
      method: 'PUT',
      headers: { ...AUTH, 'if-match': read.body.etag },
      body: JSON.stringify({ content: evilContinuation }),
    }),
  );
  assert.equal(put.status, 400);
});

test('nested YAML and TOML use ordinary file/config routes and round-trip secrets and formatting', async () => {
  const dir = path.join(ctx.root, 'config', 'nested');
  fs.mkdirSync(dir);
  const fixtures = [
    ['app.yml', '# YAML example\r\nservice:\r\n  "api_key": | # private value\r\n    masked-abc\r\n  message: before # keep me\r\n  password: # empty is still sensitive\r\n'],
    ['app.toml', '# TOML example\n"private_key" = """\nmasked-def\n"""\n[service]\nmessage = "before" # keep me\nauth = { api_key = "masked-ghi", allowed = true }\n[credentials]\nvalue = 42\n'],
  ];
  for (const [name, source] of fixtures) fs.writeFileSync(path.join(dir, name), source);
  const base = `${ctx.base}/api/v1/instances/${ctx.id}`;
  const listing = await json(await fetch(`${base}/files?path=config/nested`, { headers: AUTH }));
  assert.equal(listing.body.parent, 'config');
  assert.deepEqual(listing.body.entries.map(({ name, editable }) => [name, editable]), [['app.toml', true], ['app.yml', true]]);
  const parent = await json(await fetch(`${base}/files?path=config`, { headers: AUTH }));
  assert.equal(parent.body.parent, '');
  for (const [name, source] of fixtures) {
    const relative = `config/nested/${name}`;
    const url = `${base}/config?path=${encodeURIComponent(relative)}`;
    const read = await json(await fetch(`${base}/files/content?path=${encodeURIComponent(relative)}`, { headers: AUTH }));
    assert.equal(read.status, 200);
    assert.equal(read.body.path, relative);
    assert.deepEqual(read.body.errors, []);
    assert.doesNotMatch(JSON.stringify(read.body), /masked-(?:abc|def|ghi)/);
    assert.match(read.body.raw, /# keep me/);
    assert.equal(read.body.raw.includes('***REDACTED***'), true);
    const put = async (content, etag = read.body.etag) => json(await fetch(url, {
      method: 'PUT', headers: { ...AUTH, 'if-match': etag }, body: JSON.stringify({ content }),
    }));
    const invalid = await put(read.body.raw.replace(/message.*$/m, 'message = [do-not-echo'));
    assert.equal(invalid.status, 400);
    assert.doesNotMatch(JSON.stringify(invalid.body), /do-not-echo/);
    const altered = await put(read.body.raw.replace('***REDACTED***', 'different-secret'));
    assert.equal(altered.status, 400);
    assert.doesNotMatch(JSON.stringify(altered.body), /different-secret/);
    assert.equal(fs.readFileSync(path.join(dir, name), 'utf8'), source);
    const updated = await put(read.body.raw.replace('before', 'after'));
    assert.equal(updated.status, 200, JSON.stringify(updated.body));
    assert.equal(updated.body.restartRequired, true);
    assert.equal(fs.readFileSync(path.join(dir, name), 'utf8'), source.replace('before', 'after'));
    assert.equal((await put(read.body.raw)).status, 412);
  }
  assert.deepEqual(fs.readdirSync(dir).sort(), ['app.toml', 'app.yml']);
});

test('structured config refuses unsafe YAML and secret array rearrangement', async () => {
  const base = `${ctx.base}/api/v1/instances/${ctx.id}/config?path=`;
  for (const [name, source] of [
    ['alias.yaml', 'data: &hidden alias-value\ntoken: *hidden\n'],
    ['broken.toml', 'token = "never-return\n'],
  ]) {
    const relative = `config/${name}`;
    fs.writeFileSync(path.join(ctx.root, relative), source);
    const read = await json(await fetch(`${base}${relative}`, { headers: AUTH }));
    assert.equal(read.status, 200);
    assert.equal(read.body.raw, null);
    assert.ok(read.body.errors.length);
    assert.doesNotMatch(JSON.stringify(read.body), /alias-value|never-return/);
  }
  for (const [name, source] of [
    ['array.yml', 'list:\n  - name: first\n    token: abc\n  - name: second\n    token: def\n'],
    ['array.toml', '[[things]]\nname = "first"\ntoken = "abc"\n[[things]]\nname = "second"\ntoken = "def"\n'],
  ]) {
    const relative = `config/${name}`;
    fs.writeFileSync(path.join(ctx.root, relative), source);
    const read = await json(await fetch(`${base}${relative}`, { headers: AUTH }));
    assert.equal(read.status, 200);
    assert.deepEqual(read.body.errors, []);
    const put = await json(await fetch(`${base}${relative}`, {
      method: 'PUT', headers: { ...AUTH, 'if-match': read.body.etag },
      body: JSON.stringify({ content: read.body.raw.replace('first', 'renamed') }),
    }));
    assert.equal(put.status, 400);
    assert.match(JSON.stringify(put.body), /SECRET_ARRAY_READ_ONLY/);
    assert.equal(fs.readFileSync(path.join(ctx.root, relative), 'utf8'), source);
  }
});

test('invalid JSON never returns raw or parser content; __proto__ keys preserved safely', async () => {
  fs.writeFileSync(path.join(ctx.root, 'config', 'broken.json'), '{"token":"broken-secret", oops');
  const read = await json(await fetch(`${ctx.base}/api/v1/instances/${ctx.id}/config?path=config/broken.json`, { headers: AUTH }));
  assert.equal(read.status, 200);
  assert.equal(read.body.raw, null);
  assert.equal(read.body.parsed, null);
  assert.equal(JSON.stringify(read.body).includes('broken-secret'), false);
  assert.ok(read.body.errors.some((e) => e.code === 'JSON_PARSE_FAILED'));

  fs.writeFileSync(path.join(ctx.root, 'config', 'proto.json'), '{"__proto__":{"token":"proto-secret"},"safe":"ok"}');
  const proto = await json(await fetch(`${ctx.base}/api/v1/instances/${ctx.id}/config?path=config/proto.json`, { headers: AUTH }));
  assert.equal(proto.status, 200);
  assert.equal(JSON.stringify(proto.body).includes('proto-secret'), false);
  assert.equal(proto.body.parsed.safe, 'ok');
  const write = await json(
    await fetch(`${ctx.base}/api/v1/instances/${ctx.id}/config?path=config/proto.json`, {
      method: 'PUT',
      headers: { ...AUTH, 'if-match': proto.body.etag },
      body: JSON.stringify({ content: proto.body.raw }),
    }),
  );
  assert.equal(write.status, 200);
  const disk = fs.readFileSync(path.join(ctx.root, 'config', 'proto.json'), 'utf8');
  assert.equal(disk.includes('proto-secret'), true, 'restored original secret');
  assert.equal(disk.includes('__proto__'), true, 'ordinary __proto__ key preserved');
});

test('secret field add/remove/change and secret-bearing array reshape fail safe', async () => {
  const read = await json(await fetch(`${ctx.base}/api/v1/instances/${ctx.id}/config?path=config/nested.json`, { headers: AUTH }));
  const parsed = JSON.parse(read.body.raw);
  parsed.token = 'new-secret';
  let res = await json(
    await fetch(`${ctx.base}/api/v1/instances/${ctx.id}/config?path=config/nested.json`, {
      method: 'PUT', headers: { ...AUTH, 'if-match': read.body.etag }, body: JSON.stringify({ content: JSON.stringify(parsed) }),
    }),
  );
  assert.equal(res.status, 400);
  assert.equal(res.body.error.code, 'BAD_REQUEST');

  const removed = JSON.parse(read.body.raw);
  delete removed.token;
  res = await json(
    await fetch(`${ctx.base}/api/v1/instances/${ctx.id}/config?path=config/nested.json`, {
      method: 'PUT', headers: { ...AUTH, 'if-match': read.body.etag }, body: JSON.stringify({ content: JSON.stringify(removed) }),
    }),
  );
  assert.equal(res.status, 400);

  const reshaped = JSON.parse(read.body.raw);
  reshaped.arr = [];
  res = await json(
    await fetch(`${ctx.base}/api/v1/instances/${ctx.id}/config?path=config/nested.json`, {
      method: 'PUT', headers: { ...AUTH, 'if-match': read.body.etag }, body: JSON.stringify({ content: JSON.stringify(reshaped) }),
    }),
  );
  assert.equal(res.status, 400);
  assert.match(JSON.stringify(res.body), /SECRET_(ARRAY_READ_ONLY|STRUCTURE_CHANGED)/);

  const reordered = JSON.parse(read.body.raw);
  reordered.arr = [{ secret: '***REDACTED***' }, { secret: '***REDACTED***' }];
  fs.writeFileSync(path.join(ctx.root, 'config', 'arr2.json'), JSON.stringify({ arr: [{ secret: 'a' }, { secret: 'b' }] }));
  const arrRead = await json(await fetch(`${ctx.base}/api/v1/instances/${ctx.id}/config?path=config/arr2.json`, { headers: AUTH }));
  const swap = JSON.parse(arrRead.body.raw);
  swap.arr.reverse();
  res = await json(
    await fetch(`${ctx.base}/api/v1/instances/${ctx.id}/config?path=config/arr2.json`, {
      method: 'PUT', headers: { ...AUTH, 'if-match': arrRead.body.etag }, body: JSON.stringify({ content: JSON.stringify(swap) }),
    }),
  );
  assert.equal(res.status, 400);
  assert.match(JSON.stringify(res.body), /SECRET_(ARRAY_READ_ONLY|STRUCTURE_CHANGED)/);
});

test('properties keeps exactly one terminal newline and handles CR-only logical lines', async () => {
  fs.writeFileSync(path.join(ctx.root, 'config', 'props-nl.properties'), 'a=1\nb=2\n');
  let read = await json(await fetch(`${ctx.base}/api/v1/instances/${ctx.id}/config?path=config/props-nl.properties`, { headers: AUTH }));
  let put = await json(
    await fetch(`${ctx.base}/api/v1/instances/${ctx.id}/config?path=config/props-nl.properties`, {
      method: 'PUT', headers: { ...AUTH, 'if-match': read.body.etag }, body: JSON.stringify({ content: read.body.raw }),
    }),
  );
  assert.equal(put.status, 200);
  assert.equal(fs.readFileSync(path.join(ctx.root, 'config', 'props-nl.properties'), 'utf8'), 'a=1\nb=2\n');

  fs.writeFileSync(path.join(ctx.root, 'config', 'cr.properties'), 'rcon.password=cr-secret\rlevel-name=world\r');
  read = await json(await fetch(`${ctx.base}/api/v1/instances/${ctx.id}/config?path=config/cr.properties`, { headers: AUTH }));
  assert.equal(read.status, 200);
  assert.equal(JSON.stringify(read.body).includes('cr-secret'), false);
  assert.ok(read.body.redactedKeys.includes('rcon.password'));
});


test('config write is blocked by a live start operation lock, then succeeds after release', async () => {
  const read = await json(await fetch(`${ctx.base}/api/v1/instances/${ctx.id}/config?path=server.properties`, { headers: AUTH }));
  const held = await ctx.locks.acquire(ctx.id, { purpose: 'start', operationId: 'start-inflight' });
  const put = await json(await fetch(`${ctx.base}/api/v1/instances/${ctx.id}/config?path=server.properties`, {
    method: 'PUT', headers: { ...AUTH, 'if-match': read.body.etag },
    body: JSON.stringify({ content: read.body.raw.replace(/motd=.*/, 'motd=locked') }),
  }));
  assert.equal(put.status, 409);
  assert.equal(put.body.error.code, 'INSTANCE_BUSY');
  assert.equal(fs.readFileSync(path.join(ctx.root, 'server.properties'), 'utf8').includes('motd=locked'), false);
  await held.release();
  const ok = await json(await fetch(`${ctx.base}/api/v1/instances/${ctx.id}/config?path=server.properties`, {
    method: 'PUT', headers: { ...AUTH, 'if-match': read.body.etag },
    body: JSON.stringify({ content: read.body.raw.replace(/motd=.*/, 'motd=unlocked') }),
  }));
  assert.equal(ok.status, 200);
  assert.match(fs.readFileSync(path.join(ctx.root, 'server.properties'), 'utf8'), /motd=unlocked/);
});

async function createPropertiesFixture(name) {
  const created = await json(await fetch(`${ctx.base}/api/v1/instances`, {
    method: 'POST', headers: AUTH, body: JSON.stringify({ name, mcVersion: '1.21.4', core: 'vanilla' }),
  }));
  assert.equal(created.status, 201);
  const { id, isolation, port } = created.body.instance;
  return { id, port, file: path.join(isolation.rootDir, 'server.properties'), route: `${ctx.base}/api/v1/instances/${id}/server-properties` };
}

const readProperties = (route, headers = AUTH) => fetch(route, { headers }).then(json);
const patchProperties = (route, etag, body, headers = AUTH) => fetch(route, {
  method: 'PATCH', headers: { ...headers, 'if-match': etag }, body: JSON.stringify(body),
}).then(json);

test('visual properties writes each selected row and keeps mixed endings, escapes, secrets and peer files exact', async () => {
  const fixture = await createPropertiesFixture('Properties structured editing');
  const contents = [
    '# keep first\r\n', 'motd=old\n', '  \r\n', 'custom\\.plugin=ab\\\r\n', '  cd\r',
    'custom.plugin=second\n', 'rcon\\.password=synthetic-secret\\\n', '  preserved\r\n',
    'difficulty=1\r\n', 'pvp=true\n', 'view-distance=10\r\n',
    'server-port=35353\n', 'server-port=35354\n', '! keep final',
  ].join('');
  fs.writeFileSync(fixture.file, contents);
  const peer = fs.readFileSync(path.join(ctx.root, 'server.properties'));
  const read = await readProperties(fixture.route);
  assert.equal(read.status, 200);
  assert.equal(read.body.exists, true);
  assert.equal(read.body.canEdit, true);
  assert.equal(read.body.managedNeedsSync, true);
  assert.deepEqual(read.body.properties.filter(row => row.key === 'custom.plugin').map(row => row.value), ['abcd', 'second']);
  assert.equal(read.body.properties.find(row => row.key === 'rcon.password').value, null);
  assert.equal(JSON.stringify(read.body).includes('synthetic-secret'), false);
  assert.equal(read.body.catalog.find(row => row.key === 'view-distance').max, 32);
  const change = (key, value) => ({ line: read.body.properties.find(row => row.key === key).line, key, value });
  for (const invalid of [change('view-distance', '33'), change('pvp', '1'), change('server-port', '45678'), change('rcon.password', 'altered')]) {
    assert.equal((await patchProperties(fixture.route, read.body.etag, { changes: [invalid] })).status, 400);
    assert.equal(fs.readFileSync(fixture.file, 'utf8'), contents);
  }
  readOnlyInstanceId = fixture.id;
  const reader = { ...AUTH, authorization: `Bearer ${READ_TOKEN}` };
  assert.equal((await readProperties(fixture.route, reader)).body.canEdit, false);
  assert.equal((await patchProperties(fixture.route, read.body.etag, { changes: [change('motd', 'denied')] }, reader)).status, 403);
  assert.equal((await readProperties(`${ctx.base}/api/v1/instances/${ctx.id}/server-properties`, reader)).status, 403);

  const update = { changes: [change('motd', ' 新世界 = \\demo'), change('pvp', 'false')],
    additions: [{ key: 'mod.performance', value: 'a\nb' }], syncManaged: true };
  const saved = await patchProperties(fixture.route, read.body.etag, update);
  assert.equal(saved.status, 200);
  const actual = fs.readFileSync(fixture.file, 'utf8');
  assert.ok(actual.startsWith('# keep first\r\nmotd=\\ \\u65b0\\u4e16\\u754c = \\\\demo\n  \r\n'));
  assert.ok(actual.includes('custom\\.plugin=ab\\\r\n  cd\rcustom.plugin=second\n'));
  assert.ok(actual.includes('rcon\\.password=synthetic-secret\\\n  preserved\r\ndifficulty=1\r\npvp=false\n'));
  assert.ok(actual.includes(`server-port=${fixture.port}\n! keep final\r\n`));
  assert.ok(actual.includes('mod.performance=a\\nb\r\n'));
  assert.equal((await patchProperties(fixture.route, read.body.etag, update)).status, 412);
  assert.equal(fs.readFileSync(fixture.file, 'utf8'), actual);
  assert.deepEqual(fs.readFileSync(path.join(ctx.root, 'server.properties')), peer);
});

test('visual properties handles a missing and an empty legacy file with conditional creation', async () => {
  const fixture = await createPropertiesFixture('Properties missing and empty');
  fs.rmSync(fixture.file);
  const eulaPath = path.join(path.dirname(fixture.file), 'eula.txt');
  const eulaBefore = fs.readFileSync(eulaPath);
  const missing = await readProperties(fixture.route);
  assert.equal(missing.status, 200);
  assert.equal(missing.body.exists, false);
  assert.equal((await patchProperties(fixture.route, missing.body.etag, { additions: [{ key: 'motd', value: 'ignored' }] })).status, 404);
  assert.equal((await patchProperties(fixture.route, missing.body.etag, { initialize: true })).status, 200);
  assert.equal((await patchProperties(fixture.route, missing.body.etag, { initialize: true })).status, 412);
  const created = fs.readFileSync(fixture.file, 'utf8');
  assert.ok(created.includes(`server-port=${fixture.port}\n`));
  assert.ok(created.includes('server-ip=127.0.0.1\n'));
  assert.deepEqual(fs.readFileSync(eulaPath), eulaBefore);
  assert.equal(eulaBefore.toString(), 'eula=false\n');

  fs.writeFileSync(fixture.file, '');
  const empty = await readProperties(fixture.route);
  assert.equal(empty.body.exists, true);
  assert.deepEqual(empty.body.properties, []);
  assert.equal((await patchProperties(fixture.route, empty.body.etag, {
    additions: [{ key: 'gamemode', value: 'creative' }, { key: 'old.extension', value: 'kept' }],
  })).status, 200);
  assert.equal(fs.readFileSync(fixture.file, 'utf8'), 'gamemode=creative\nold.extension=kept\n');
});

test('online mode is a scoped boolean preference, independent of managed network synchronization', async () => {
  const first = await createPropertiesFixture('Explicit account verification');
  const peer = await createPropertiesFixture('Default account verification');
  const peerBefore = fs.readFileSync(peer.file);
  const original = fs.readFileSync(first.file, 'utf8');
  assert.match(original, /^online-mode=true$/m);
  fs.writeFileSync(first.file, original.replace('server-ip=127.0.0.1', 'server-ip=0.0.0.0'));
  const doc = (await readProperties(first.route)).body;
  const row = doc.properties.find(property => property.key === 'online-mode');
  const field = doc.catalog.find(definition => definition.key === 'online-mode');
  assert.deepEqual([row.value, row.managed, field.type, field.defaultValue], ['true', false, 'boolean', 'true']);
  assert.equal(Object.hasOwn(doc.managedValues, 'online-mode'), false);
  const change = value => ({ changes: [{ line: row.line, key: row.key, value }], syncManaged: true });
  readOnlyInstanceId = first.id;
  const reader = { ...AUTH, authorization: `Bearer ${READ_TOKEN}` };
  assert.equal((await patchProperties(first.route, doc.etag, change('false'), reader)).status, 403);
  scopedOperatorInstanceId = first.id;
  const operator = { ...AUTH, authorization: `Bearer ${OPERATE_TOKEN}` };
  assert.equal((await patchProperties(peer.route, doc.etag, change('false'), operator)).status, 403);
  assert.equal((await patchProperties(first.route, doc.etag, change('no'))).status, 400);
  const result = await patchProperties(first.route, doc.etag, change('false'), operator);
  assert.equal(result.status, 200);
  assert.equal(result.body.restartRequired, true);
  const saved = (await readProperties(first.route)).body;
  assert.equal(saved.properties.find(property => property.key === 'online-mode').value, 'false');
  assert.equal(saved.managedNeedsSync, false);
  assert.match(fs.readFileSync(first.file, 'utf8'), /^server-ip=127\.0\.0\.1$/m);
  assert.ok(fs.readFileSync(first.file, 'utf8').includes(`server-port=${first.port}\n`));
  assert.deepEqual(fs.readFileSync(peer.file), peerBefore);

  const unrelated = await patchProperties(first.route, saved.etag, {
    additions: [{ key: 'motd', value: 'new message' }], syncManaged: true,
  });
  assert.equal(unrelated.status, 200);
  assert.match(fs.readFileSync(first.file, 'utf8'), /^online-mode=false$/m);
});

test('legacy online mode uses the last definition and applies a deliberate choice only once', () => {
  const empty = describeServerProperties('# legacy\n', 35001, '1.12.2');
  assert.deepEqual(empty.properties, []);
  assert.equal(empty.catalog.find(row => row.key === 'online-mode').defaultValue, 'true');
  const original = '# keep\r\nonline-mode=true\nother=1\r\nonline\\u002dmode=false\nother=2\n';
  const row = describeServerProperties(original, 35001, '1.12.2').properties.filter(row => row.key === 'online-mode');
  assert.equal(row.length, 1);
  assert.equal(row[0].value, 'false');
  const fresh = value => applyServerProperties(original, 35001, '1.12.2', { changes: [{ line: row[0].line, key: row[0].key, value }] });
  assert.equal(fresh('true'), '# keep\r\nother=1\r\nonline\\u002dmode=true\nother=2\n');
  assert.equal(fresh(null), '# keep\r\nother=1\r\nother=2\n');
  assert.equal(applyServerProperties('# legacy\n', 35001, '1.12.2', {
    additions: [{ key: 'online-mode', value: 'false' }],
  }), '# legacy\nonline-mode=false\n');
});

test('legacy enumerations remain numeric and appending preserves a continued final property', () => {
  const original = 'difficulty=1\r\nmod-last=abcd\\';
  const doc = describeServerProperties(original, 35001, '1.12.2');
  assert.deepEqual(doc.catalog.find(row => row.key === 'difficulty').options.map(row => row.value), ['0', '1', '2', '3']);
  assert.equal(doc.properties.at(-1).value, 'abcd');
  const next = applyServerProperties(original, 35001, '1.12.2', {
    changes: [{ line: 1, key: 'difficulty', value: '3' }], additions: [{ key: 'motd', value: 'legacy' }],
  });
  assert.equal(next, 'difficulty=3\r\nmod-last=abcd\\\r\n\r\nmotd=legacy\r\n');
  assert.equal(describeServerProperties(next, 35001, '1.12.2').properties.find(row => row.key === 'mod-last').value, 'abcd');
});

async function freeFixturePort() {
  const held = await reserveLoopbackPort();
  await held.release();
  return held.port;
}

const propertyDigest = content => `"sha256-${createHash('sha256').update(content).digest('hex')}"`;

async function retryPort(fixture, port, etag) {
  return patchProperties(fixture.route, etag ?? (await readProperties(fixture.route)).body.portEdit.etag, { port });
}

test('managed port update checks authorization, stopped state, actual binds, allocation, concurrency and file CAS', async () => {
  const first = await createPropertiesFixture('Port settings target');
  const peer = await createPropertiesFixture('Port settings peer');
  const original = '# port beside a sensitive continuation\r\nserver-ip=127.0.0.1\nserver\\-port=' + first.port + '\r\n' +
    'rcon.password=never-include\\\n  never-include-either\r\nserver-port=' + first.port + '\nlevel-name=world\r';
  fs.writeFileSync(first.file, original);
  const peerBytes = fs.readFileSync(peer.file);
  const { body: doc } = await readProperties(first.route);
  const { etag } = doc.portEdit;
  const chosen = await freeFixturePort();
  assert.equal(doc.portEdit.stopped, true);
  for (const value of [0, 65536, 1.5, String(chosen), null]) assert.equal((await retryPort(first, value, etag)).status, 400);
  const other = await retryPort(first, peer.port, etag);
  assert.equal(other.body.error.code, 'INSTANCE_PORT_CONFLICT');
  const binding = await reserveLoopbackPort();
  try { assert.equal((await retryPort(first, binding.port, etag)).body.error.code, 'INSTANCE_PORT_BUSY'); }
  finally { await binding.release(); }
  readOnlyInstanceId = first.id;
  scopedOperatorInstanceId = peer.id;
  const scoped = token => ({ ...AUTH, authorization: `Bearer ${token}` });
  assert.equal((await patchProperties(first.route, etag, { port: chosen }, scoped(READ_TOKEN))).status, 403);
  assert.equal((await patchProperties(first.route, etag, { port: chosen }, scoped(OPERATE_TOKEN))).status, 403);
  ctx.instances.setState(first.id, 'running', null, Date.now());
  try {
    assert.equal((await readProperties(first.route)).body.portEdit.stopped, false);
    assert.equal((await retryPort(first, chosen, etag)).body.error.details.code, 'INSTANCE_PORT_REQUIRES_STOP');
  } finally { ctx.instances.setState(first.id, 'stopped', null, Date.now()); }
  assert.equal(fs.readFileSync(first.file, 'utf8'), original);
  assert.equal(ctx.instances.get(first.id).port, first.port);
  const attempt = await Promise.all([retryPort(first, chosen, etag), retryPort(peer, chosen)]);
  assert.equal(attempt.filter(value => value.status === 200).length, 1);
  assert.equal(attempt.filter(value => value.status === 409).length, 1);
  if (attempt[0].status !== 200) {
    // Restore the peer through the same API, so the exact byte writer on the
    // primary fixture is tested regardless of request scheduling.
    assert.equal((await retryPort(peer, peer.port)).status, 200);
    assert.equal((await retryPort(first, chosen, etag)).status, 200);
  }
  assert.equal(ctx.instances.get(first.id).port, chosen);
  const expected = original.replace(`server\\-port=${first.port}`, `server-port=${chosen}`).replace(`server-port=${first.port}\n`, '');
  assert.equal(fs.readFileSync(first.file, 'utf8'), expected);
  assert.deepEqual(fs.readFileSync(peer.file), peerBytes);
  assert.equal((await retryPort(first, first.port, etag)).status, 412);
  const raw = await json(await fetch(first.route.replace('/server-properties', '/config?path=server.properties'), { headers: AUTH }));
  assert.equal((await json(await fetch(first.route.replace('/server-properties', '/config?path=server.properties'), {
    method: 'PUT', headers: { ...AUTH, 'if-match': raw.body.etag }, body: JSON.stringify({ content: raw.body.raw.replace(`server-port=${chosen}`, `server-port=${first.port}`) }),
  }))).status, 400);
  assert.equal(ctx.db.prepare('SELECT count(*) AS n FROM instance_port_change').get().n, 0);
});

test('port publication rolls bytes back if SQLite commit fails after rename', async () => {
  const fixture = await createPropertiesFixture('Port failure rollback');
  const next = await freeFixturePort();
  const before = fs.readFileSync(fixture.file);
  const exec = ctx.db.exec;
  let reached = false;
  ctx.db.exec = function failAfterPublication(sql) {
    if (!reached && sql === 'COMMIT' && fs.readFileSync(fixture.file, 'utf8').includes(`server-port=${next}`)) {
      reached = true;
      throw new Error('synthetic commit failure');
    }
    return exec.call(this, sql);
  };
  try {
    const result = await retryPort(fixture, next);
    assert.equal(result.status, 500, JSON.stringify(result.body));
  } finally { ctx.db.exec = exec; }
  assert.equal(reached, true);
  assert.equal(ctx.instances.get(fixture.id).port, fixture.port);
  assert.deepEqual(fs.readFileSync(fixture.file), before);
  assert.equal(ctx.db.prepare('SELECT count(*) AS n FROM instance_port_change').get().n, 0);
  assert.equal(ctx.db.prepare('SELECT count(*) AS n FROM audit_log WHERE instance_id = ? AND action = ?').get(fixture.id, 'instance.port.change').n, 0);
  assert.ok(!fs.readdirSync(path.dirname(fixture.file)).some(name => name.startsWith('.mc-port-')));
  assert.equal((await retryPort(fixture, next)).status, 200);
});

test('pending port publication is reconciled after reopen and legacy missing properties can be assigned', async () => {
  const fixture = await createPropertiesFixture('Port reopen recovery');
  const root = path.dirname(fixture.file);
  const rootStat = fs.lstatSync(root);
  const before = fs.readFileSync(fixture.file, 'utf8');
  const next = await freeFixturePort();
  const after = before.replace(`server-port=${fixture.port}`, `server-port=${next}`);
  const nonce = randomUUID();
  const journal = ctx.db.prepare('INSERT INTO instance_port_change VALUES (?, ?, ?, ?, ?, ?, ?, ?)');
  const args = [fixture.id, nonce, fixture.port, next, propertyDigest(before), propertyDigest(after), rootStat.dev, rootStat.ino];
  const staged = path.join(root, `.mc-port-${nonce}.before`);
  fs.writeFileSync(staged, before, { mode: 0o600 });
  fs.writeFileSync(fixture.file, after);
  journal.run(...args);

  const reopened = openDatabase(path.join(ctx.dir, 'data', 'mc001.sqlite'), MIGRATIONS);
  const service = new ConfigService({ instances: new InstanceRepository(reopened) });
  try { await service.recoverPendingPortChanges(new InstanceLocks({ db: reopened }), { warn() { assert.fail('unexpected recovery warning'); } }); }
  finally { reopened.close(); }
  assert.equal(ctx.instances.get(fixture.id).port, fixture.port);
  assert.equal(fs.readFileSync(fixture.file, 'utf8'), before);
  assert.equal(fs.existsSync(staged), false);
  assert.equal(ctx.db.prepare('SELECT count(*) AS n FROM instance_port_change').get().n, 0);

  fs.unlinkSync(fixture.file);
  ctx.db.prepare('UPDATE instance SET server_port = NULL WHERE id = ?').run(fixture.id);
  const missing = await readProperties(fixture.route);
  assert.equal(missing.body.exists, false);
  assert.equal(missing.body.port, null);
  const result = await retryPort(fixture, next, missing.body.portEdit.etag);
  assert.equal(result.status, 200, JSON.stringify(result.body));
  assert.equal(ctx.instances.get(fixture.id).port, next);
  assert.match(fs.readFileSync(fixture.file, 'utf8'), new RegExp(`^server-port=${next}$`, 'm'));
  assert.equal(ctx.db.prepare('SELECT count(*) AS n FROM instance_port_change').get().n, 0);
});

test('a commit acknowledgement failure returns the recovered durable assignment', async () => {
  const fixture = await createPropertiesFixture('Port acknowledgement recovery');
  const next = await freeFixturePort();
  const exec = ctx.db.exec;
  let reached = false;
  ctx.db.exec = function interruptCommitAcknowledgement(sql) {
    const result = exec.call(this, sql);
    if (!reached && sql === 'COMMIT' && fs.readFileSync(fixture.file, 'utf8').includes(`server-port=${next}`)) {
      reached = true;
      throw new Error('synthetic dropped commit acknowledgement');
    }
    return result;
  };
  try {
    const result = await retryPort(fixture, next);
    assert.equal(result.status, 200, JSON.stringify(result.body));
  } finally { ctx.db.exec = exec; }
  assert.equal(reached, true);
  assert.equal(ctx.instances.get(fixture.id).port, next);
  assert.match(fs.readFileSync(fixture.file, 'utf8'), new RegExp(`^server-port=${next}$`, 'm'));
  assert.equal(ctx.db.prepare('SELECT count(*) AS n FROM instance_port_change').get().n, 0);
  assert.equal(ctx.db.prepare('SELECT count(*) AS n FROM audit_log WHERE instance_id = ? AND action = ?').get(fixture.id, 'instance.port.change').n, 1);
});
