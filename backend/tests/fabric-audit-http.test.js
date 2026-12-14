import assert from 'node:assert/strict';
import { linkSync, mkdirSync, readFileSync, readdirSync, renameSync, statSync,
  symlinkSync, truncateSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { auditFabricInstance } from '../components/fabric-audit-service.mjs';
import { fixture, zip } from './fixtures/component-audit.js';

const meta = 'fabric.mod.json';
const descriptor = (id, extra) => JSON.stringify({ schemaVersion: 1, id, version: '1.0.0', ...extra });
function jar(id, extra = {}, children = []) {
  const jars = children.map(([file]) => ({ file }));
  return zip([[meta, descriptor(id, { jars, ...extra }), { deflate: true }], ...children]);
}

const empty = { scanned: 0, recognized: 0, skipped: 0, nested: 0, incomplete: false, issuesTotal: 0, issues: [] };
const has = (result, kind, modId, dependency) => result.issues.some(i =>
  i.kind === kind && i.modId === modId && i.dependency === dependency);

test('explicit operate + instance ACL only, no caller-selected paths, no cross-instance reads or operation side effects', async t => {
  const { a, b, vanilla, issue, request, put, services, bus } = await fixture(t);
  const mine = issue(a);
  assert.equal((await request({ method: 'GET', path: '/meta' })).capabilities.fabricAudit, true);
  await request({ token: null, status: 401 });
  await request({ token: issue(a, ['read']).token, status: 403 });
  await request({ token: mine.token, id: b, status: 403 });
  await request({ id: vanilla, status: 409 });
  await request({ method: 'GET', status: 405 });
  await request({ query: '?file=PRIVATE', status: 400 });
  for (const body of [null, [], { path: '../PRIVATE' }, { mods: [] }]) await request({ body, status: 400 });
  put('PRIVATE.jar', jar('only_b', { depends: { absent: '*' } }), b);
  const before = [services.audit.list().length, bus.seq, services.instances.get(a)];
  assert.deepEqual(await request(mine), { audit: empty });
  assert.deepEqual([services.audit.list().length, bus.seq, services.instances.get(a)], before);
  assert.ok(has((await request({ id: b })).audit, 'missing', 'only_b', 'absent'));
});

test('reads enabled top-level archives, preserves nested candidates and ignores optional child Java constraints', async t => {
  const { request, a, put, directory: mods, services } = await fixture(t);
  services.bindings.activeForInstance = () => ({ id: 'java', resolvedVersion: '21.0.9+10-LTS' });
  services.coreReceipts.getActive = () => ({ id: 'receipt', provider: 'fabric', gameVersion: '1.21.4',
    artifactSourceUrl: 'https://meta.fabricmc.net/v2/versions/loader/1.21.4/0.16.14/1.0.3/server/jar' });
  const children = Array.from({ length: 54 }, (_, i) => ['META-INF/jars/lib-' + i + '.jar',
    jar('lib_' + i, { __nested: false, depends: { java: '>=22' }, provides: ['alias_' + i] }), { deflate: i % 2 === 1 }]);
  children.push(['libs/packed.jar', jar('packed', {}, [['libs/deep.jar', jar('deep')]])]);
  const big = jar('bundle', { custom: { INJECTED: 'https://PRIVATE' }, ['__proto__']: { jars: 123 } }, children);
  put('PRIVATE 包.jar', big);
  put('app.jar', jar('application', { __nested: true, depends: {
    lib_2: '*', alias_3: '*', deep: '*', java: '>=21', minecraft: '1.21.4', fabricloader: '>=0.16.0', absent: '*',
  } }));
  put('client.jar', jar('client_mod', { environment: 'CLIENT' }, [['child.jar', jar('absent')]]));
  put('not-declared.jar', jar('undeclared', { jars: [], environment: '' }, [['ignored.jar', jar('absent')]]));
  for (const name of ['.hidden.jar', 'other.jar.disabled', 'other.JAR', 'notes.txt']) put(name, jar('absent'));
  mkdirSync(join(mods(a), 'subfolder'));
  put('subfolder/unused.jar', jar('absent'));
  const before = readdirSync(mods(a));
  const { audit } = await request();
  assert.deepEqual([audit.scanned, audit.recognized, audit.skipped, audit.nested], [4, 4, 0, 56]);
  assert.ok(has(audit, 'missing', 'application', 'absent'));
  assert.ok(has(audit, 'client-only', 'client_mod'));
  assert.equal(audit.issuesTotal, 2, JSON.stringify(audit));
  assert.equal(audit.incomplete, false);
  assert.deepEqual(readdirSync(mods(a)), before);
  assert.deepEqual(readFileSync(join(mods(a), 'PRIVATE 包.jar')), big);
});

test('installed loader and configured Java are metadata only; unavailable versions are never guessed', async t => {
  const { request, put, services } = await fixture(t);
  put('probe.jar', jar('versioned', { depends: { fabricloader: '>=0.17.0', java: '>=21' } }));
  const noVersions = (await request()).audit;
  assert.equal(noVersions.incomplete, true);
  assert.ok(noVersions.issues.every(i => i.kind === 'uncertain'));
  services.bindings.activeForInstance = () => ({ resolvedVersion: '1.8.0_402' });
  services.coreReceipts.getActive = () => ({ provider: 'fabric', gameVersion: '1.21.4',
    artifactSourceUrl: 'https://meta.fabricmc.net/v2/versions/loader/1.21.4/0.16.10/1.0.3/server/jar' });
  const { audit } = await request();
  assert.ok(has(audit, 'version', 'versioned', 'java'));
  assert.ok(has(audit, 'version', 'versioned', 'fabricloader'));
});

test('links, non-mods, CRC failures, mismatched headers, oversized output and malformed metadata yield incomplete coverage', async t => {
  const { request, a, directory: mods, put, dataDir } = await fixture(t);
  const external = join(dataDir, 'PRIVATE.jar');
  writeFileSync(external, jar('outside'));
  symlinkSync(external, join(mods(a), 'link.jar'));
  linkSync(external, join(mods(a), 'hard.jar'));
  const valid = descriptor('outside');
  const swapped = zip([[meta, valid]]);
  swapped[30] ^= 1;
  const huge = ' '.repeat(1024 * 1024) + valid;
  const tooDeep = valid.slice(0, -1) + ',"custom":' + '['.repeat(70) + '0' + ']'.repeat(70) + '}';
  const bad = [
    Buffer.from('PRIVATE'), zip([['unrelated', 'text']]), zip([[meta, valid, { crc: 1 }]]),
    zip([[meta, valid], [meta, valid]]), swapped, zip([[meta, huge, { deflate: true, claim: 100 }]]),
    zip([[meta, huge, { deflate: true }]]), zip([[meta, valid, { mode: 0o120777 }]]),
    zip([[meta, '{"schemaVersion":1,"id":"INJECTED"']]), jar('../INJECTED'), jar('test', { schemaVersion: 0 }),
    jar('test', { environment: 'INJECTED' }), zip([[meta, Buffer.from([0xff])]]), zip([[meta, tooDeep]]),
  ];
  for (const [i, bytes] of bad.entries()) put('PRIVATE-' + i + '.jar', bytes);
  put('large.jar', '');
  truncateSync(join(mods(a), 'large.jar'), 257 * 1024 * 1024);
  put('visible.jar', jar('visible', { depends: { outside: '*', minecraft: '1.99.0' } }));
  const { audit } = await request();
  assert.deepEqual([audit.scanned, audit.recognized, audit.skipped, audit.nested], [bad.length + 4, 1, bad.length + 3, 0]);
  assert.equal(audit.incomplete, true);
  assert.ok(has(audit, 'uncertain', 'visible', 'outside'));
  assert.ok(audit.issues.every(issue => issue.kind === 'uncertain'));
  assert.equal(statSync(external).nlink, 2);
});

test('depth, nested declarations, ZIP work and returned issue count are bounded', async t => {
  const { a, b, request, put } = await fixture(t);
  let child = jar('outside');
  for (let i = 0; i < 4; i++) child = jar('wrap_' + i, {}, [['payload.jar', child]]);
  put('chain.jar', child);
  put('invalid.jar', jar('invalid', { jars: [{ file: '../PRIVATE.jar' }, null] }));
  put('unreadable.jar', jar('unreadable', {}, [['bad.jar', 'PRIVATE']]));
  const oversized = jar('outside');
  oversized.writeUInt16LE(50001, oversized.length - 12);
  put('oversized.jar', oversized);
  const { audit } = await request({ id: a });
  assert.deepEqual([audit.scanned, audit.recognized, audit.nested, audit.incomplete], [4, 3, 3, true]);
  for (let i = 0; i < 110; i++) put('m' + i + '.jar', jar('test_' + i, { environment: 'client' }), b);
  const many = (await request({ id: b })).audit;
  assert.equal(many.scanned, 110);
  assert.equal(many.issuesTotal, 110);
  assert.equal(many.issues.length, 100);
});

test('absent mods is empty; redirected directories, other roots and pending mutations do not return stale findings', async t => {
  const { a, b, request, directory: mods, put, db, services } = await fixture(t);
  put('PRIVATE.jar', jar('outside'), b);
  renameSync(mods(a), mods(a) + '-old');
  assert.deepEqual((await request()).audit, empty);
  symlinkSync(mods(b), mods(a));
  await request({ status: 409 });
  db.prepare('UPDATE instance SET root_dir=? WHERE id=?').run(services.instances.get(b).rootDir, a);
  await request({ status: 503 });
  await services.instanceLocks.withLock(b, { purpose: 'config-write' }, async () => {
    assert.equal((await request({ id: b, status: 409 })).error.code, 'FABRIC_AUDIT_BUSY');
  });
  services.instances.setState(b, 'installing', null, Date.now());
  await request({ id: b, status: 409 });
  services.instances.setState(b, 'running', null, Date.now());
  assert.equal((await request({ id: b })).audit.recognized, 1);
});

test('scan checks current authority and version snapshot again after worker completion', async t => {
  const { a, request, put, services, issue, tokenStore } = await fixture(t);
  const session = issue(a);
  put('app.jar', jar('visible', { depends: { absent: '*' } }));
  let first = true;
  services.bindings.activeForInstance = () => {
    if (first) {
      first = false;
      queueMicrotask(() => tokenStore.revoke(session.sessionId));
    }
    return null;
  };
  assert.equal((await request({ token: session.token, status: 401 })).audit, undefined);
  let revision = 0;
  services.bindings.activeForInstance = () => ({ id: String(++revision), resolvedVersion: '21.0.8' });
  assert.equal((await request({ status: 409 })).error.code, 'FABRIC_AUDIT_CHANGED');
});

test('parallel requests do not queue, cancellation releases the worker and an in-place change discards the entire result', async t => {
  const { a, b, request, put, services, dataDir, directory: mods } = await fixture(t);
  const abort = new AbortController();
  const scan = auditFabricInstance(services, dataDir, a, abort.signal);
  await assert.rejects(auditFabricInstance(services, dataDir, b, abort.signal), { status: 429 });
  // Observing the file set must not reserve an operation lock against a start.
  await services.instanceLocks.withLock(a, { purpose: 'start', waitMs: 0 }, () => {});
  abort.abort();
  await assert.rejects(scan, { status: 503 });
  // The worker slot stays held until its exit event, not just until abort().
  let available = false;
  for (let i = 0; !available && i < 100; i++) {
    try {
      await auditFabricInstance(services, dataDir, b, new AbortController().signal);
      available = true;
    } catch (error) {
      assert.equal(error.status, 429);
      await new Promise(resolve => setTimeout(resolve, 10));
    }
  }
  assert.equal(available, true);
  const bytes = jar('visible', { depends: { absent: '*' } });
  put('changing.jar', bytes);
  put('classes.jar', zip([[meta, descriptor('classes')], ...Array.from({ length: 20_000 }, (_, i) => ['test/' + i + '.class', ''])]));
  const timer = setInterval(() => writeFileSync(join(mods(a), 'changing.jar'), bytes), 3);
  try {
    assert.equal((await request({ status: 409 })).error.code, 'FABRIC_AUDIT_CHANGED');
  } finally {
    clearInterval(timer);
  }
  const next = (await request()).audit;
  assert.equal(next.recognized, 2);
  assert.ok(has(next, 'missing', 'visible', 'absent'));
});

test('large directories stop at the file cap with no false missing assertion', async t => {
  const { put, request } = await fixture(t);
  for (let i = 0; i < 513; i++) put(i + '.jar', jar('mod_' + i, { depends: { absent: '*' } }));
  const { audit } = await request();
  assert.equal(audit.scanned, 512);
  assert.equal(audit.recognized, 512);
  assert.equal(audit.incomplete, true);
  assert.equal(audit.issuesTotal, 512);
  assert.ok(audit.issues.every(issue => issue.kind === 'uncertain'));
});

test('time budget terminates the worker without publishing a partial diagnosis', async t => {
  const { a, services, dataDir } = await fixture(t);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const result = auditFabricInstance(services, dataDir, a, new AbortController().signal);
  t.mock.timers.tick(8000);
  await assert.rejects(result, { status: 503, code: 'FABRIC_AUDIT_TIMEOUT' });
});
