import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import os from 'node:os';
import { mkdtemp, mkdir, writeFile, rm, symlink, realpath, readFile, readdir, rename, link } from 'node:fs/promises';
import { createHash, randomUUID } from 'node:crypto';
import { createApp } from '../server/app.js';
import { createTokenStore } from '../auth/token.js';
import { inspectMrpack, MRPACK_INDEX } from '../imports/mrpack.mjs';
import { listEntries, readEntryBuffer } from '../imports/zip.mjs';
import { importMrpack } from '../imports/import.mjs';
import { artifactPath } from '../sources/cache.mjs';
import { installComponent } from '../components/install.mjs';
import { managedLoaderSpec, MANAGED_LOADER_MANIFEST } from '../runtime/managed-loader-spec.js';
import { buildClientPack, createClientPacks } from '../runtime/client-pack/service.js';
import { clientArchive, storedArchive } from '../runtime/client-pack/archive.js';
import { publicFile, matchFiles } from '../runtime/client-pack/modrinth.js';

const hash = (data, algorithm = 'sha256') => createHash(algorithm).update(data).digest('hex');
const game = '1.21.4';
const deps = { minecraft: game, forge: '54.0.1' };

async function setup(t, core = 'forge') {
  const dataDir = await realpath(await mkdtemp(path.join(os.tmpdir(), 'client-pack-')));
  t.after(() => rm(dataDir, { recursive: true, force: true }));
  const instanceId = randomUUID();
  const root = path.join(dataDir, 'instances', instanceId);
  await mkdir(root, { recursive: true });
  const instance = { id: instanceId, rootDir: root, name: 'PRIVATE-NAME', mcVersion: game, core,
    loaderVersion: core === 'forge' ? deps.forge : null };
  const ctx = { dataDir, instanceId, root, instance, signal: new AbortController().signal,
    services: { instances: { get: id => id === instanceId ? instance : null },
      coreReceipts: { getActive: () => ctx.receipt } },
    lookup: async () => assert.fail('unexpected metadata request') };
  return ctx;
}

function mod(n, client = 'optional', server = 'optional') {
  const project = 'Project' + n, version = 'Version' + n, filename = 'mod-' + n + '.jar';
  const url = 'https://cdn.modrinth.com/data/' + project + '/versions/' + version + '/' + filename;
  const bytes = Buffer.from('SYNTHETIC-SECRET-' + n);
  const hashes = { sha1: hash(bytes, 'sha1'), sha512: hash(bytes, 'sha512') };
  const size = bytes.length;
  return {
    bytes, candidate: { project, version, filename, ...hashes, size, installed: true },
    row: { path: 'mods/personal-' + n + '.jar', hashes, downloads: [url], fileSize: size, env: { client, server } },
    project: { id: project, project_type: 'mod', title: 'Example ' + n, status: 'approved',
      client_side: client, server_side: server, license: { id: 'MIT' } },
    version: { id: version, status: 'listed', project_id: project, game_versions: [game], loaders: ['forge'],
      files: [{ filename, url, size, hashes }], dependencies: [] },
  };
}

const lookup = (...items) => async (kind, ids) => items
  .map(item => kind === 'versions' ? item.version : item.project).filter(record => ids.includes(record.id));
const match = (...items) => matchFiles(items.map(item => item.candidate), game, 'forge', undefined, lookup(...items));

async function manual(ctx, item, name = 'PRIVATE.jar') {
  const dir = path.join(ctx.root, 'mods');
  await mkdir(dir, { recursive: true });
  const file = path.join(dir, name);
  await writeFile(file, item.bytes);
  return file;
}

test('references match renamed bytes only, ignore extras and do not replace or persist component records', async t => {
  const ctx = await setup(t);
  const a = mod(1), b = mod(2, 'required'), extra = mod(3, 'required'), server = mod(4, 'unsupported');
  const sourcePath = path.join(ctx.dataDir, 'installer.jar');
  await writeFile(sourcePath, a.bytes);
  await installComponent({ instanceRoot: ctx.root, kind: 'mod', sourcePath, fileName: 'a.jar', sha256: hash(a.bytes),
    component: { source: 'modrinth', project: { id: a.project.id },
      artifact: { url: a.row.downloads[0], upstream: { versionId: a.version.id } } } });
  const index = path.join(ctx.root, '.mc-components/index.json');
  const before = await readFile(index);
  ctx.lookup = lookup(a);
  assert.equal((await buildClientPack({ ...ctx, referenceVersions: [extra.version.id] })).preview.referenceMatches, 0);
  const local = await manual(ctx, b, 'private-MY-address.jar');
  await manual(ctx, server, 'secret-name.jar');
  const paths = await readdir(ctx.root, { recursive: true });
  const calls = [];
  ctx.lookup = async (kind, ids) => {
    calls.push([kind, [...ids]]);
    return lookup(server, extra, a, b)(kind, ids);
  };
  const ids = [extra.version.id, b.version.id, a.version.id, server.version.id];
  const prepare = createClientPacks(ctx);
  assert.equal((await prepare(ctx.instanceId, ctx.signal)).preview.code, 'SOURCE');
  assert.deepEqual(calls, []);
  const { preview, archive } = await prepare(ctx.instanceId, ctx.signal, ids);
  assert.deepEqual(calls, [['versions', ids], ['projects', ['Project1', 'Project2', 'Project4']]]);
  assert.equal(preview.referenceMatches, 2);
  assert.equal(preview.excluded, 1);
  assert.deepEqual(preview.mods.map(m => [m.project, m.client]), [['Project1', 'optional'], ['Project2', 'required']]);
  assert.deepEqual(archive, clientArchive(deps, (await match(a, b, server)).files).archive);
  assert.doesNotMatch(JSON.stringify(preview) + archive.toString(), /PRIVATE|secret|MY-address|Project3|Version3|personal-/i);
  assert.deepEqual((await prepare(ctx.instanceId, ctx.signal, [...ids].reverse())).archive, archive);
  assert.equal((await prepare(ctx.instanceId, ctx.signal)).preview.code, 'SOURCE');
  assert.deepEqual(await readFile(index), before);
  assert.deepEqual(await readFile(local), b.bytes);
  assert.deepEqual(await readdir(ctx.root, { recursive: true }), paths);
  await writeFile(local, a.bytes);
  calls.length = 0;
  const repeated = await prepare(ctx.instanceId, ctx.signal, ids);
  assert.equal(repeated.preview.code, 'DUPLICATE');
  assert.match(repeated.preview.message, /内容重复/);
  assert.deepEqual(calls, []);
});

test('changing local JAR names or the order of proposed versions keeps the verified player archive identical', async t => {
  const ctx = await setup(t);
  const first = mod(1, 'required'), second = mod(2);
  const file = await manual(ctx, first, 'zzz-private.jar');
  await manual(ctx, second, 'middle-private.jar');
  const before = await buildClientPack({ ...ctx, referenceVersions: ['Version2', 'Version1'], lookup: lookup(second, first) });
  await rename(file, path.join(ctx.root, 'mods', 'aaa-private.jar'));
  const after = await buildClientPack({ ...ctx, referenceVersions: ['Version1', 'Version2'], lookup: lookup(first, second) });
  assert.deepEqual(before.preview.mods.map(row => row.project), ['Project1', 'Project2']);
  assert.equal(before.preview.referenceMatches, 2);
  assert.deepEqual(before, after);
  assert.doesNotMatch(before.archive.toString(), /private/);
});

test('an unmatched or ambiguous reference fails the entire set, including hits in separate batches', async t => {
  const ctx = await setup(t);
  const a = mod(1), b = mod(2), also = mod(3);
  await manual(ctx, a, 'private-1.jar');
  await manual(ctx, b, 'private-2.jar');
  also.version.project_id = a.project.id;
  also.version.files[0].url = also.version.files[0].url.replace('Project3', 'Project1');
  also.version.files[0].hashes = a.row.hashes;
  const other = Array.from({ length: 38 }, (_, i) => ({ ...mod(4).version, id: 'Extra' + String(i).padStart(3, '0') }));
  const versions = [a.version, b.version, ...other, also.version];
  const calls = [];
  const prepare = createClientPacks({ ...ctx, lookup: async (kind, ids) => {
    calls.push([kind, ids.length]);
    return versions.filter(v => ids.includes(v.id));
  } });
  const fail = async (ids, code, message) => {
    const result = await prepare(ctx.instanceId, ctx.signal, ids);
    assert.equal(result.archive, undefined);
    assert.equal(result.preview.code, code);
    assert.match(result.preview.message, message);
    assert.doesNotMatch(JSON.stringify(result.preview), /private|SECRET|https:|Project1|Version1|\.jar/i);
  };
  await fail(versions.map(v => v.id), 'DUPLICATE', /多个公开文件/);
  assert.deepEqual(calls, [['versions', 40], ['versions', 1]]);
  const ids = ['Version1', 'Version2'];
  b.version.files.push({ ...b.version.files[0] });
  await fail(ids, 'DUPLICATE', /多个公开文件/);
  b.version.files.pop();
  for (const change of [{ size: b.bytes.length + 1 }, { hashes: { ...b.row.hashes, sha1: '1'.repeat(40) } },
    { hashes: { ...b.row.hashes, sha512: '1'.repeat(128) } }]) {
    const [file] = b.version.files;
    b.version.files[0] = { ...file, ...change };
    await fail(ids, 'SOURCE', /未匹配/);
    b.version.files[0] = file;
  }
  await fail(['Version1'], 'SOURCE', /未匹配/);
  await fail(['Version1', 'missing0'], 'METADATA', /公开版本/);
  assert.ok(calls.every(([kind]) => kind === 'versions'));
});

test('a byte match still requires the correct public source, compatibility, license and dependency closure', async t => {
  const ctx = await setup(t);
  const a = mod(1, 'required'), b = mod(2);
  await manual(ctx, a, 'a.jar');
  await manual(ctx, b, 'b.jar');
  const options = { ...ctx, referenceVersions: ['Version1', 'Version2'], lookup: lookup(a, b) };
  for (const [object, patch, code] of [
    [a.version, { loaders: ['fabric'] }, /METADATA/],
    [a.version, { game_versions: ['1.21.5'] }, /METADATA/],
    [a.version, { status: 'unlisted' }, /METADATA/],
    [a.version, { project_id: 'https://private.invalid' }, /SOURCE/],
    [a.version.files[0], { url: a.row.downloads[0] + '?secret' }, /SOURCE/],
    [a.version.files[0], { filename: 'private.jar' }, /SOURCE/],
    [a.version.files[0], { file_type: 'required-resource-pack' }, /LICENSE/],
    [a.project, { license: { id: 'ARR' } }, /LICENSE/],
    [a.project, { server_side: 'unsupported' }, /SIDE/],
    [a.version, { dependencies: [{ project_id: 'Project3', dependency_type: 'required' }] }, /DEPENDENCY/],
    [a.version, { dependencies: [{ project_id: 'Project2', dependency_type: 'incompatible' }] }, /CONFLICT/],
  ]) {
    const field = Object.keys(patch)[0], previous = object[field];
    Object.assign(object, patch);
    await assert.rejects(buildClientPack(options), code);
    object[field] = previous;
  }
  a.version.dependencies = [{ project_id: 'Project2', version_id: 'Version2', dependency_type: 'required' }];
  assert.deepEqual((await buildClientPack(options)).preview.mods.map(m => m.client), ['required', 'required']);
});

test('manual Fabric mods use the local descriptor and live project sides, including server-only exclusions', async t => {
  const ctx = await setup(t, 'fabric');
  ctx.instance.loaderVersion = '0.16.14';
  const item = mod(1);
  item.version.loaders = ['fabric'];
  const prepare = createClientPacks({ ...ctx, lookup: lookup(item) });
  const run = () => prepare(ctx.instanceId, ctx.signal, ['Version1']);
  const put = async environment => {
    const json = JSON.stringify({ schemaVersion: 1, id: 'example', version: '1', environment });
    item.bytes = storedArchive([['fabric.mod.json', Buffer.from(json)]]);
    Object.assign(item.version.files[0], { size: item.bytes.length,
      hashes: { sha512: hash(item.bytes, 'sha512'), sha1: hash(item.bytes, 'sha1') } });
    await manual(ctx, item);
  };
  await put('client');
  assert.equal((await run()).preview.code, 'SIDE');
  await put('server');
  const { preview } = await run();
  assert.equal(preview.referenceMatches, 1);
  assert.deepEqual(preview.mods, []);
  assert.equal(preview.exclusions[0].reason, 'fabric');
  item.project.client_side = 'required';
  assert.equal((await run()).preview.code, 'SIDE');
  await put('*');
  assert.equal((await run()).preview.mods[0].client, 'required');
});

test('client checks overlap independent feeds and keep the same manifest without reusing old results', async () => {
  const item = mod(1);
  const deferred = Promise.withResolvers();
  const calls = [];
  const slow = async (kind, ids, signal) => {
    calls.push(kind);
    assert.equal(signal.aborted, false);
    await deferred.promise;
    return lookup(item)(kind, ids);
  };
  const pending = matchFiles([item.candidate], game, 'forge', undefined, slow);
  try {
    assert.deepEqual(calls.sort(), ['projects', 'versions']);
  } finally {
    deferred.resolve();
  }
  const result = await pending;
  assert.deepEqual(result, await match(item));
  item.version.status = 'unlisted';
  await assert.rejects(matchFiles([item.candidate], game, 'forge', undefined, slow), /METADATA/);
  assert.equal(calls.length, 4);
});

test('failed metadata check cancels and drains its sibling before returning', async () => {
  const item = mod(1);
  let cleaned = false;
  const provider = async (kind, ids, signal) => {
    if (kind === 'projects') throw new Error('provider unavailable');
    await new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }));
    await new Promise(resolve => setImmediate(resolve));
    cleaned = true;
    throw signal.reason;
  };
  await assert.rejects(matchFiles([item.candidate], game, 'forge', undefined, provider), /NETWORK/);
  assert.equal(cleaned, true);
});

test('disconnect prevents new lookups and cancels both in-flight client feeds', async () => {
  const item = mod(1);
  const controller = new AbortController();
  let count = 0;
  const provider = async (kind, ids, signal) => {
    count++;
    await new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }));
    return lookup(item)(kind, ids);
  };
  const check = () => matchFiles([item.candidate], game, 'forge', controller.signal, provider);
  const pending = check();
  controller.abort();
  await assert.rejects(pending, /NETWORK/);
  assert.equal(count, 2);
  await assert.rejects(check(), /NETWORK/);
  assert.equal(count, 2);
});

test('plain servers produce a deterministic single-index package with no plugin, paths or private data', async t => {
  const ctx = await setup(t, 'paper');
  await mkdir(path.join(ctx.root, 'plugins'));
  await writeFile(path.join(ctx.root, 'plugins/private.jar'), 'SECRET');
  await writeFile(path.join(ctx.root, 'server.properties'), 'SECRET');
  const dest = path.join(ctx.dataDir, 'player.mrpack');
  for (const core of ['vanilla', 'paper', 'folia', 'purpur']) {
    ctx.instance.core = core;
    const { preview, archive } = await buildClientPack(ctx);
    assert.deepEqual(preview.dependencies, { minecraft: game });
    assert.deepEqual(archive, (await buildClientPack(ctx)).archive);
    assert.doesNotMatch(archive.toString(), /SECRET|private|PRIVATE|plugins|Users|\.jar/);
    assert.ok(!archive.includes(ctx.instanceId));
    await writeFile(dest, archive);
    assert.deepEqual((await inspectMrpack(dest)).blockers, []);
    const index = JSON.parse(await readEntryBuffer(dest, MRPACK_INDEX));
    assert.equal(index.versionId, preview.versionId);
    assert.deepEqual(index.files, []);
  }
});

test('Fabric uses the installed loader URL and revalidates the active receipt and launcher', async t => {
  const ctx = await setup(t, 'fabric');
  await assert.rejects(buildClientPack(ctx), /LOADER/);
  const launcher = path.join(ctx.root, 'server/server.jar');
  await mkdir(path.dirname(launcher));
  await writeFile(launcher, 'launcher');
  await assert.rejects(buildClientPack(ctx), /CORE/);
  ctx.receipt = { instanceCore: 'fabric', gameVersion: game, artifactSize: 8, artifactSha256: hash('launcher'),
    artifactPathRelative: 'server/server.jar',
    artifactSourceUrl: 'https://meta.fabricmc.net/v2/versions/loader/1.21.4/0.16.14/1.0.3/server/jar' };
  const { preview } = await buildClientPack(ctx);
  assert.equal(preview.configuredOnly, false);
  assert.equal(preview.dependencies['fabric-loader'], '0.16.14');
  ctx.instance.loaderVersion = '0.16.15';
  await assert.rejects(buildClientPack(ctx), /LOADER/);
  ctx.instance.loaderVersion = null;
  await writeFile(launcher, 'tampered');
  await assert.rejects(buildClientPack(ctx), /CORE/);
});

for (const [core, gameVersion] of [['forge', '26.3'], ['neoforge', '26.3'], ['forge', '1.20.1'], ['neoforge', '1.21.1']]) {
  test(core + ' ' + gameVersion + ' managed receipt identifies exact installer with no guessed latest version', async t => {
    const ctx = await setup(t, core);
    ctx.instance.mcVersion = gameVersion;
    ctx.instance.loaderVersion = null;
    const spec = managedLoaderSpec(core, gameVersion);
    const manifest = path.join(ctx.root, MANAGED_LOADER_MANIFEST);
    await mkdir(path.dirname(manifest), { recursive: true });
    await writeFile(manifest, '{}');
    ctx.receipt = { instanceCore: core, gameVersion, artifactSize: 2, artifactSha256: hash('{}'),
      artifactPathRelative: MANAGED_LOADER_MANIFEST, artifactSourceUrl: spec.installerUrl };
    assert.equal((await buildClientPack(ctx)).preview.dependencies[core], spec.build);
    ctx.instance.loaderVersion = 'latest';
    await assert.rejects(buildClientPack(ctx), /LOADER/);
    ctx.instance.loaderVersion = spec.build;
    assert.deepEqual((await buildClientPack(ctx)).preview.dependencies, { minecraft: gameVersion, [core]: spec.build });
    ctx.receipt.artifactSourceUrl += '?token=secret';
    await assert.rejects(buildClientPack(ctx), /LOADER/);
  });
}

test('public metadata checks side, loader, hashes, license and required, optional and incompatible edges', async () => {
  const a = mod(1, 'required'), b = mod(2), c = mod(3, 'unsupported'), d = mod(4);
  a.version.dependencies = [{ project_id: b.project.id, version_id: b.version.id, dependency_type: 'required' },
    { project_id: d.project.id, dependency_type: 'optional' }];
  const { files, excluded } = await match(a, b, c, d);
  assert.equal(excluded, 1);
  assert.deepEqual(files.map(f => f.env.client), ['required', 'required', 'optional']);
  await assert.rejects(match(a), /DEPENDENCY/);
  await assert.rejects(match(a, b, b), /DUPLICATE/);
  a.version.dependencies[0].version_id = 'Version9';
  await assert.rejects(match(a, b), /DEPENDENCY/);
  a.version.dependencies = [{ project_id: b.project.id, dependency_type: 'incompatible' }];
  await assert.rejects(match(a, b), /CONFLICT/);
  for (const [field, value, code] of [
    ['client_side', 'unknown', /SIDE/], ['server_side', 'unsupported', /SIDE/], ['status', 'private', /METADATA/],
    ['license', { id: 'LicenseRef-All-Rights-Reserved' }, /LICENSE/], ['monetization_status', 'monetized-only', /LICENSE/],
  ]) {
    const item = mod(5);
    item.project[field] = value;
    await assert.rejects(match(item), code);
  }
  b.version.loaders = ['neoforge'];
  await assert.rejects(match(b), /METADATA/);
  b.version.loaders = ['forge'];
  b.candidate.sha512 = 'e'.repeat(128);
  await assert.rejects(match(b), /HASH/);
});

test('no credentials, alternate host, query, traversal or noncanonical URL accepted', () => {
  const prefix = 'https://cdn.modrinth.com/data/Project1/versions/Version1/';
  for (const url of [prefix + 'a.jar?secret', prefix + 'b.jar#secret', prefix + '%2Ftest.jar',
    prefix + '%2e%2e.jar', prefix + 'a.zip', prefix.replace('cdn', 'a@cdn') + 'a.jar',
    prefix.replace('cdn', 'other') + 'a.jar', 'http://localhost/a.jar']) {
    assert.throws(() => publicFile(url), /SOURCE/);
  }
});

test('installed component matches public file and changes during lookup invalidate the entire result', async t => {
  const ctx = await setup(t);
  const item = mod(1);
  const sourcePath = path.join(ctx.dataDir, 'private.jar');
  await writeFile(sourcePath, item.bytes);
  await installComponent({ instanceRoot: ctx.root, kind: 'mod', sourcePath, fileName: 'private.jar', sha256: hash(item.bytes),
    component: { source: 'modrinth', project: { id: item.project.id },
      artifact: { url: item.row.downloads[0], upstream: { versionId: item.version.id } } } });
  ctx.lookup = lookup(item);
  const { preview, archive } = await buildClientPack(ctx);
  assert.equal(preview.mods.length, 1);
  const [publicMod] = preview.mods;
  assert.equal(publicMod.project, item.project.id);
  assert.equal(publicMod.version, item.version.id);
  assert.equal(publicMod.sha512, item.row.hashes.sha512);
  assert.equal(publicMod.size, item.row.fileSize);
  assert.doesNotMatch(JSON.stringify(publicMod), /private|personal|SECRET|https|\.jar/i);
  assert.doesNotMatch(archive.toString(), /SYNTHETIC|private|PRIVATE/);
  const changed = path.join(ctx.root, 'mods/private.jar');
  ctx.lookup = async (...args) => {
    if (args[0] === 'versions') await writeFile(changed, 'modified');
    return lookup(item)(...args);
  };
  await assert.rejects(buildClientPack(ctx), /CHANGED/);
  await assert.rejects(buildClientPack(ctx), /CHANGED/);
  assert.equal((await readFile(changed)).toString(), 'modified');
});

test('original import restores client-only and optional mods, detects changed or missing original', async t => {
  const ctx = await setup(t);
  const a = mod(1, 'required', 'unsupported'), b = mod(2);
  const dir = path.join(ctx.dataDir, 'imports');
  await mkdir(dir);
  const file = path.join(dir, 'pack.mrpack');
  await writeFile(file, clientArchive(deps, [a.row, b.row]).archive);
  const plan = await inspectMrpack(file);
  assert.deepEqual(plan.blockers, []);
  await rm(ctx.root, { recursive: true });
  await importMrpack({ plan, dataDir: ctx.dataDir, instanceId: ctx.instanceId, confirmed: true,
    downloadImpl: async () => assert.fail('server cannot install client-only files') });
  ctx.lookup = lookup(a, b);
  const { preview, archive } = await buildClientPack(ctx);
  assert.equal(preview.imported, true);
  assert.equal(preview.mods.length, 2);
  assert.doesNotMatch(archive.toString(), /personal-|PRIVATE/);
  const cached = artifactPath(path.join(ctx.dataDir, 'cache/artifacts'), plan.archive.sha256);
  await mkdir(path.dirname(cached), { recursive: true });
  await writeFile(cached, await readFile(file));
  await writeFile(file, 'other pack');
  assert.deepEqual((await buildClientPack(ctx)).archive, archive);
  await rm(cached);
  await assert.rejects(buildClientPack(ctx), /ORIGINAL/);
  await rm(file);
  await assert.rejects(buildClientPack(ctx), /ORIGINAL/);
});

test('unknown core, partial setup and replacement of the instance version cannot publish a stale pack', async t => {
  const ctx = await setup(t, 'quilt');
  await assert.rejects(buildClientPack(ctx), /LOADER/);
  ctx.instance.core = 'vanilla';
  ctx.instance.mcVersion = 'latest';
  await assert.rejects(buildClientPack(ctx), /VERSION/);
  ctx.instance.mcVersion = game;
  ctx.instance.state = 'installing';
  await assert.rejects(buildClientPack(ctx), /CHANGED/);
  ctx.instance.state = 'stopped';
  let reads = 0;
  ctx.services.instances.get = () => ++reads === 1 ? ctx.instance : { ...ctx.instance, mcVersion: '1.20.1' };
  await assert.rejects(buildClientPack(ctx), /CHANGED/);
});

test('network failures are sanitized and server-only descriptor conflicts block export', async () => {
  const item = mod(1);
  await assert.rejects(matchFiles([item.candidate], game, 'forge', undefined, async () => {
    throw new Error('SECRET from adapter');
  }), error => error.message === 'NETWORK');
  item.candidate.serverOnly = true;
  assert.deepEqual((await match(item)).files, []);
  item.project.client_side = 'required';
  await assert.rejects(match(item), /SIDE/);
});

test('verified installed server-only mod corrects a bad original label, without hiding client dependencies or mutations', async t => {
  const ctx = await setup(t);
  const client = mod(1, 'required', 'required');
  const server = mod(2, 'unsupported', 'required');
  server.row.env.client = 'required';
  const items = [client, server];
  const dir = path.join(ctx.dataDir, 'imports');
  await mkdir(dir);
  const file = path.join(dir, 'private-original.mrpack');
  await writeFile(file, clientArchive(deps, items.map(item => item.row)).archive);
  const plan = await inspectMrpack(file);
  assert.deepEqual(plan.blockers, []);
  await rm(ctx.root, { recursive: true });
  await importMrpack({ plan, dataDir: ctx.dataDir, instanceId: ctx.instanceId, confirmed: true,
    downloadImpl: async (url, { dest }) => writeFile(dest, items.find(item => item.row.downloads[0] === url).bytes) });
  const prepare = createClientPacks({ ...ctx, lookup: lookup(...items) });
  const run = () => prepare(ctx.instanceId, ctx.signal);
  const blocked = async (code, title) => {
    const result = await run();
    assert.equal(result.archive, undefined);
    assert.equal(result.preview.ready, false);
    assert.equal(result.preview.code, code);
    if (title) assert.ok(result.preview.message.includes(title), result.preview.message);
    assert.doesNotMatch(JSON.stringify(result.preview), /private|personal|SECRET|PRIVATE|\.jar|https:/);
  };

  const { archive, preview } = await run();
  assert.equal(preview.ready, true);
  assert.equal(preview.excluded, 1);
  assert.deepEqual(preview.exclusions, [{ title: 'Example 2', version: 'Version2', reason: 'modrinth', corrected: true }]);
  assert.deepEqual(preview.mods.map(m => m.title), ['Example 1']);
  assert.equal(preview.downloadBytes, client.bytes.length);
  assert.doesNotMatch(JSON.stringify(preview), /personal|private|SECRET|PRIVATE|\.jar|https:/);
  assert.doesNotMatch(archive.toString(), /Version2|Project2|Example 2|personal|private|SECRET|PRIVATE/);
  assert.deepEqual(await readFile(path.join(ctx.root, server.row.path)), server.bytes);
  for (const edge of [{ project_id: server.project.id }, { version_id: server.version.id }]) {
    client.version.dependencies = [{ ...edge, dependency_type: 'required' }];
    await blocked('DEPENDENCY', 'Example 1');
    assert.match((await run()).preview.message, /Example 2/);
  }
  client.version.dependencies = [];
  server.project.client_side = 'unknown';
  await blocked('SIDE', 'Example 2');
  server.project.client_side = 'unsupported';
  server.project.server_side = 'optional';
  await blocked('SIDE', 'Example 2');
  server.project.server_side = 'required';
  server.project.license.id = 'unknown';
  await blocked('LICENSE', 'Example 2');
  server.project.license.id = 'MIT';
  server.version.status = 'unlisted';
  await blocked('METADATA');
  server.version.status = 'listed';
  await writeFile(path.join(ctx.root, server.row.path), 'SYNTHETIC-SECRET-X');
  await blocked('HASH');
});

test('a wrong client requirement cannot override ambiguous sides, mismatched file identity, or missing installation', async () => {
  const original = mod(1, 'unsupported', 'required');
  Object.assign(original.candidate, { client: 'required', server: 'required' });
  for (const [patch, code] of [
    [{ installed: false }, /SIDE/], [{ server: 'optional' }, /SIDE/],
    [{ filename: 'wrong.jar' }, /SOURCE/], [{ sha1: '0'.repeat(40) }, /HASH/],
    [{ sha512: '0'.repeat(128) }, /HASH/], [{ size: 1 }, /HASH/],
  ]) {
    await assert.rejects(match({ ...original, candidate: { ...original.candidate, ...patch } }), code);
  }
  original.project.server_side = 'unsupported';
  await assert.rejects(match(original), /SIDE/);
  original.project.server_side = 'required';
  original.project.client_side = 'optional';
  original.candidate.serverOnly = true;
  await assert.rejects(match(original), /SIDE/);
  original.project.client_side = 'required';
  original.candidate.client = 'unsupported';
  await assert.rejects(match(original), /SIDE/);
});

test('ordinary exclusions retain their own reasons without an incorrect-pack warning', async () => {
  const a = mod(1, 'unsupported', 'required'), b = mod(2), c = mod(3);
  b.candidate.serverOnly = true;
  c.candidate.client = 'unsupported';
  const { exclusions, files } = await match(a, b, c);
  assert.deepEqual(files, []);
  assert.deepEqual(exclusions.map(item => item.reason), ['modrinth', 'fabric', 'pack']);
  assert.ok(exclusions.every(item => !item.corrected));
});

test('manual file, disabled component and symlink are handled without disclosing contents or contacting Modrinth', async t => {
  const ctx = await setup(t);
  const dir = path.join(ctx.root, 'mods');
  await mkdir(dir);
  await writeFile(path.join(dir, 'other.jar.disabled'), 'private');
  assert.deepEqual((await buildClientPack(ctx)).preview.mods, []);
  const unknown = path.join(dir, 'unknown.jar');
  await writeFile(unknown, 'secret');
  await assert.rejects(buildClientPack(ctx), /SOURCE/);
  await rm(unknown);
  await symlink(ctx.dataDir, path.join(dir, 'unsafe'));
  await assert.rejects(buildClientPack(ctx), /UNSAFE/);
});

test('references cannot reclassify a changed, missing, disabled or non-public component or imported file', async t => {
  const ctx = await setup(t);
  const a = mod(1), b = mod(2);
  const file = await manual(ctx, b, 'mod.jar');
  const index = path.join(ctx.root, '.mc-components/index.json');
  await mkdir(path.dirname(index));
  const entry = { enabled: true, source: 'modrinth', kind: 'mod', path: 'mods/mod.jar', size: a.bytes.length,
    sha256: hash(a.bytes), project: { id: 'Project1' }, artifact: { url: a.row.downloads[0], upstream: { versionId: 'Version1' } } };
  const run = () => buildClientPack({ ...ctx, referenceVersions: ['Version2'] });
  for (const [patch, code] of [[{}, /CHANGED/], [{ path: 'mods/missing.jar' }, /CHANGED/],
    [{ enabled: false, path: 'mods/MOD.jar.disabled' }, /CHANGED/], [{ source: 'custom' }, /SOURCE/]]) {
    await writeFile(index, JSON.stringify({ components: { test: { ...entry, ...patch } } }));
    await assert.rejects(run(), code);
  }
  await writeFile(index, 'null');
  await assert.rejects(run(), /CHANGED/);
  await rm(index);
  await assert.rejects(run(), /CHANGED/);
  await rm(path.dirname(index), { recursive: true });
  const source = { kind: 'zip' };
  const journal = path.join(ctx.root, '.mc-import.json');
  await writeFile(journal, JSON.stringify({ source, files: [{ path: entry.path, size: a.bytes.length, sha256: hash(a.bytes) }] }));
  await assert.rejects(run(), /CHANGED/);
  await rename(file, file + '.renamed.jar');
  await assert.rejects(run(), /CHANGED/);
  await rm(journal);
  await link(file + '.renamed.jar', file);
  await assert.rejects(run(), /UNSAFE/);
  await rm(file);
  await symlink(file + '.renamed.jar', file);
  await assert.rejects(run(), /UNSAFE/);
});

test('references cannot mask modified or missing imported optional mods or an absent original archive', async t => {
  const ctx = await setup(t);
  const a = mod(1), b = mod(2);
  const file = path.join(ctx.dataDir, 'imports', 'original.mrpack');
  await mkdir(path.dirname(file));
  await writeFile(file, clientArchive(deps, [a.row]).archive);
  const plan = await inspectMrpack(file);
  await rm(ctx.root, { recursive: true });
  await importMrpack({ plan, dataDir: ctx.dataDir, instanceId: ctx.instanceId, confirmed: true,
    includeOptional: new Set([a.row.path]),
    downloadImpl: async (url, { dest }) => writeFile(dest, a.bytes) });
  const original = path.join(ctx.root, a.row.path);
  await manual(ctx, b);
  const run = () => buildClientPack({ ...ctx, referenceVersions: ['Version1', 'Version2'], lookup: lookup(a, b) });
  assert.equal((await run()).preview.referenceMatches, 1);
  await writeFile(original, b.bytes);
  await assert.rejects(run(), /HASH|CHANGED/);
  await rm(original);
  await assert.rejects(run(), /CHANGED/);
  await rm(file);
  await assert.rejects(run(), /ORIGINAL/);
});

test('reference lookups share the normal concurrency guard, abort between batches, and recheck local state', async t => {
  const ctx = await setup(t);
  const a = mod(1);
  const file = await manual(ctx, a);
  const ids = ['Version1', ...Array.from({ length: 40 }, (_, i) => 'Extra' + String(i).padStart(3, '0'))];
  const controller = new AbortController(), started = Promise.withResolvers();
  let calls = 0;
  const prepare = createClientPacks({ ...ctx, lookup: async (kind, batch, signal) => {
    calls++;
    started.resolve();
    await new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }));
    throw new Error('PRIVATE');
  } });
  const pending = prepare(ctx.instanceId, controller.signal, ids);
  await started.promise;
  try {
    assert.equal((await prepare(ctx.instanceId, ctx.signal)).preview.code, 'BUSY');
    assert.equal((await prepare(ctx.instanceId, ctx.signal, ids)).preview.code, 'BUSY');
  } finally { controller.abort(); }
  const failed = await pending;
  assert.equal(failed.preview.code, 'NETWORK');
  assert.doesNotMatch(failed.preview.message, /PRIVATE/);
  assert.equal(calls, 1);
  assert.equal((await prepare(ctx.instanceId, ctx.signal)).preview.code, 'SOURCE');
  for (const change of [
    () => writeFile(file, a.bytes),
    () => manual(ctx, mod(2), 'new.jar'),
    () => writeFile(path.join(ctx.root, '.mc-import.json'), '{}'),
  ]) {
    await assert.rejects(buildClientPack({ ...ctx, referenceVersions: ['Version1'], lookup: async (kind, batch) => {
      if (kind === 'projects') await change();
      return lookup(a)(kind, batch);
    } }), /CHANGED/);
    await rm(path.join(ctx.root, 'mods/new.jar'), { force: true });
  }
});

test('three instances share the export ceiling and timeouts release reference slots without any second query', async t => {
  const ctx = await setup(t);
  const instances = new Map();
  for (let i = 0; i < 4; i++) {
    const id = randomUUID(), rootDir = path.join(ctx.dataDir, 'instances', id);
    instances.set(id, { ...ctx.instance, id, rootDir });
    await manual({ root: rootDir }, mod(1));
  }
  const ids = [...instances.keys()];
  const deadline = new AbortController();
  const entered = Promise.withResolvers();
  let reads = 0;
  const prepare = createClientPacks({ dataDir: ctx.dataDir, services: { instances },
    lookup: async (kind, batch, signal) => {
      if (++reads === 3) entered.resolve();
      await new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }));
      signal.throwIfAborted();
    } });
  const clock = t.mock.method(AbortSignal, 'timeout', () => deadline.signal);
  const blocked = ids.slice(0, 3).map(id => prepare(id, ctx.signal, ['Version1']));
  await entered.promise;
  try {
    assert.equal((await prepare(ids[3], ctx.signal)).preview.code, 'BUSY');
    assert.equal((await prepare(ids[3], ctx.signal, ['Version1'])).preview.code, 'BUSY');
    assert.deepEqual(clock.mock.calls.map(call => call.arguments), [[45_000], [45_000], [45_000]]);
  } finally {
    clock.mock.restore();
    deadline.abort();
  }
  for (const { preview } of await Promise.all(blocked)) assert.equal(preview.code, 'NETWORK');
  assert.equal(reads, 3);
  assert.equal((await prepare(ids[3], ctx.signal)).preview.code, 'SOURCE');
});

test('HTTP requires read and operate on this instance, rechecks authorization and rejects stale plans', async t => {
  const ctx = await setup(t, 'vanilla');
  const owner = '00'.repeat(32), viewer = '11'.repeat(32), other = '22'.repeat(32);
  const tokenStore = createTokenStore([{ token: owner, scopes: ['read', 'operate'], instanceIds: [ctx.instanceId] },
    { token: viewer, scopes: ['read'] }, { token: other, instanceIds: [randomUUID()] }]);
  const app = createApp({ config: { dataDir: ctx.dataDir, host: '127.0.0.1', port: 0, limits: { maxBodyBytes: 4096 } },
    services: ctx.services, tokenStore });
  await new Promise(resolve => app.server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => app.server.close(resolve)));
  const url = 'http://127.0.0.1:' + app.server.address().port + '/api/v1/instances/' + ctx.instanceId + '/client-pack';
  const get = (token, suffix = '', headers = {}) => fetch(url + suffix, { headers: { Authorization: 'Bearer ' + token, ...headers } });
  for (const suffix of ['', '/download']) {
    assert.equal((await fetch(url + suffix)).status, 401);
    assert.equal((await get(viewer, suffix)).status, 403);
    assert.equal((await get(other, suffix)).status, 403);
  }
  const plan = await (await get(owner)).json();
  assert.equal(plan.ready, true);
  const etag = '"' + plan.versionId + '"';
  const response = await get(owner, '/download', { 'If-Match': etag });
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('content-type'), 'application/zip');
  assert.equal(response.headers.get('cache-control'), 'no-store');
  assert.equal(response.headers.get('etag'), etag);
  assert.equal(response.headers.get('content-disposition'), 'attachment; filename="blockisle-' + ctx.instanceId + '.mrpack"');
  const archive = Buffer.from(await response.arrayBuffer());
  assert.equal(archive.length, Number(response.headers.get('content-length')));
  assert.equal(response.headers.get('x-blockisle-sha256'), hash(archive));
  const dest = path.join(ctx.dataDir, 'out.mrpack');
  await writeFile(dest, archive);
  assert.equal((await listEntries(dest)).entries.length, 1);
  ctx.instance.mcVersion = '1.20.1';
  assert.equal((await get(owner, '/download', { 'If-Match': etag })).status, 409);
  ctx.instance.core = 'fabric';
  assert.equal((await (await get(owner)).json()).code, 'LOADER');
  assert.equal((await get(owner, '/download')).status, 409);
  const verify = tokenStore.verify;
  let calls = 0;
  tokenStore.verify = header => ++calls === 1 ? verify(header) : null;
  assert.equal((await get(owner, '/download')).status, 401);
});
