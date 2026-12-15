import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import dns, { lookup } from 'node:dns/promises';
import { once } from 'node:events';
import { mkdtemp, open, readFile, readdir, rename, rm, utimes, writeFile } from 'node:fs/promises';
import { request } from 'node:http';
import https from 'node:https';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { SessionStore } from '../../../backend/auth/sessions.js';
import { ALL_SCOPES, generateToken } from '../../../backend/auth/token.js';
import { openDatabase } from '../../../backend/db/database.js';
import { JavaProvisioner } from '../../../backend/runtime/java-provisioner.js';
import { OperationService } from '../../../backend/runtime/operations.js';
import { createApp } from '../../../backend/server/app.js';
import { EventBus } from '../../../backend/server/events.js';
import { artifactPath, removeCached, storeArtifact } from '../../../backend/sources/cache.mjs';
import { TransferCenter } from '../../../backend/sources/transfer-center.mjs';
import { checkpointLibrary, readLibrarySelection } from '../../../backend/sources/transfer-checkpoint.mjs';
import { transferKey } from '../../../backend/sources/transfer-store.mjs';
import { waitFor } from '../transfer-fixture.mjs';

const data = Buffer.alloc(8 * 1024 * 1024 + 1, 'verified-test-fixture');
const hash = name => createHash(name).update(data).digest('hex');
const sha256 = hash('sha256');
const sha1 = hash('sha1');
const prefix = 128 * 1024;
const version = '21.0.13.1+2-LTS';
const gameVersion = '1.21.4';
const picks = {
  java: { major: 21, architecture: 'arm64' },
  mojang: { source: 'mojang', gameVersion, build: gameVersion },
  paper: { source: 'paper', gameVersion, build: '232' },
  folia: { source: 'folia', gameVersion, build: '6' },
};
const parts = '/transfers/partials';
const privateData = /https?:|signed-|private-|\.jar|\.gz|\/Users|fingerprint-secret/;
const confirm = ({ fingerprint }) => ({ confirm: true, fingerprint });
let tls;

before(async () => {
  const dir = await mkdtemp(join(tmpdir(), 'blockisle-resume-tls-'));
  try {
    await writeFile(join(dir, 'test.cnf'), '[req]\ndistinguished_name=dn\nprompt=no\nx509_extensions=ext\n[dn]\nCN=localhost\n[ext]\nsubjectAltName=DNS:localhost\n');
    execFileSync('/usr/bin/openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-sha256', '-days', '1',
      '-config', 'test.cnf', '-keyout', 'test.key', '-out', 'test.crt'], { cwd: dir, stdio: 'pipe' });
    tls = { key: await readFile(join(dir, 'test.key')), cert: await readFile(join(dir, 'test.crt')) };
  } finally { await rm(dir, { recursive: true, force: true }); }
});
after(() => { tls = null; });

async function listen(server) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return server.address().port;
}

async function fixture(t, source = 'mojang', extra = []) {
  const root = await mkdtemp(join(tmpdir(), 'blockisle-resume-'));
  const db = openDatabase(':memory:', fileURLToPath(new URL('../../../backend/db/migrations/', import.meta.url)));
  const admin = generateToken();
  const tokenStore = new SessionStore({ db, staticToken: admin });
  const bus = new EventBus();
  const services = {};
  const errors = [];
  const cache = join(root, 'cache', 'artifacts');
  // Distinguish every target by both hash and size, with a single backing
  // buffer. The same loopback origin serves interleaved official lookups.
  const bytes = extra.length ? Buffer.concat([Buffer.alloc(extra.length, 1), data]) : data;
  const assets = [picks[source], ...extra].map((input, i) => {
    const payload = bytes.subarray(extra.length - i);
    return { input, payload, size: payload.length, name: 'private-fixture.tar.gz',
      version: input.major ? version.replace(/^21/, String(input.major)) : version,
      sha256: i ? createHash('sha256').update(payload).digest('hex') : sha256,
      sha1: i ? createHash('sha1').update(payload).digest('hex') : sha1 };
  });
  const [settings] = assets;
  settings.stall = true;
  const files = [];
  const metadata = [];
  const lookups = [];
  const installs = [];
  const isJava = source === 'java';
  const kind = isJava ? 'runtime.library.install' : 'core.library.download';
  const upstream = https.createServer(tls, async (req, res) => {
    const host = req.headers.host;
    const path = req.url;
    const major = Number(path.match(/(?:assets\/latest\/|temurin)(\d+)/)?.[1]);
    const project = host.startsWith('fill') ? (path.includes('/folia') ? 'folia' : 'paper') : 'mojang';
    const asset = assets.find(a => major ? a.input.major === major : a.input.source === project);
    if (!asset) return res.writeHead(404).end();
    const { name, version, sha256, sha1, size, payload } = asset;
    const release = 'jdk-' + version.replace(/-LTS$/, '');
    const url = 'https://github.com/adoptium/temurin' + major + '-binaries/releases/download/' + encodeURIComponent(release) + '/' + name;
    if (host === 'piston-data.mojang.com' || host === 'fill-data.papermc.io' ||
        (host === 'github.com' && path.endsWith('.tar.gz'))) {
      const { range } = req.headers;
      const match = !settings.ignoreRange && range?.match(/^bytes=(\d+)-(\d+)$/);
      const start = match ? Number(match[1]) : 0;
      const end = match ? Number(match[2]) + 1 : payload.length;
      files.push({ range, start, end, tag: req.headers['if-range'] });
      res.writeHead(match ? 206 : 200, { 'content-length': end - start, etag: '"signed-tag"',
        ...(match && { 'content-range': 'bytes ' + start + '-' + (end - 1) + '/' + payload.length }) });
      if (settings.stall) res.write(payload.subarray(start, start + prefix));
      else res.end(payload.subarray(start, end));
      return;
    }
    metadata.push(host);
    lookups.push(path);
    await settings.beforeMetadata?.(asset, path);
    if (host === 'api.adoptium.net') {
      res.end(JSON.stringify([{ release_name: release, vendor: 'eclipse', version: { major, openjdk_version: version },
        binary: { os: 'mac', architecture: 'aarch64', image_type: 'jdk', jvm_impl: 'hotspot', project: 'jdk', heap_size: 'normal',
          package: { name, checksum: sha256, size, link: url, checksum_link: url + '.sha256.txt' } } }]));
    } else if (host === 'github.com') {
      res.end((asset.sidecar ?? sha256) + '  ' + name + '\n');
    } else if (host === 'launchermeta.mojang.com') {
      res.end(JSON.stringify({ versions: [{ id: gameVersion, url: 'https://piston-meta.mojang.com/manifest' }] }));
    } else if (host === 'piston-meta.mojang.com') {
      res.end(JSON.stringify({ id: settings.game ?? gameVersion, downloads: { server: { size, sha1,
        url: settings.url ?? 'https://piston-data.mojang.com/v1/objects/' + sha1 + '/server.jar' } } }));
    } else if (host === 'fill.papermc.io') {
      res.end(JSON.stringify(path.endsWith('/builds')
        ? [{ id: Number(asset.input.build), downloads: { 'server:default': {
          name: 'private-server.jar', url: 'https://fill-data.papermc.io/' + project + '.jar', size, checksums: { sha256 } } } }]
        : { versions: { '1.21': [gameVersion, '1.21.3', '1.21.2'] } }));
    } else res.writeHead(404).end();
  });
  const port = await listen(upstream);
  // Route only the final socket to loopback. Production sessions, providers,
  // source checks, TLS, checkpoint writes, queues and content checks are real.
  const mockDns = t.mock.method(dns, 'lookup', async () => [{ address: '93.184.216.34', family: 4 }]);
  syncBuiltinESMExports();
  assert.equal(lookup, mockDns);
  const nativeRequest = https.request;
  t.mock.method(https, 'request', (options, callback) => nativeRequest({ ...options, lookup: undefined,
    hostname: '127.0.0.1', port, servername: 'localhost', ca: [tls.cert], rejectUnauthorized: true }, callback));
  const { server } = createApp({ services, tokenStore, bus,
    config: { dataDir: root, limits: { maxBodyBytes: 4096, authFailuresPerMinute: 100 } },
    logger: { error: (...args) => errors.push(args) } });
  const appPort = await listen(server);
  t.after(async () => {
    settings.release?.();
    await Promise.all(services.operations.beginShutdown().map(op => op.done));
    for (const handle of [server, upstream]) {
      handle.closeAllConnections();
      await new Promise(resolve => handle.close(resolve));
    }
    mockDns.mock.restore();
    syncBuiltinESMExports();
    db.close();
    for (const asset of assets) await removeCached(cache, asset.sha256);
    await rm(root, { recursive: true, force: true });
    assert.deepEqual(errors, []);
  });

  async function restart() {
    const transfers = new TransferCenter(root);
    await transfers.initialize();
    const operations = new OperationService({ db, bus, transfers });
    services.operations = operations;
    // No JVM or actual installation. Verify exactly what reaches the installer.
    services.javaProvisioner = new JavaProvisioner({ operations, platform: 'darwin', architecture: 'arm64',
      javaService: { runtimes: { list: () => [] } },
      javaInstaller: { root: join(root, 'runtimes'), async install(input, context) {
        assert.equal(input.expectedArch, 'arm64');
        const asset = assets.find(a => a.input.major === input.expectedMajor);
        assert.ok(asset);
        assert.equal(input.sha256, asset.sha256);
        assert.deepEqual(await readFile(input.archivePath), asset.payload);
        context.beginCommit();
        installs.push(input.sha256);
        return { id: 'managed-synthetic' };
      } } });
    return transfers;
  }
  function pair(scopes = ALL_SCOPES, instanceIds = null) {
    return tokenStore.redeem(tokenStore.createPairingCode({ scopes, instanceIds }));
  }
  async function call(path, body, token = admin, method = body === undefined ? 'GET' : 'POST') {
    const req = request({ host: '127.0.0.1', port: appPort, path: '/api/v1' + path, method,
      headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' } });
    const response = once(req, 'response');
    req.end(body === undefined ? undefined : JSON.stringify(body));
    const [res] = await response;
    let text = '';
    for await (const chunk of res) text += chunk;
    if (path.startsWith(parts)) {
      assert.equal(res.headers['cache-control'], 'no-store');
      assert.doesNotMatch(text, privateData);
    }
    return { status: res.statusCode, ...JSON.parse(text) };
  }
  // Create each checkpoint through its normal API and shutdown path. No
  // fabricated keys or direct writes to the store, even in the six-file case.
  let old;
  for (const { input } of assets) {
    const first = await restart();
    if (first.parallelism !== 1) await first.configure({ parallelism: 1 });
    const endpoint = input.major ? '/runtimes/library' : '/sources/core-library';
    const { plan } = await call(endpoint + '/plan', input);
    const submitted = await call(endpoint, { ...input, confirm: true,
      ...(input.major ? { expectedSha256: plan.sha256 } : { expectedKey: plan.key }) });
    assert.equal(submitted.status, 202, JSON.stringify(submitted.error));
    const original = services.operations.runs.get(submitted.operation.id);
    await waitFor(() => first.list()[0]?.bytes === prefix || original.settled);
    assert.equal(first.list()[0]?.bytes, prefix, JSON.stringify(original.error));
    services.operations.beginShutdown();
    await original.done;
    assert.equal(original.state, 'cancelled');
    old ??= (await first.listPartials()).items[0];
  }
  const center = await restart();
  const { items } = await call(parts);
  assert.equal(items.length, assets.length);
  for (const asset of assets) {
    asset.item = items.find(row => row.total === asset.size);
    assert.equal(asset.item.bytes, prefix);
  }
  const { item } = settings;
  assert.equal(item.resumeKind, isJava ? 'java' : 'core');
  assert.equal(item.kind, kind);
  assert.equal(item.bytes, prefix);
  assert.notEqual(old.id, item.id);
  const names = await readdir(center.store.root);
  const json = join(center.store.root, names.find(n => n.endsWith('.json') && n !== 'preferences.json'));
  const key = names.find(n => n.endsWith('.part')).slice(0, -5);
  const part = join(center.store.root, key + '.part');
  assert.doesNotMatch(await readFile(json, 'utf8'), /https|private-|\.jar|\.gz|github|actor|instanceId|sessionId/);
  assert.equal(files.length, assets.length);
  assert.equal(services.operations.runs.size, 0);
  files.length = metadata.length = 0;
  settings.stall = false;
  const path = parts + '/' + item.id;
  const review = token => call(path + '/plan', {}, token);
  const submit = (plan, token) => call(path + '/resume', confirm(plan), token);
  const pauseLookup = () => {
    const gate = Promise.withResolvers();
    const entered = Promise.withResolvers();
    settings.release = gate.resolve;
    settings.beforeMetadata = () => { entered.resolve(); return gate.promise; };
    return entered.promise;
  };
  return { services, tokenStore, pair, call, settings, assets, installs, files, metadata, lookups, item, old, center, cache, json,
    part, key, path, review, submit, pauseLookup, restart };
}

for (const source of ['mojang', 'java']) {
  test(source + ': extension invalidates the old review, a new one resumes the exact checkpoint after three days', async t => {
    const f = await fixture(t, source);
    const { plan: old } = await f.review();
    const { expiresAtMs } = await f.center.extendPartial(f.item.id, () => {});
    assert.equal((await f.submit(old)).status, 409);
    assert.equal((await f.review()).status, 409);
    assert.deepEqual(f.files, []);
    const later = f.item.lastWriteMs + 3 * 24 * 3600_000;
    t.mock.method(Date, 'now', () => later);
    const next = await f.restart();
    const { items: [row] } = await next.listPartials();
    assert.deepEqual(row, { ...f.item, id: row.id, extended: true, expiresAtMs });
    const { items: [listed] } = await f.call(parts);
    assert.equal(listed.id, row.id);
    assert.equal(listed.expiresAtMs, expiresAtMs);
    const path = parts + '/' + row.id;
    const { plan } = await f.call(path + '/plan', {});
    assert.deepEqual(plan, { ...old, id: row.id, expiresAtMs, fingerprint: plan.fingerprint });
    assert.deepEqual(f.files, []);
    const result = await f.call(path + '/resume', confirm(plan));
    assert.equal(result.status, 202, JSON.stringify(result.error));
    const op = f.services.operations.runs.get(result.operation.id);
    await op.done;
    assert.equal(op.state, 'succeeded', JSON.stringify(op.error));
    assert.deepEqual(f.files, [{ range: 'bytes=' + prefix + '-' + (data.length - 1), tag: '"signed-tag"', start: prefix, end: data.length }]);
    assert.equal(next.list()[0].resumedBytes, prefix);
    if (source === 'mojang') assert.deepEqual(await readFile(artifactPath(f.cache, sha256)), data);
    else assert.deepEqual(f.installs, [sha256]);
    assert.deepEqual((await f.call(parts)).items, []);
  });
}

for (const source of Object.keys(picks)) {
  test(source + ': interrupt a real library operation, restart, review twice and commit exactly one resumed artifact', async t => {
    const f = await fixture(t, source);
    const { old, item, review, call, submit, services, center, files, metadata, installs } = f;
    assert.equal((await call(parts + '/' + old.id + '/plan', {})).status, 409);
    assert.equal(metadata.length, 0);
    const { status, plan } = await review();
    assert.equal(status, 200);
    const kind = item.resumeKind;
    assert.match(plan.fingerprint, /^[a-f0-9]{64}$/);
    assert.deepEqual(plan, { id: item.id, bytes: prefix, total: data.length, expiresAtMs: item.expiresAtMs,
      fingerprint: plan.fingerprint, kind, algorithm: source === 'mojang' ? 'sha1' : 'sha256',
      digest: source === 'mojang' ? sha1 : sha256, [kind]: kind === 'core' ? picks[source] : { ...picks.java, version } });
    assert.equal(files.length, 0);
    assert.equal(services.operations.runs.size, 0);
    assert.ok(metadata.length >= 2);
    const second = await review();
    assert.notEqual(second.plan.fingerprint, plan.fingerprint);
    metadata.length = 0;
    const result = await submit(plan);
    assert.equal(result.status, 202, JSON.stringify(result.error));
    const op = services.operations.runs.get(result.operation.id);
    await op.done;
    assert.equal(op.state, 'succeeded', JSON.stringify(op.error));
    assert.equal(op.kind, item.kind);
    assert.equal(op.instanceId, null);
    assert.ok(metadata.length >= 2);
    assert.equal(services.operations.runs.size, 1);
    assert.deepEqual(files, [{ range: 'bytes=' + prefix + '-' + (data.length - 1), tag: '"signed-tag"', start: prefix, end: data.length }]);
    assert.equal(center.list()[0].resumedBytes, prefix);
    if (kind === 'core') {
      assert.deepEqual(await readFile(artifactPath(f.cache, sha256)), data);
      assert.deepEqual(op.result, { sha256 });
    } else assert.deepEqual(installs, [sha256]);
    assert.deepEqual((await call(parts)).items, []);
    assert.equal((await submit(plan)).status, 409);
    assert.equal((await submit(second.plan)).status, 409);
    assert.equal(files.length, 1);
    if (source === 'folia') {
      // Cold library plan + start, two reviews after restart, then submission.
      // Neither an unrelated version sweep nor a cached plan is acceptable.
      const project = '/v3/projects/folia';
      assert.deepEqual(f.lookups, Array(5).fill([project, project + '/versions/1.21.4/builds']).flat());
    }
  });
}

async function batch(t, count = 6) {
  const targets = [picks.java, picks.paper, { ...picks.java, major: 17 }, picks.folia, { ...picks.java, major: 25 }];
  const f = await fixture(t, 'mojang', targets.slice(0, count - 1));
  const session = f.pair();
  const path = i => parts + '/' + f.assets[i].item.id;
  const review = (i, token = session.token) => f.call(path(i) + '/plan', {}, token);
  const submit = (i, plan, token = session.token) => f.call(path(i) + '/resume', confirm(plan), token);
  const admit = async (i, plan) => {
    const result = await submit(i, plan);
    assert.equal(result.status, 202, JSON.stringify(result.error));
    const op = f.services.operations.runs.get(result.operation.id);
    assert.equal(op.kind, f.assets[i].item.kind);
    assert.equal(op.instanceId, null);
    return op;
  };
  return { ...f, session, path, review, submit, admit };
}

test('six mixed library checkpoints: two reviews at a time, separate consent and exactly one range per file', async t => {
  const f = await batch(t);
  const { assets, files, metadata, services } = f;
  const entered = f.pauseLookup();
  const first = [f.review(0), f.review(1)];
  await entered;
  await waitFor(() => metadata.length === 2);
  assert.equal((await f.review(0)).status, 409);
  assert.equal((await f.review(2)).status, 429);
  assert.equal(metadata.length, 2);
  f.settings.release();
  const results = await Promise.all(first);
  for (const i of [2, 4]) results.push(...await Promise.all([f.review(i), f.review(i + 1)]));
  const plans = results.map(({ status, plan }, i) => {
    const { input, item, version, sha1, sha256 } = assets[i];
    assert.equal(status, 200);
    assert.equal(plan.id, item.id);
    assert.equal(plan.total, item.total);
    assert.equal(plan.bytes, prefix);
    assert.equal(plan.kind, item.resumeKind);
    assert.deepEqual(plan[plan.kind], input.major ? { ...input, version } : input);
    assert.equal(plan.digest, input.source === 'mojang' ? sha1 : sha256);
    return plan;
  });
  assert.equal(new Set(plans.map(p => p.fingerprint)).size, 6);
  assert.equal((await f.submit(0, plans[2])).status, 409);
  assert.equal((await f.submit(1, plans[1], f.pair().token)).status, 409);
  assert.equal(metadata.length, 12);
  assert.equal(files.length + services.operations.runs.size, 0);
  for (const [i, plan] of plans.entries()) {
    const op = await f.admit(i, plan);
    await op.done;
    assert.equal(op.state, 'succeeded', JSON.stringify(op.error));
    assert.equal((await f.submit(i, plan)).status, 409);
    assert.equal(metadata.length, 12 + 2 * (i + 1));
    assert.equal(files.length, i + 1);
    assert.deepEqual(files[i], { range: 'bytes=' + prefix + '-' + (plan.total - 1),
      start: prefix, end: plan.total, tag: '"signed-tag"' });
    assert.equal(f.center.list().find(row => row.id === op.id).resumedBytes, prefix);
    if (plan.kind === 'core') assert.deepEqual(op.result, { sha256: assets[i].sha256 });
  }
  assert.deepEqual(f.installs, assets.filter(a => a.input.major).map(a => a.sha256));
  assert.equal(services.operations.runs.size, 6);
  assert.deepEqual((await f.call(parts)).items, []);
  assert.deepEqual(await readdir(f.center.store.root), ['preferences.json']);
  t.diagnostic('6 interrupted assets, 12 review GETs, 12 fresh confirmation GETs, 6 ranges, 3 Java installs, 3 cores');
});

test('changed and unverifiable neighbors do not consume other receipts or start replacement downloads', async t => {
  const f = await batch(t);
  const plans = [];
  for (let i = 0; i < 6; i++) plans.push((await f.review(i)).plan);
  assert.equal((await f.call(f.path(0), undefined, f.session.token, 'DELETE')).status, 200);
  f.assets[2].sha256 = '0'.repeat(64);
  f.assets[3].sidecar = 'f'.repeat(64);
  const states = [];
  for (const [i, plan] of plans.entries()) {
    const { status, operation } = await f.submit(i, plan);
    states.push(status);
    if (operation) {
      const op = f.services.operations.runs.get(operation.id);
      await op.done;
      assert.equal(op.state, 'succeeded');
    }
  }
  assert.deepEqual(states, [409, 202, 409, 502, 202, 202]);
  assert.equal(f.metadata.length, 12 + 5 * 2);
  assert.deepEqual(f.files.map(file => file.end), [1, 4, 5].map(i => plans[i].total));
  assert.deepEqual((await f.call(parts)).items.map(row => row.id).sort(), [plans[2].id, plans[3].id].sort());
  assert.equal(f.services.operations.runs.size, 3);
});

test('one queued transfer per library holds its own lease; known busy siblings do not trigger official lookups', async t => {
  const f = await batch(t, 4);
  const plans = [];
  for (let i = 0; i < 4; i++) plans.push((await f.review(i)).plan);
  const signal = new AbortController().signal;
  await f.center.acquire(signal);
  await f.center.acquire(signal);
  const admitted = [];
  try {
    for (const i of [0, 1]) admitted.push(await f.admit(i, plans[i]));
    await waitFor(() => f.center.list().filter(item => item.state === 'queued').length === 2);
    assert.deepEqual((await f.call(parts)).items.map(row => row.id).sort(), [plans[2].id, plans[3].id].sort());
    for (const i of [0, 1]) {
      assert.equal((await f.call(f.path(i), undefined, f.session.token, 'DELETE')).status, 409);
      assert.equal((await f.review(i)).status, 409);
      assert.equal((await f.submit(i, plans[i])).status, 409);
      const result = await f.submit(i + 2, plans[i + 2]);
      assert.equal(result.status, 409);
      assert.equal(result.error.code, i ? 'JAVA_PROVISION_BUSY' : 'CORE_LIBRARY_BUSY');
    }
    assert.equal(f.metadata.length, 8 + 4);
    assert.equal(f.files.length, 0);
    assert.equal(f.services.operations.runs.size, 2);
    assert.equal((await f.review(2)).status, 200);
    f.services.operations.cancel(admitted[0].id);
    await admitted[0].done;
    assert.equal(admitted[0].state, 'cancelled');
    assert.equal((await f.call(parts)).items.some(item => item.id === plans[0].id), true);
    assert.equal((await f.call(f.path(1), undefined, f.session.token, 'DELETE')).status, 409);
  } finally {
    f.center.release();
    f.center.release();
  }
  await admitted[1].done;
  assert.equal(admitted[1].state, 'succeeded');
  for (const i of [2, 3]) {
    const op = await f.admit(i, plans[i]);
    await op.done;
    assert.equal(op.state, 'succeeded');
  }
  assert.deepEqual(f.files.map(file => file.end), plans.slice(1).map(p => p.total));
  assert.deepEqual((await f.call(parts)).items, [f.assets[0].item]);
});

test('revoking a batch session during the next confirmation rejects pending items, leaving the accepted operation alone', async t => {
  const f = await batch(t, 3);
  const plans = [];
  for (let i = 0; i < 3; i++) plans.push((await f.review(i)).plan);
  const signal = new AbortController().signal;
  await f.center.acquire(signal);
  await f.center.acquire(signal);
  let accepted;
  try {
    accepted = await f.admit(0, plans[0]);
    const entered = f.pauseLookup();
    const pending = f.submit(1, plans[1]);
    await entered;
    f.tokenStore.revoke(f.session.sessionId);
    f.settings.release();
    assert.equal((await pending).status, 401);
    const count = f.metadata.length;
    assert.equal((await f.submit(2, plans[2])).status, 401);
    assert.equal((await f.submit(1, plans[1], f.pair().token)).status, 409);
    assert.equal(f.metadata.length, count);
    assert.equal(f.services.operations.runs.size, 1);
    assert.equal(f.files.length, 0);
  } finally {
    f.center.release();
    f.center.release();
  }
  await accepted.done;
  assert.equal(accepted.state, 'succeeded');
  assert.equal(f.files.length, 1);
  assert.deepEqual((await f.call(parts)).items.map(item => item.id).sort(), plans.slice(1).map(p => p.id).sort());
});

test('requests require all global scopes, a canonical path, an empty review and session-bound explicit consent', async t => {
  const f = await fixture(t);
  const { call, review, submit, path, files, metadata, item, services, pair } = f;
  const fake = { fingerprint: 'a'.repeat(64) };
  for (const session of [pair(ALL_SCOPES, []), pair(ALL_SCOPES, ['one']),
    ...ALL_SCOPES.map(skip => pair(ALL_SCOPES.filter(scope => scope !== skip)))]) {
    assert.equal((await review(session.token)).status, 403);
    assert.equal((await submit(fake, session.token)).status, 403);
  }
  assert.equal((await review('not-authenticated')).status, 401);
  for (const bad of [path + '/plan?origin=other', path + '/plan/', parts + '/' + item.id.toUpperCase() + '/plan']) {
    assert.equal((await call(bad, {})).status, 400);
  }
  for (const body of [[], null, { source: 'mojang' }, { url: 'https://private-example' }]) {
    assert.equal((await call(path + '/plan', body)).status, 400);
  }
  assert.equal((await call(path + '/plan', undefined, undefined, 'POST')).status, 400);
  for (const body of [{}, fake, { ...fake, confirm: 1 }, { ...confirm(fake), source: 'paper' },
    { confirm: true, fingerprint: [fake.fingerprint] }]) {
    assert.equal((await call(path + '/resume', body)).status, 400);
  }
  assert.equal((await submit(fake)).status, 409);
  assert.equal(metadata.length, 0);
  const { plan } = await review(pair().token);
  metadata.length = 0;
  assert.equal((await submit(plan)).status, 409);
  const original = services.operations.transfers;
  services.operations.transfers = { available: true, listPartials: () => original.listPartials(), removePartial() {} };
  assert.equal((await call(parts)).items[0].resumeKind, undefined);
  assert.equal((await review()).status, 404);
  assert.equal((await submit(fake)).status, 404);
  services.operations.transfers = original;
  assert.equal(metadata.length + files.length + services.operations.runs.size, 0);
});

test('only normalized global choices survive the checkpoint; no generic or instance replay', () => {
  const key = '1'.repeat(64);
  const java = { kind: 'runtime.library.install', instanceId: null };
  const core = { kind: 'core.library.download', instanceId: null };
  const choice = { ...picks.java, version };
  for (const kind of ['runtime.provision', 'import.commit', 'components.upgrade', 'core.install', 'core.installer.install', 'custom']) {
    for (const input of [choice, picks.mojang]) assert.equal(checkpointLibrary(key, { kind, instanceId: null }, input), undefined);
  }
  for (const input of [choice, picks.mojang]) {
    for (const kind of [java.kind, core.kind]) assert.equal(checkpointLibrary(key, { kind, instanceId: 'private' }, input), undefined);
  }
  for (const bad of [{ version: '21+2/secret' }, { major: 17 }, { version: '21+2\n' }, { architecture: 'amd64' }]) {
    assert.equal(checkpointLibrary(key, java, { ...choice, ...bad }), undefined);
  }
  for (const bad of [{ source: 'custom' }, { gameVersion: 'latest' }, { build: '1.21.5' }, { build: ['1.21.4'] }]) {
    assert.equal(checkpointLibrary(key, core, { ...picks.mojang, ...bad }), undefined);
  }
  for (const input of [choice, { major: 8, architecture: 'arm64', version: '1.8.0_492-b09' }]) {
    const library = checkpointLibrary(key, java, { ...input, url: 'private' });
    assert.deepEqual(readLibrarySelection(key, { ...java, library }), input);
    assert.equal(readLibrarySelection(key, { ...java, library: { ...library, token: 'private' } }), null);
    assert.equal(readLibrarySelection('2'.repeat(64), { ...java, library }), null);
  }
});

test('old, malformed, and copied hints never authorize file requests, even with a reconstructed binding', async t => {
  const f = await fixture(t);
  const { json, part, call, metadata, files, center } = f;
  const saved = JSON.parse(await readFile(json));
  const update = async record => {
    await writeFile(json, JSON.stringify(record));
    const [row] = (await call(parts)).items;
    assert.equal(row.resumeKind, undefined);
    assert.equal((await call(parts + '/' + row.id + '/plan', {})).status, 409);
  };
  await update({ ...saved, library: undefined });
  await update({ ...saved, kind: 'core.install' });
  await update({ ...saved, library: { ...saved.library, build: 'other' } });
  await update({ ...saved, library: { ...saved.library, source: 'private-custom' } });
  await update({ ...saved, library: { ...saved.library, url: 'https://private-example' } });
  assert.equal(metadata.length, 0);
  // An attacker may know the public selection and file name. Even a
  // well-formed regenerated hint cannot transfer an instance's authority.
  const url = 'https://piston-data.mojang.com/v1/objects/' + sha1 + '/server.jar';
  const foreign = transferKey(url, data.length, { sha1 }, ['core.install', 'private-instance']);
  const library = checkpointLibrary(foreign, { kind: saved.kind, instanceId: null }, picks.mojang);
  await writeFile(json, JSON.stringify({ ...saved, library }));
  await rename(json, join(center.store.root, foreign + '.json'));
  await rename(part, join(center.store.root, foreign + '.part'));
  const [forged] = (await call(parts)).items;
  assert.equal((await call(parts + '/' + forged.id + '/plan', {})).status, 409);
  assert.equal(files.length + f.services.operations.runs.size, 0);
});

for (const mode of ['review', 'submit']) {
  test('revocation during ' + mode + ' prevents disclosure or admission', async t => {
    const f = await fixture(t, 'java');
    const { sessionId, token } = f.pair();
    const plan = mode === 'submit' && (await f.review(token)).plan;
    const entered = f.pauseLookup();
    const pending = plan ? f.submit(plan, token) : f.review(token);
    await entered;
    f.tokenStore.revoke(sessionId);
    f.settings.release();
    assert.equal((await pending).status, 401);
    assert.equal(f.services.operations.runs.size + f.files.length, 0);
    assert.deepEqual((await f.call(parts)).items, [f.item]);
  });
}

test('Java requires the same architecture, exact build, release URL, checksum, length and valid sidecar on submission', async t => {
  const f = await fixture(t, 'java');
  const { settings, services, files, review, submit } = f;
  const { plan } = await review();
  services.javaProvisioner.architecture = 'x86_64';
  f.metadata.length = 0;
  assert.equal((await submit(plan)).status, 409);
  assert.equal(f.metadata.length, 0);
  services.javaProvisioner.architecture = 'arm64';
  for (const [key, changed] of Object.entries({ version: '21.0.13.1+2', name: 'other.tar.gz',
    sha256: '0'.repeat(64), size: data.length + 1, sidecar: 'f'.repeat(64) })) {
    const old = settings[key];
    settings[key] = changed;
    const result = await submit(plan);
    assert.equal(result.status, key === 'sidecar' ? 502 : 409, key);
    settings[key] = old;
  }
  assert.equal(files.length + services.operations.runs.size, 0);
});

test('core plan drift cannot replace a checkpoint with another URL, version, digest or length', async t => {
  const f = await fixture(t);
  const { plan } = await f.review();
  for (const [key, changed] of Object.entries({ size: data.length - 1, sha1: '0'.repeat(40), game: '1.21.3',
    url: 'https://piston-data.mojang.com/another.jar' })) {
    const old = f.settings[key];
    f.settings[key] = changed;
    assert.equal((await f.submit(plan)).status, 409, key);
    f.settings[key] = old;
  }
  assert.equal(f.files.length + f.services.operations.runs.size, 0);
  assert.deepEqual((await f.call(parts)).items, [f.item]);
});

for (const change of ['delete', 'occupy', 'expire', 'replace', 'extend']) {
  test('checkpoint ' + change + ' during official recheck is a conflict before operation creation', async t => {
    const f = await fixture(t);
    const { plan } = await f.review();
    const entered = f.pauseLookup();
    const pending = f.submit(plan);
    await entered;
    if (change === 'delete') assert.equal((await f.call(f.path, undefined, undefined, 'DELETE')).status, 200);
    if (change === 'extend') await f.center.extendPartial(f.item.id, () => {});
    if (change === 'expire') await utimes(f.json, 1, 1);
    if (change === 'replace') {
      await rename(f.part, f.part + '.old');
      await writeFile(f.part, data.subarray(0, prefix), { mode: 0o600 });
    }
    const lease = change === 'occupy' ? await f.center.store.reserve(f.key) : null;
    f.settings.release();
    assert.equal((await pending).status, 409);
    assert.equal(f.files.length + f.services.operations.runs.size, 0);
    lease?.release();
  });
}

test('two simultaneous confirmations share no admission; queued and paused leases resist delete and replay', async t => {
  const f = await fixture(t);
  const { settings, services, center, item, submit, files, call, review, path } = f;
  const { plan } = await review();
  const entered = f.pauseLookup();
  const winning = submit(plan);
  await entered;
  assert.equal((await submit(plan)).status, 409);
  assert.equal(services.operations.runs.size, 0);
  settings.stall = true;
  settings.release();
  const result = await winning;
  assert.equal(result.status, 202);
  const op = services.operations.runs.get(result.operation.id);
  await waitFor(() => center.list()[0]?.bytes === prefix * 2);
  center.control(op.id, 'pause');
  await waitFor(async () => JSON.parse(await readFile(f.json)).parts[0].next === prefix * 2);
  assert.deepEqual((await call(parts)).items, []);
  await assert.rejects(center.extendPartial(item.id, () => {}), { code: 'CONFLICT', status: 409 });
  assert.equal((await call(path, undefined, undefined, 'DELETE')).status, 409);
  assert.equal((await submit(plan)).status, 409);
  assert.equal(services.operations.runs.size, 1);
  settings.stall = false;
  center.control(op.id, 'resume');
  await op.done;
  assert.equal(op.state, 'succeeded', JSON.stringify(op.error));
  assert.deepEqual(files.map(file => file.start), [item.bytes, 2 * prefix]);
  assert.equal(center.list()[0].resumedBytes, 2 * prefix);
});

for (const mode of ['replace', 'remove', 'cancel']) {
  test('waiting for a connection: ' + mode + ' never starts a new download or deletes a substituted file', async t => {
    const f = await fixture(t, 'java');
    const { services, center, submit, part, review, path, call } = f;
    const { plan } = await review();
    const signal = new AbortController().signal;
    await center.acquire(signal);
    await center.acquire(signal);
    const result = await submit(plan);
    assert.equal(result.status, 202);
    const op = services.operations.runs.get(result.operation.id);
    try {
      await waitFor(() => center.list()[0].state === 'queued');
      assert.deepEqual((await call(parts)).items, []);
      await assert.rejects(center.extendPartial(f.item.id, () => {}), { code: 'CONFLICT', status: 409 });
      assert.equal((await call(path, undefined, undefined, 'DELETE')).status, 409);
      if (mode === 'cancel') services.operations.cancel(op.id);
      else {
        await rename(part, part + '.old');
        if (mode === 'replace') await writeFile(part, 'untouched', { mode: 0o600 });
      }
    } finally {
      center.release();
      center.release();
    }
    await op.done;
    assert.equal(op.state, mode === 'cancel' ? 'cancelled' : 'failed');
    if (mode !== 'cancel') assert.equal(op.error.code, 'CONFLICT');
    if (mode === 'replace') assert.equal(await readFile(part, 'utf8'), 'untouched');
    if (mode === 'remove') await assert.rejects(readFile(part), { code: 'ENOENT' });
    if (mode === 'cancel') assert.deepEqual((await call(parts)).items, [f.item]);
    assert.equal((await submit(plan)).status, 409);
    assert.equal(f.files.length + f.installs.length, 0);
  });
}

test('a matching release that ignores Range uses its initial 200 response and verifies the complete package', async t => {
  const f = await fixture(t, 'java');
  const { plan } = await f.review();
  f.settings.ignoreRange = true;
  const { operation } = await f.submit(plan);
  const op = f.services.operations.runs.get(operation.id);
  await op.done;
  assert.equal(op.state, 'succeeded', JSON.stringify(op.error));
  assert.equal(f.files.length, 1);
  assert.match(f.files[0].range, /^bytes=131072-/);
  assert.equal(f.center.list()[0].fallback, 'range');
  assert.equal(f.center.list()[0].resumedBytes, 0);
  assert.deepEqual(f.installs, [sha256]);
});

test('corrupt saved bytes fail final verification with no fallback, publication or leftover pair', async t => {
  const f = await fixture(t);
  const handle = await open(f.part, 'r+');
  try { await handle.write(Buffer.from('bad'), 0, 3, 0); }
  finally { await handle.close(); }
  const [row] = (await f.call(parts)).items;
  assert.notEqual(row.id, f.item.id);
  const path = parts + '/' + row.id;
  const { plan } = await f.call(path + '/plan', {});
  const { operation } = await f.call(path + '/resume', confirm(plan));
  const op = f.services.operations.runs.get(operation.id);
  await op.done;
  assert.equal(op.state, 'failed');
  assert.equal(op.error.code, 'CORE_LIBRARY_CHECKSUM_FAILED');
  assert.deepEqual(f.files.map(file => file.start), [prefix]);
  assert.deepEqual((await f.call(parts)).items, []);
  await assert.rejects(readFile(artifactPath(f.cache, sha256)), { code: 'ENOENT' });
});

test('a verified shared core cache hit uses the existing blob and retires just the confirmed checkpoint', async t => {
  const f = await fixture(t, 'paper');
  const { plan } = await f.review();
  const tmpPath = join(f.center.store.root, 'test-immutable-core');
  await writeFile(tmpPath, data);
  await storeArtifact({ root: f.cache, tmpPath, sha256, size: data.length });
  const { operation } = await f.submit(plan);
  const op = f.services.operations.runs.get(operation.id);
  await op.done;
  assert.equal(op.state, 'succeeded', JSON.stringify(op.error));
  assert.deepEqual(op.result, { sha256 });
  assert.deepEqual(f.files, []);
  assert.deepEqual(await readdir(f.center.store.root), ['preferences.json']);
  assert.deepEqual(await readFile(artifactPath(f.cache, sha256)), data);
});

for (const change of ['replace', 'revoke', 'busy']) {
  test('final admission checks ' + change + ' after taking the lease and releases it on rejection', async t => {
    const f = await fixture(t);
    const { sessionId, token } = f.pair();
    const { plan } = await f.review(token);
    const store = f.center.store;
    const reserve = store.reserve.bind(store);
    t.mock.method(store, 'reserve', async key => {
      const slot = await reserve(key);
      if (change === 'revoke') f.tokenStore.revoke(sessionId);
      if (change === 'busy') t.mock.method(f.services.operations, 'activeLibraryOperation', () => 'other');
      if (change === 'replace') {
        await rename(f.json, f.json + '.old');
        await writeFile(f.json, await readFile(f.json + '.old'), { mode: 0o600 });
      }
      return slot;
    });
    assert.equal((await f.submit(plan, token)).status, change === 'revoke' ? 401 : 409);
    assert.equal(f.files.length + f.services.operations.runs.size, 0);
    const { items } = await f.call(parts);
    assert.equal(items.length, 1);
    assert.equal(items[0].id === f.item.id, change !== 'replace');
  });
}
