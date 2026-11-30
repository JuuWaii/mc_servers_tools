import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

import { openDatabase } from '../db/database.js';
import { InstanceRepository } from '../db/repositories.js';
import { CoreReceiptStore } from '../runtime/core-receipts.js';
import { createApp } from '../server/app.js';

test('download facts are selected by authenticated instance ACL and expose only safe receipts', async t => {
  const dataDir = await mkdtemp(join(tmpdir(), 'mc001-download-sources-'));
  const db = openDatabase(join(dataDir, 'test.sqlite'), fileURLToPath(new URL('../db/migrations/', import.meta.url)));
  const instances = new InstanceRepository(db);
  const coreReceipts = new CoreReceiptStore({ db, allowTestInsert: true });
  const left = randomUUID();
  const right = randomUUID();
  const roles = {
    a: { scopes: ['read'], instanceIds: [left] },
    b: { scopes: ['read', 'admin'], instanceIds: [right] },
    none: { scopes: ['read'], instanceIds: [] },
    local: { scopes: ['read', 'admin'], instanceIds: null },
  };
  const tokenStore = { verify: header => roles[header.slice('Bearer '.length)], hasScope: (session, scope) => session.scopes.includes(scope) };
  const { server } = createApp({ config: { port: 0, dataDir, limits: { maxBodyBytes: 8192 } },
    services: { instances, coreReceipts }, tokenStore });
  t.after(async () => {
    if (server.listening) await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    db.close();
    await rm(dataDir, { recursive: true, force: true });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const base = `http://127.0.0.1:${server.address().port}/api/v1/sources`;
  async function get(path, token) {
    const res = await fetch(base + path, { headers: { authorization: `Bearer ${token}` } });
    const wire = await res.text();
    return { status: res.status, body: JSON.parse(wire), wire };
  }
  const leftRoot = join(dataDir, 'instances', left);
  const rightRoot = join(dataDir, 'instances', right);
  await mkdir(join(leftRoot, '.mc-components'), { recursive: true });
  await mkdir(rightRoot, { recursive: true });
  const write = (file, input) => writeFile(file, JSON.stringify(input));
  const leftHash = '1'.repeat(64);
  const rightHash = '2'.repeat(64);
  const secret = 'FIXTURE-RAW-CREDENTIAL';
  for (const [id, rootDir, name, hash] of [[left, leftRoot, 'Scoped A', leftHash], [right, rightRoot, 'Scoped B', rightHash]]) {
    instances.insert({ id, name, mcVersion: '1.21.4', core: 'paper', rootDir, state: 'stopped', createdAtMs: 1, updatedAtMs: 1 });
    const url = `https://fill-data.papermc.io/api/${name.slice(-1)}/file.jar?token=${secret}`;
    coreReceipts.recordFixture({ instanceId: id, source: 'paper', instanceCore: 'paper', gameVersion: '1.21.4',
      artifactSha256: hash, artifactSize: 10, artifactSourceUrl: url });
    await write(join(rootDir, '.mc-core.json'), { source: 'paper', gameVersion: '1.21.4',
      artifact: { fileName: `${name}.jar`, url, sha256: hash, size: 10, upstreamHashes: { sha256: hash }, cachePath: '/fixture/private/shared-cache' },
    });
  }
  const localHash = '3'.repeat(64);
  const verifiedHash = '4'.repeat(64);
  const archiveHash = '5'.repeat(64);
  await write(join(leftRoot, '.mc-components', 'index.json'), { components: {
    local: { file: 'manual.jar', path: '/fixture/private/manual.jar', sha256: localHash, source: 'local', unverified: true,
      artifact: { hashes: { sha1: '4'.repeat(40), sha512: '4'.repeat(128) }, token: secret } },
    public: { file: 'published.jar', sha256: verifiedHash, source: 'modrinth', unverified: false,
      artifact: { url: `https://cdn.modrinth.com/data/file.jar?token=${secret}`, hashes: { sha256: verifiedHash, sha1: '4'.repeat(40), sha512: '4'.repeat(128) } } },
  } });
  await write(join(leftRoot, '.mc-import.json'), { source: { kind: 'mrpack', path: '/fixture/secret/archive.mrpack', sha256: archiveHash },
    warnings: [{ message: secret }], files: [{ path: '/fixture/private/override' }] });
  await symlink(join(leftRoot, '.mc-components'), join(rightRoot, '.mc-components'));
  const cache = join(dataDir, 'cache', 'artifacts', leftHash);
  await mkdir(cache, { recursive: true });
  await write(join(cache, 'meta.json'), { sha256: leftHash, raw: secret });

  const catalogA = await get('/downloads', 'a');
  assert.equal(catalogA.status, 200, catalogA.wire);
  assert.deepEqual(catalogA.body.instances, [{ id: left, name: 'Scoped A' }]);
  assert.equal(catalogA.body.sources.find(source => source.id === 'paper').official, true);
  assert.equal(catalogA.body.sources.find(source => source.id === 'modrinth').official, false);
  assert.deepEqual((await get('/downloads', 'none')).body.instances, []);
  const filesA = await get(`/downloads/${left}`, 'a');
  assert.equal(filesA.status, 200, filesA.wire);
  assert.equal(filesA.body.records.find(record => record.kind === 'core').verification, 'publisher');
  assert.equal(filesA.body.records.find(record => record.hashes.sha256 === verifiedHash).verification, 'publisher');
  const local = filesA.body.records.find(record => record.hashes.sha256 === localHash);
  assert.equal(local.verification, 'unverified');
  assert.deepEqual(local.hashes, { sha256: localHash });
  assert.equal(filesA.body.records.find(record => record.hashes.sha256 === archiveHash).verification, 'recorded');
  for (const excluded of [secret, right, rightHash, '/fixture/', 'cachePath', 'artifactPathRelative']) {
    assert.equal(filesA.wire.includes(excluded), false);
  }
  const filesB = await get(`/downloads/${right}`, 'b');
  assert.equal(filesB.status, 200);
  assert.deepEqual(filesB.body.records.map(record => record.hashes.sha256), [rightHash]);
  assert.equal(filesB.body.incomplete, true);
  assert.equal((await get(`/downloads/${right}`, 'a')).status, 404);
  assert.equal((await get(`/downloads/${left}`, 'b')).status, 404);
  assert.equal((await get(`/artifacts/${leftHash}`, 'a')).status, 403);
  assert.equal((await get(`/artifacts/${leftHash}`, 'b')).status, 403);
  assert.equal((await get(`/artifacts/${leftHash}`, 'local')).status, 200);
});
