import assert from 'node:assert/strict';
import { linkSync, mkdirSync, readFileSync, readdirSync, renameSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { auditPluginInstance } from '../components/component-audit-service.mjs';
import { auditFabricInstance } from '../components/fabric-audit-service.mjs';
import { fixture, zip } from './fixtures/component-audit.js';

const legacy = 'plugin.yml', modern = 'paper-plugin.yml';
const yaml = (name, extra = '') => 'name: ' + name + '\nmain: PRIVATE.Main\nversion: 1.0\n' + extra;
const jar = (name, extra = '', type = legacy) => zip([[type, yaml(name, extra), { deflate: true }]]);
const paper = (name, extra) => jar(name, extra, modern);
const empty = { scanned: 0, recognized: 0, skipped: 0, incomplete: false, issuesTotal: 0, issues: [] };
const missing = (plugin, dependency) => ({ kind: 'missing', plugin, dependency });

test('explicit plugin check requires operate and current instance access, never writes or accepts a path', async t => {
  const { a, b, vanilla, request, issue, services, bus, put, origin } = await fixture(t, 'paper', 'purpur');
  const mine = issue(a);
  const meta = await request({ method: 'GET', path: '/meta' });
  assert.equal(meta.capabilities.pluginAudit, true);
  assert.equal(meta.capabilities.fabricAudit, true);
  await request({ token: null, status: 401 });
  await request({ token: issue(a, ['read']).token, status: 403 });
  await request({ token: mine.token, id: b, status: 403 });
  assert.equal((await request({ id: vanilla, status: 409 })).error.code, 'PLUGIN_AUDIT_UNSUPPORTED');
  await request({ method: 'GET', status: 405 });
  await request({ query: '?path=PRIVATE', status: 400 });
  await request({ path: '/instances/' + a + '/components/%70lugin-audit', status: 404 });
  for (const body of [null, [], { plugin: 'x' }, { path: '../PRIVATE' }]) await request({ body, status: 400 });
  await request({ body: { name: 'a'.repeat(1024) }, status: 413 });
  const endpoint = origin + '/instances/' + a + '/components/plugin-audit';
  for (const [type, body] of [['application/json', ''], ['text/plain', '{}']]) {
    const result = await fetch(endpoint, { method: 'POST', body,
      headers: { authorization: 'Bearer ' + mine.token, 'content-type': type } });
    assert.equal(result.status, 400);
    await result.text();
  }
  put('PRIVATE.jar', jar('Second', 'depend: [Absent]'), b);
  const before = [services.audit.list().length, bus.seq, services.instances.get(a)];
  assert.deepEqual(await request(mine), { audit: empty });
  assert.deepEqual([services.audit.list().length, bus.seq, services.instances.get(a)], before);
  assert.deepEqual((await request({ id: b })).audit.issues, [missing('Second', 'Absent')]);
});

test('only enabled root JARs count, Paper takes precedence and each phase honors required defaults and aliases', async t => {
  const { a, request, put, directory } = await fixture(t, 'purpur');
  const root = directory(a);
  const dual = zip([
    [legacy, yaml('INJECTED', 'depend: [INJECTED]')],
    [modern, yaml('Dual', [
      'provides: [NewAlias]', 'description: https://PRIVATE', 'dependencies:',
      '  bootstrap:', '    LaunchLib: {}', '    SoftBootstrap: {required: false}',
      '  server:', '    Vault: {load: BEFORE}', '    Other: {load: AFTER, required: true, join-classpath: false}',
      '    NotNeeded: {required: false}', '    "Optional Name": {required: false}', '    LaunchLib: {load: OMIT}',
    ].join('\n')), { deflate: true }],
    ['nested/plugin.yml', yaml('Other')], ['config.yml', 'PRIVATE'], ['PRIVATE.class', 'invalid'],
  ]);
  put('PRIVATE.jar', dual);
  put('econ.jar', jar('Economy', 'provides:\n  - Vault\nsoftdepend: [Ghost]\nloadbefore: [Other]'));
  put('uses.jar', jar('Uses-1.2_3', 'depend: [NewAlias, Vault, NotInstalled, NotInstalled]'));
  for (const file of ['.hidden.jar', 'off.jar.disabled', 'x.JAR', 'plugin.yml']) put(file, jar('LaunchLib'));
  mkdirSync(join(root, 'sub'));
  put('sub/nested.jar', jar('NotInstalled'));
  const before = readdirSync(root);
  assert.deepEqual((await request()).audit, { ...empty, scanned: 3, recognized: 3, issuesTotal: 3,
    issues: [missing('Dual', 'LaunchLib'), missing('Dual', 'Other'), missing('Uses-1.2_3', 'NotInstalled')] });
  assert.deepEqual(readdirSync(root), before);
  assert.deepEqual(readFileSync(join(root, 'PRIVATE.jar')), dual);
});

test('Folia checks the effective descriptor only, not filenames, comments, strings, or a lower-priority flag', async t => {
  const { request, put, b } = await fixture(t, 'folia', 'paper');
  put('a.jar', jar('A', '# folia-supported: true\ncommands:\n  example: {folia-supported: true}'));
  put('b.jar', jar('B', 'folia-supported: true'));
  put('c.jar', zip([[legacy, yaml('INJECTED', 'folia-supported: true')], [modern, yaml('C', 'folia-supported: false')]]));
  put('d.jar', paper('D', 'folia-supported: "true"'));
  put('e.jar', paper('E', 'folia-supported: true'));
  put('a.jar', jar('A'), b);
  assert.deepEqual((await request()).audit, { ...empty, scanned: 5, recognized: 5, incomplete: true, issuesTotal: 3,
    issues: [{ kind: 'folia', plugin: 'A' }, { kind: 'folia', plugin: 'C' }, { kind: 'uncertain', plugin: 'D' }] });
  assert.deepEqual((await request({ id: b })).audit.issues, []);
});

test('duplicate declarations, uncertain provider collisions and only definite same-phase order cycles', async t => {
  const { request, put } = await fixture(t, 'paper');
  put('a.jar', jar('A', 'depend: [B]'));
  put('b.jar', jar('B', 'depend: [C]'));
  put('c.jar', jar('C', 'depend: [A]'));
  put('d.jar', jar('D', 'depend: [A]'));
  put('e.jar', paper('E', 'dependencies: {server: {F: {load: BEFORE}, G: {}}}'));
  put('f.jar', paper('F', 'dependencies: {server: {E: {load: AFTER}}, bootstrap: {E: {load: BEFORE}}}'));
  put('g.jar', paper('G', 'dependencies: {server: {E: {load: BEFORE}, F: {required: false}}}'));
  put('o.jar', paper('O', 'dependencies: {server: {P: {load: AFTER}}}'));
  put('p.jar', paper('P', 'dependencies: {server: {O: {load: AFTER}}}'));
  put('dup1.jar', jar('Twice'));
  put('dup2.jar', paper('Twice'));
  put('x.jar', jar('X', 'provides: [Shared]'));
  put('y.jar', jar('Y', 'provides: [Shared]'));
  put('z.jar', jar('Z', 'depend: [Shared, Twice, x]'));
  const { audit } = await request();
  assert.equal(audit.incomplete, true);
  assert.equal(audit.issuesTotal, 9);
  assert.deepEqual(audit.issues.filter(i => i.kind === 'cycle').map(i => i.plugin).sort(), ['A', 'B', 'C', 'O', 'P']);
  assert.deepEqual(audit.issues.filter(i => i.kind === 'duplicate'), [{ kind: 'duplicate', plugin: 'Twice' }]);
  assert.deepEqual(audit.issues.filter(i => i.kind === 'uncertain').map(i => i.dependency), ['Shared', 'Twice', 'x']);
});

test('unsupported ZIPs, unsafe YAML and links never supply a name or turn uncertainty into missing', async t => {
  const { a, dataDir, directory, request, put } = await fixture(t, 'paper');
  const original = join(dataDir, 'PRIVATE.jar');
  writeFileSync(original, jar('INJECTED'));
  symlinkSync(original, join(directory(a), 'link.jar'));
  linkSync(original, join(directory(a), 'hard.jar'));
  const text = yaml('INJECTED');
  const huge = text + '#'.repeat(300_000);
  const invalid = [
    Buffer.from('bad'), zip([['nested/plugin.yml', text]]), zip([[modern, text, { crc: 123 }], [legacy, text]]),
    zip([[legacy, text], [legacy, text]]), zip([[legacy, text, { mode: 0o120777 }]]),
    zip([[modern, huge, { deflate: true }]]), zip([[legacy, huge, { deflate: true, claim: 128 }]]),
    zip([[modern, Buffer.from([255])], [legacy, text]]),
    jar('../INJECTED'), jar('A..B'), jar('--_'), jar('a'.repeat(65)), jar('INJECTED', 'name: Duplicate'),
    jar('INJECTED', '---\nname: DocTwo'), jar('INJECTED', 'depend: &a [*a]'),
    jar('INJECTED', 'data: !!binary AQID'), jar('INJECTED', '<<: {x: y}'),
    jar('INJECTED', 'ignored: ' + '['.repeat(64) + ']'.repeat(64)),
    jar('INJECTED', 'ignored: [' + 'x,'.repeat(18_000) + ']'),
  ];
  invalid.forEach((bytes, i) => put('broken-' + i + '.jar', bytes));
  put('valid.jar', jar('Valid', 'depend: [Absent]\n__proto__: {name: INJECTED}\ninfo: PRIVATE'));
  put('baddep.jar', paper('BadDep', 'dependencies: {server: {"../INJECTED": {}}}'));
  put('badalias.jar', jar('BadAlias', 'provides: ["/PRIVATE"]'));
  const { audit } = await request();
  assert.equal(audit.scanned, invalid.length + 5);
  assert.equal(audit.recognized, 3);
  assert.equal(audit.skipped, invalid.length + 2);
  assert.equal(audit.incomplete, true);
  assert.deepEqual(audit.issues, [{ kind: 'uncertain', plugin: 'BadAlias' }, { kind: 'uncertain', plugin: 'BadDep' },
    { kind: 'uncertain', plugin: 'Valid', dependency: 'Absent' }]);
});

test('bounded reports retain the issue count; exceeding inventory coverage suppresses missing diagnoses', async t => {
  const { request, put, b } = await fixture(t, 'paper');
  const names = Array.from({ length: 110 }, (_, i) => 'Library' + i);
  put('app.jar', jar('App', 'depend: [' + names.join(',') + ']'));
  const { audit } = await request();
  assert.equal(audit.issuesTotal, 110);
  assert.equal(audit.issues.length, 100);
  assert.ok(audit.issues.every(i => i.kind === 'missing'));
  for (let i = 0; i < 513; i++) put(i + '.jar', jar('Test' + i, 'depend: [Absent]'), b);
  const truncated = (await request({ id: b })).audit;
  assert.equal(truncated.scanned, 512);
  assert.equal(truncated.incomplete, true);
  assert.equal(truncated.issuesTotal, 512);
  assert.equal(truncated.issues.length, 100);
  assert.ok(truncated.issues.every(i => i.kind === 'uncertain'));
});

test('pending operations, changed roots and replaced contents cannot publish stale findings', async t => {
  const { a, b, directory, put, request, services, db } = await fixture(t, 'paper');
  await services.instanceLocks.withLock(a, { purpose: 'config-write' }, async () => {
    assert.equal((await request({ status: 409 })).error.code, 'PLUGIN_AUDIT_BUSY');
  });
  services.instances.setState(a, 'installing', null, Date.now());
  await request({ status: 409 });
  services.instances.setState(a, 'running', null, Date.now());
  const body = jar('Changing', 'depend: [Absent]');
  put('changing.jar', body);
  put('classes.jar', zip([[legacy, yaml('Classes')], ...Array.from({ length: 20_000 }, (_, i) => [i + '.class', ''])]));
  const timer = setInterval(() => put('changing.jar', body), 3);
  try {
    assert.equal((await request({ status: 409 })).error.code, 'PLUGIN_AUDIT_CHANGED');
  } finally { clearInterval(timer); }
  assert.deepEqual((await request()).audit.issues, [missing('Changing', 'Absent')]);
  renameSync(directory(a), directory(a) + '-old');
  assert.deepEqual((await request()).audit, empty);
  symlinkSync(directory(b), directory(a));
  assert.equal((await request({ status: 409 })).error.code, 'PLUGIN_AUDIT_CHANGED');
  db.prepare('UPDATE instance SET root_dir=? WHERE id=?').run(services.instances.get(b).rootDir, a);
  assert.equal((await request({ status: 503 })).error.code, 'PLUGIN_AUDIT_UNAVAILABLE');
});

test('revocation, session substitution and instance changes during scanning reject the result', async t => {
  const { a, issue, put, services, tokenStore, request } = await fixture(t, 'paper');
  put('app.jar', jar('App', 'depend: [Absent]'));
  const mine = issue(a);
  const original = services.instances.get.bind(services.instances);
  // The router looks up the instance before the two audit snapshots.
  let reads = 0;
  const get = t.mock.method(services.instances, 'get', id => {
    if (++reads === 2) queueMicrotask(() => tokenStore.revoke(mine.sessionId));
    return original(id);
  });
  assert.equal((await request({ token: mine.token, status: 401 })).audit, undefined);
  assert.equal(reads, 3);
  get.mock.restore();
  const verify = tokenStore.verify.bind(tokenStore);
  let calls = 0;
  const switched = t.mock.method(tokenStore, 'verify', header => ({
    ...verify(header), sessionId: ++calls > 2 ? 'replacement' : 'previous',
  }));
  assert.equal((await request({ status: 403 })).audit, undefined);
  switched.mock.restore();
  let checks = 0;
  t.mock.method(services.instances, 'get', id => ({ ...original(id), core: ++checks <= 2 ? 'paper' : 'folia' }));
  assert.equal((await request({ status: 409 })).error.code, 'PLUGIN_AUDIT_CHANGED');
});

test('one shared Fabric/plugin worker, immediate disconnect and no slot leak', async t => {
  const { a, b, origin, dataDir, services, issue, request } = await fixture(t, 'folia', 'fabric');
  const controller = new AbortController();
  const check = auditPluginInstance(services, dataDir, a, controller.signal);
  await assert.rejects(auditPluginInstance(services, dataDir, a, controller.signal), { status: 429 });
  await assert.rejects(auditFabricInstance(services, dataDir, b, controller.signal), { status: 429 });
  controller.abort();
  await assert.rejects(check, { code: 'PLUGIN_AUDIT_UNAVAILABLE' });
  async function waitForRelease() {
    for (let i = 0; i < 100; i++) {
      try { return await auditFabricInstance(services, dataDir, b, new AbortController().signal); }
      catch (error) {
        assert.equal(error.status, 429);
        await sleep(10);
      }
    }
    assert.fail('worker slot not released');
  }
  assert.deepEqual(await waitForRelease(), { ...empty, nested: 0 });
  const client = new AbortController();
  const mine = issue(a);
  const original = services.instances.get.bind(services.instances);
  let snapshots = 0;
  const get = t.mock.method(services.instances, 'get', id => {
    if (id === a && ++snapshots === 2) queueMicrotask(() => client.abort());
    return original(id);
  });
  await assert.rejects(fetch(origin + '/instances/' + a + '/components/plugin-audit', {
    signal: client.signal, method: 'POST', body: '{}',
    headers: { authorization: 'Bearer ' + mine.token, 'content-type': 'application/json' },
  }), { name: 'AbortError' });
  assert.deepEqual(await waitForRelease(), { ...empty, nested: 0 });
  get.mock.restore();
  assert.equal(snapshots, 2);
  await request({ id: b, status: 409 });
});

test('timeout never publishes findings', async t => {
  const { a, services, dataDir } = await fixture(t, 'paper');
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const result = auditPluginInstance(services, dataDir, a, new AbortController().signal);
  t.mock.timers.tick(8000);
  await assert.rejects(result, { status: 503, code: 'PLUGIN_AUDIT_TIMEOUT' });
});
