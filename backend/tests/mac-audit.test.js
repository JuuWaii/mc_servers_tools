import test from 'node:test';
import assert from 'node:assert/strict';
import { linkSync, readFileSync, readdirSync, symlinkSync } from 'node:fs';
import { join } from 'node:path';
import { fixture, zip } from './fixtures/component-audit.js';

const cpuIntel = 0x01000007;
const cpuArm = 0x0100000c;
function thin(cpu) {
  const buffer = Buffer.alloc(32);
  buffer.writeUInt32LE(0xfeedfacf);
  buffer.writeUInt32LE(cpu, 4);
  return buffer;
}
const intel = thin(cpuIntel);
const arm = thin(cpuArm);
const archive = data => zip([['PRIVATE/INJECTED.dylib', data, { deflate: true }]]);
const at = id => '/instances/' + id + '/components/mac-audit';

function universal() {
  const bytes = Buffer.alloc(112);
  bytes.writeUInt32BE(0xcafebabe);
  bytes.writeUInt32BE(2, 4);
  for (const [index, cpu] of [cpuIntel, cpuArm].entries()) {
    const start = 8 + index * 20, offset = 48 + index * 32;
    bytes.writeUInt32BE(cpu, start);
    bytes.writeUInt32BE(offset, start + 8);
    bytes.writeUInt32BE(32, start + 12);
    thin(cpu).copy(bytes, offset);
  }
  return bytes;
}

test('local Mac scan accepts only an empty POST and the full local credential, never paired sessions', async t => {
  const { request, a, vanilla, issue, services } = await fixture(t, 'paper');
  const path = at(a);
  const meta = { method: 'GET', path: '/meta' };
  assert.equal((await request(meta)).capabilities.macComponentAudit, true);
  const token = issue(a, ['read', 'operate']).token;
  assert.equal((await request({ ...meta, token })).capabilities.macComponentAudit, undefined);
  await request({ path, token: null, status: 401 });
  await request({ path, token, status: 403 });
  await request({ path, method: 'GET', status: 405 });
  for (const body of [null, [], { path: 'PRIVATE' }, { nested: true }]) await request({ path, body, status: 400 });
  await request({ path, body: { file: 'x'.repeat(1024) }, status: 413 });
  await request({ path, query: '?file=PRIVATE', status: 400 });
  await request({ path: path + '/', status: 400 });
  assert.equal((await request({ path: at(vanilla), status: 409 })).error.code, 'MAC_AUDIT_UNSUPPORTED');
  await services.instanceLocks.withLock(a, { purpose: 'config-write' }, async () => {
    assert.equal((await request({ path, status: 409 })).error.code, 'MAC_AUDIT_BUSY');
  });
});

test('reports outer names and CPU counts without trusting labels, extracting entries, or modifying a plugin', async t => {
  const { request, a, b, directory, put, services, bus } = await fixture(t, 'paper', 'folia');
  const original = archive(intel);
  put('跨服地图-1.2.3.jar', original);
  put('Apple.JAR', zip([['x86_64/lib.JNILIB', arm]]));
  put('Both.jar', archive(universal()));
  put('Separate.jar', zip([['a.dylib', arm], ['b.dylib', intel]]));
  put('Pure.jar', zip([['Main.class', 'PRIVATE'], ['linux/x.so', intel]]));
  put('disabled.jar.disabled', archive(intel));
  put('.disabled.jar', archive(intel));
  put('Elsewhere.jar', archive(arm), b);
  const snapshot = () => [readdirSync(directory(a)), services.instances.get(a), bus.seq, services.audit.list().length];
  const before = snapshot();
  const { audit } = await request({ path: at(a) });
  assert.deepEqual(snapshot(), before);
  assert.deepEqual(readFileSync(join(directory(a), '跨服地图-1.2.3.jar')), original);
  assert.deepEqual([audit.scanned, audit.recognized, audit.skipped, audit.incomplete, audit.issuesTotal], [5, 5, 0, false, 4]);
  assert.deepEqual(audit.totals, { intelOnly: 1, armOnly: 1, both: 2, uncertain: 0 });
  assert.deepEqual(audit.issues.map(x => [x.name, x.group, x.arm, x.intel, x.universal]), [
    ['跨服地图-1.2.3', 'intelOnly', 0, 1, 0], ['Apple', 'armOnly', 1, 0, 0],
    ['Both', 'both', 0, 0, 1], ['Separate', 'both', 1, 1, 0],
  ]);
  assert.equal((await request({ path: at(b) })).audit.issues[0].name, 'Elsewhere');
});

test('reads one embedded JAR layer for Fabric and flags unreadable and deeper libraries without claiming a CPU', async t => {
  const { request, a, put } = await fixture(t);
  put('Included.jar', zip([['META-INF/jars/PRIVATE.jar', archive(intel), { deflate: true }]]));
  put('Deeper.jar', zip([['META-INF/jars/A.jar', zip([['B.jar', archive(intel)]])]]));
  put('Damaged.jar', zip([['A.dylib', arm], ['B.dylib', intel, { crc: 42 }]]));
  put('NotMach.jar', archive(Buffer.alloc(63)));
  const malformed = universal();
  malformed.writeUInt32BE(0xffffffff, 36);
  put('BadSlice.jar', archive(malformed));
  put('TooBig.jar', zip([['lib.dylib', arm, { claim: 16 * 1024 * 1024 + 1, deflate: true }]]));
  put('Ambiguous.jar', zip([['A.dylib', arm], ['A.dylib', intel]]));
  put('Broken.jar', Buffer.alloc(24));
  const { audit } = await request({ path: at(a) });
  assert.deepEqual([audit.scanned, audit.skipped, audit.incomplete], [8, 2, true]);
  assert.deepEqual(audit.totals, { intelOnly: 1, armOnly: 0, both: 0, uncertain: 5 });
  assert.equal(audit.issues[0].name, 'Included');
  assert.deepEqual(audit.issues.find(x => x.name === 'Damaged'), {
    name: 'Damaged', group: 'uncertain', intel: 0, arm: 1, universal: 0, unknown: 1, partial: true,
  });
});

test('keeps paths, control characters, linked files and JAR internals out of the response', async t => {
  const { request, a, directory, put } = await fixture(t, 'neoforge');
  put('PRIVATE\u202ehidden.jar', archive(intel));
  put('PRIVATE\nhidden.jar', archive(arm));
  put('PRIVATE-unsafe.jar', archive(arm));
  const file = name => join(directory(a), name);
  linkSync(file('PRIVATE-unsafe.jar'), file('PRIVATE-link.jar'));
  symlinkSync(file('PRIVATE-unsafe.jar'), file('PRIVATE-symlink.jar'));
  const { audit } = await request({ path: at(a) });
  assert.deepEqual([audit.scanned, audit.skipped, audit.incomplete], [5, 3, true]);
  assert.deepEqual(audit.issues.map(x => x.name), [null, null]);
});

test('limits the report to 100 entries and still counts all JARs, including late Intel findings', async t => {
  const { request, a, put } = await fixture(t, 'forge');
  for (let i = 0; i < 103; i++) put('Library' + i + '.jar', archive(arm));
  put('Last.jar', archive(intel));
  const { audit } = await request({ path: at(a) });
  assert.deepEqual([audit.scanned, audit.issuesTotal, audit.issues.length, audit.incomplete], [104, 104, 100, false]);
  assert.equal(audit.totals.armOnly, 103);
  assert.equal(audit.issues[0].name, 'Last');
});

test('does not publish outer names if local authority or service state changes during inspection', async t => {
  const { request, a, put, services, tokenStore } = await fixture(t);
  put('PRIVATE.jar', archive(arm));
  let valid = true;
  const original = services.instances.get.bind(services.instances);
  const verify = tokenStore.staticStore.verify.bind(tokenStore.staticStore);
  let reads = 0;
  t.mock.method(services.instances, 'get', id => {
    if (++reads === 2) queueMicrotask(() => { valid = false; });
    return original(id);
  });
  const check = t.mock.method(tokenStore.staticStore, 'verify', header => valid ? verify(header) : false);
  await request({ path: at(a), status: 401 });
  check.mock.restore();
  valid = true;
  reads = 0;
  services.isClosing = () => !valid;
  await request({ path: at(a), status: 403 });
});
