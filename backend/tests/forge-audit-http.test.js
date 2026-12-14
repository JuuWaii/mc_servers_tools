import assert from 'node:assert/strict';
import { linkSync, mkdirSync, readFileSync, readdirSync, renameSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { auditPluginInstance } from '../components/component-audit-service.mjs';
import { auditForgeInstance } from '../components/forge-audit-service.mjs';
import { managedLoaderSpec } from '../runtime/managed-loader-spec.js';
import { fixture, zip } from './fixtures/component-audit.js';

const forge = 'META-INF/mods.toml', neo = 'META-INF/neoforge.mods.toml', manifest = 'META-INF/MANIFEST.MF';
const header = 'modLoader="javafml"\nlicense="PRIVATE"\n';
const mod = (id, version = '1') => '[[mods]]\nmodId="' + id + '"\nversion="' + version + '"\n';
const need = (owner, dependency, extra = '') => '[[dependencies.' + owner + ']]\nmodId="' + dependency + '"\n' + extra + '\n';
const hard = (id, extra = '') => need('app', id, 'mandatory=true\n' + extra);
const jar = (body, ...files) => zip([[forge, header + body, { deflate: true }], ...files]);
const empty = { scanned: 0, recognized: 0, skipped: 0, declared: 0, incomplete: false, issuesTotal: 0, issues: [] };
const item = (kind, modId, dependency, required, found) => ({ kind, modId, ...(dependency && { dependency }),
  ...(required && { required }), ...(found && { found }) });

test('explicit POST only, scoped operate access, exact path, empty JSON, supported instances and no mutations', async t => {
  const { a, b, vanilla, services, bus, issue, origin, request, put, directory } = await fixture(t, 'forge', 'neoforge');
  const mine = issue(a);
  assert.equal((await request({ method: 'GET', path: '/meta' })).capabilities.forgeAudit, true);
  const path = '/instances/' + a + '/components/forge-audit';
  await request({ token: null, status: 401 });
  await request({ token: issue(a, ['read']).token, status: 403 });
  await request({ token: mine.token, id: b, status: 403 });
  assert.equal((await request({ id: vanilla, status: 409 })).error.code, 'FORGE_AUDIT_UNSUPPORTED');
  await request({ method: 'GET', status: 405 });
  await request({ path: path + '/', status: 400 });
  await request({ query: '?path=PRIVATE', status: 400 });
  for (const body of [null, [], { path: '/PRIVATE' }, { core: 'forge' }]) await request({ body, status: 400 });
  await request({ body: { data: 'x'.repeat(1024) }, status: 413 });
  for (const [type, body] of [['text/plain', '{}'], ['application/json', ''], ['application/jsonp', '{}']]) {
    const res = await fetch(origin + path, { method: 'POST', body,
      headers: { authorization: 'Bearer ' + mine.token, 'content-type': type } });
    assert.equal(res.status, 400);
    await res.text();
  }
  const bytes = jar(mod('example'));
  put('PRIVATE.jar', bytes);
  put('other.jar', zip([[neo, mod('other') + need('other', 'absent')]]), b);
  const before = [services.instances.get(a), bus.seq, services.audit.list().length, readdirSync(directory(a))];
  assert.deepEqual((await request(mine)).audit, { ...empty, scanned: 1, recognized: 1, declared: 1 });
  assert.deepEqual([services.instances.get(a), bus.seq, services.audit.list().length, readdirSync(directory(a))], before);
  assert.deepEqual(readFileSync(join(directory(a), 'PRIVATE.jar')), bytes);
  assert.deepEqual((await request({ id: b })).audit.issues, [item('missing', 'other', 'absent')]);
  await services.instanceLocks.withLock(a, { purpose: 'config-write' }, async () => {
    assert.equal((await request({ status: 409 })).error.code, 'FORGE_AUDIT_BUSY');
  });
});

test('Forge selects only mods.toml, counts declarations, and resolves main manifest continuations and numeric providers', async t => {
  const { a, db, directory, request, put } = await fixture(t, 'forge');
  db.prepare("UPDATE instance SET loader='forge',loader_version='54.0.10' WHERE id=?").run(a);
  const payload = 'loaderVersion="[55,)"\n' + mod('app') + mod('lib', '${file.jarVersion}') +
    hard('lib', 'versionRange="[2.11,)"') + hard('forge', 'versionRange="[54.0.2,55)"') +
    hard('minecraft', 'versionRange="(,1.21.4)"') + hard('absent', 'side="SERVER"\nversionRange="[2,)"') +
    hard('client', 'side="CLIENT"') + need('app', 'optional', 'mandatory=false') +
    need('lib', 'second', 'mandatory=true\nside="BOTH"');
  put('PRIVATE.jar', jar(payload, [neo, mod('injected')], ['settings.toml', 'PRIVATE'],
    [manifest, 'Manifest-Version: 1.0\r\nImplementation-Version: 2.\r\n 10\r\n\r\nName: PRIVATE\r\nImplementation-Version: 9\r\n']));
  put('client.jar', jar('clientSideOnly=true\n' + mod('client') + need('client', 'ignored', 'mandatory=true')));
  put('off.jar.disabled', jar(mod('second')));
  mkdirSync(join(directory(a), 'sub'));
  put('sub/nested.jar', jar(mod('absent')));
  assert.deepEqual((await request()).audit, { ...empty, scanned: 2, recognized: 2, declared: 3, issuesTotal: 5,
    issues: [item('missing', 'app', 'absent', '[2,)'), item('missing', 'lib', 'second'),
      item('version', 'app', 'javafml', '[55,)', '54'), item('version', 'app', 'lib', '[2.11,)', '2.10'),
      item('version', 'app', 'minecraft', '(,1.21.4)', '1.21.4')] });
});

test('NeoForge uses its own descriptor, type defaults and loader version, never the language version', async t => {
  const { a, db, request, put, services } = await fixture(t, 'neoforge');
  db.prepare("UPDATE instance SET mc_version='26.3', loader='neoforge',loader_version='26.3.0.109' WHERE id=?").run(a);
  const spec = managedLoaderSpec('neoforge', '26.3');
  const receipt = { id: 'one', provider: 'neoforge', gameVersion: '26.3', artifactSourceUrl: spec.installerUrl };
  services.coreReceipts.getActive = () => receipt;
  const payload = header + 'loaderVersion="[4,5)"\n' + mod('app') + mod('lib', '2.0') +
    need('app', 'lib', 'type="incompatible"\nversionRange="[2.0,3)"') +
    need('app', 'absent') + need('app', 'client', 'side="CLIENT"') +
    need('app', 'neoforge', 'type="required"\nversionRange="[26.3.0.110,)"\nside="SERVER"') +
    need('app', 'minecraft', 'versionRange="[26.3]"') + need('app', 'optional', 'type="optional"') +
    need('app', 'other', 'type="incompatible"') + need('app', 'bad', 'type="discouraged"');
  put('multi.jar', zip([[neo, payload], [forge, mod('injected')]]));
  assert.deepEqual((await request()).audit, { ...empty, scanned: 1, recognized: 1, declared: 2, issuesTotal: 3, issues: [
    item('breaks', 'app', 'lib', '[2.0,3)', '2.0'), item('missing', 'app', 'absent'),
    item('version', 'app', 'neoforge', '[26.3.0.110,)', '26.3.0.109')] });
  receipt.artifactSourceUrl = 'https://PRIVATE';
  const changed = (await request()).audit;
  assert.equal(changed.incomplete, true);
  assert.deepEqual(changed.issues.at(-1), item('uncertain', 'app', 'neoforge', '[26.3.0.110,)'));
});

test('order, duplicate and malformed dependency evidence stays within the declaring file', async t => {
  const { a, b, put, request } = await fixture(t, 'forge', 'neoforge');
  put('a.jar', jar(mod('app') + hard('lib', 'ordering="AFTER"') + hard('forge', 'versionRange="[50,)"') +
    need('app', 'bad', 'type="required"')));
  put('b.jar', jar(mod('lib') + need('lib', 'app', 'mandatory=true\nordering="AFTER"')));
  put('c.jar', jar(mod('dupe') + mod('dupe')));
  const audit = (await request({ id: a })).audit;
  assert.equal(audit.declared, 4);
  assert.equal(audit.incomplete, true);
  assert.deepEqual(audit.issues, [item('duplicate', 'dupe'), item('cycle', 'app'), item('cycle', 'lib'),
    item('uncertain', 'app', 'forge', '[50,)'), item('uncertain', 'app')]);
  put('app.jar', zip([[neo, 'mods=[{modId="app"}]\n[dependencies]\napp=[{modId="absent",type="required"}]']]), b);
  assert.deepEqual((await request({ id: b })).audit.issues, [item('missing', 'app', 'absent')]);
});

test('wrong loader, JarJar metadata or embedded libraries prevent false missing reports', async t => {
  const { b, put, request } = await fixture(t, 'forge', 'neoforge');
  put('app.jar', jar(mod('app') + hard('bundle')));
  for (const attachment of [['META-INF/jarjar/metadata.json', '{"jars":[{"path":"PRIVATE"}]}'],
    ['libraries/nested.jar', jar(mod('bundle'))]]) {
    put('carrier.jar', jar(mod('carrier'), attachment));
    assert.deepEqual((await request()).audit, { ...empty, scanned: 2, recognized: 2, declared: 2,
      incomplete: true, issuesTotal: 1, issues: [item('uncertain', 'app', 'bundle')] });
  }
  put('carrier.jar', zip([[neo, mod('bundle')]]));
  put('wrong.jar', jar(mod('bundle')), b);
  assert.equal((await request()).audit.skipped, 1);
  assert.deepEqual((await request({ id: b })).audit, { ...empty, scanned: 1, skipped: 1, incomplete: true });
});

test('malformed ZIPs, links, TOML, IDs and arbitrary manifest text never reach the response', async t => {
  const { a, dataDir, directory, put, request } = await fixture(t, 'forge');
  const path = join(dataDir, 'PRIVATE.jar');
  writeFileSync(path, jar(mod('injected')));
  symlinkSync(path, join(directory(a), 'link.jar'));
  linkSync(path, join(directory(a), 'hard.jar'));
  const bad = mod('injected');
  const invalid = [
    Buffer.from('PRIVATE'), zip([[forge, bad, { crc: 1 }]]), zip([[forge, bad], [forge, bad]]),
    zip([[forge, bad, { mode: 0o120777 }]]), zip([[forge, bad + '#'.repeat(300_000), { deflate: true, claim: 128 }]]),
    zip([[forge, Buffer.from([255])]]), jar('[[mods]]\nmodId='), jar(bad + 'modId="app"'), jar(mod('../PRIVATE')),
    jar(mod('one-two')), jar(bad + 'n=[' + '2,'.repeat(10_000) + ']'), jar(bad + '#'.repeat(150_000)),
    jar('mods=[' + '['.repeat(20) + '1' + ']'.repeat(20) + ']'), jar(mod('z'.repeat(65))),
  ];
  invalid.forEach((data, i) => put(i + '.jar', data));
  put('one.jar', jar(mod('app') + hard('lib', 'versionRange="[1.0,2)"') + hard('missing') +
    hard('../PRIVATE') + hard('forge', 'versionRange="../PRIVATE"')));
  put('lib.jar', jar(mod('lib', '${file.jarVersion}'), [manifest, 'Implementation-Version: 1.0\nImplementation-Version: 2.1\n']));
  const { audit } = await request();
  assert.deepEqual(audit, { scanned: invalid.length + 4, recognized: 2, declared: 2, skipped: invalid.length + 2,
    incomplete: true, issuesTotal: 4, issues: [item('uncertain', 'app', 'lib', '[1.0,2)'),
      item('uncertain', 'app', 'missing'), item('uncertain', 'app'), item('uncertain', 'app', 'forge')] });
});

test('named manifest sections and invalid main versions cannot supply an implementation version', async t => {
  const { request, put } = await fixture(t, 'forge');
  assert.deepEqual((await request()).audit, empty);
  put('app.jar', jar(mod('app') + hard('lib', 'versionRange="[3,)"') + hard('absent')));
  for (const value of [
    'Manifest-Version: 1.0\n\nName: PRIVATE\nImplementation-Version: 2.0\n',
    'Implementation-Version: 2.0\nimplementation-version: 2.5\n',
    'Implementation-Version: 2.0/PRIVATE\n',
  ]) {
    put('lib.jar', jar(mod('lib', '${file.jarVersion}'), [manifest, value]));
    const { audit } = await request();
    assert.equal(audit.incomplete, true);
    assert.deepEqual(audit.issues, [item('missing', 'app', 'absent'), item('uncertain', 'app', 'lib', '[3,)')]);
  }
});

test('hard cap of 100 results, stable counts and incomplete inventory suppress unproven absences', async t => {
  const { put, request, b } = await fixture(t, 'forge');
  put('app.jar', jar(mod('app') + Array.from({ length: 115 }, (_, i) => hard('lib' + i)).join('')));
  const { audit } = await request();
  assert.equal(audit.issuesTotal, 115);
  assert.equal(audit.issues.length, 100);
  assert.ok(audit.issues.every(i => i.kind === 'missing'));
  for (let i = 0; i < 513; i++) put(i + '.jar', jar(mod('app' + i) + need('app' + i, 'unknown', 'mandatory=true')), b);
  const truncated = (await request({ id: b })).audit;
  assert.equal(truncated.incomplete, true);
  assert.equal(truncated.scanned, 512);
  assert.equal(truncated.declared, 512);
  assert.equal(truncated.issuesTotal, 512);
  assert.ok(truncated.issues.every(i => i.kind === 'uncertain'));
});

test('in-flight session or loader changes discard results, including an active receipt change', async t => {
  const { a, services, tokenStore, issue, request, put } = await fixture(t, 'forge');
  put('app.jar', jar(mod('app') + hard('ghost')));
  const mine = issue(a);
  const original = services.instances.get.bind(services.instances);
  let count = 0;
  const reader = t.mock.method(services.instances, 'get', id => {
    if (++count === 2) queueMicrotask(() => tokenStore.revoke(mine.sessionId));
    return original(id);
  });
  assert.equal((await request({ token: mine.token, status: 401 })).audit, undefined);
  reader.mock.restore();
  services.coreReceipts.getActive = () => ({ id: String(++count), provider: 'forge', gameVersion: '1.21.4' });
  assert.equal((await request({ status: 409 })).error.code, 'FORGE_AUDIT_CHANGED');
  services.coreReceipts.getActive = () => null;
  t.mock.method(services.instances, 'get', id => ({ ...original(id), loader: 'neoforge' }));
  assert.equal((await request({ status: 409 })).error.code, 'FORGE_AUDIT_UNSUPPORTED');
});

test('one worker with plugin checks, abort releases the slot, and replaced directories are not followed', async t => {
  const { a, b, services, dataDir, directory, request } = await fixture(t, 'forge', 'paper');
  const controller = new AbortController();
  const pending = auditForgeInstance(services, dataDir, a, controller.signal);
  await assert.rejects(auditPluginInstance(services, dataDir, b, controller.signal), { status: 429 });
  controller.abort();
  await assert.rejects(pending, { code: 'FORGE_AUDIT_UNAVAILABLE' });
  renameSync(directory(a), directory(a) + '-old');
  symlinkSync(directory(b), directory(a));
  for (let i = 0; i < 100; i++) {
    try { await auditForgeInstance(services, dataDir, a, new AbortController().signal); }
    catch (error) {
      if (error.status === 429) { await sleep(10); continue; }
      assert.equal(error.code, 'FORGE_AUDIT_CHANGED');
      assert.equal((await request({ status: 409 })).error.code, 'FORGE_AUDIT_CHANGED');
      return;
    }
    assert.fail('unexpected scan through a symlink');
  }
  assert.fail('worker not released');
});
