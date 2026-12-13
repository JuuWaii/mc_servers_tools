import assert from 'node:assert/strict';
import test from 'node:test';
import { auditFabricMetadata } from '../components/fabric-audit.mjs';

const mod = (id, fields = {}) => ({ schemaVersion: 1, id, __nested: false, version: '1.0.0', ...fields });
const audit = (records, options = {}) => auditFabricMetadata({
  gameVersion: '1.21.4', loaderVersion: '0.16.10', javaMajor: 21, complete: true, records, ...options,
});
const clean = { issues: [], issuesTotal: 0, incomplete: false };
const consumer = depends => mod('consumer', { depends });
const single = (found, required, key = 'depends') =>
  audit([mod('example', { [key]: { library: required } }), mod('library', { version: found })]);
const kinds = result => result.issues.map(row => row.kind);

test('top-level server mods only, optional declarations ignored, aliases inherit provider versions', () => {
  const api = Object.freeze(mod('library', { version: '1.10.0', environment: 'server',
    provides: Object.freeze(['old_name', 'old_name', 'library']), recommends: { optional: '*' },
    suggests: { extension: '*' }, conflicts: { consumer: '*' } }));
  const need = consumer({ old_name: '>=1.9', library: '1.x', minecraft: '1.21.*', java: '>=21', fabricloader: '^0.15' });
  assert.deepEqual(audit(Object.freeze([api, need])), clean);
  assert.deepEqual(audit([api, mod('other', { breaks: { old_name: '>=1.10' }, environment: '*' })]), {
    issues: [{ kind: 'breaks', modId: 'other', dependency: 'old_name', required: '>=1.10', found: '1.10.0' }],
    incomplete: false, issuesTotal: 1,
  });
  assert.deepEqual(audit([api, consumer({ missing_dependency: '*' })]).issues, [
    { kind: 'missing', modId: 'consumer', dependency: 'missing_dependency', required: '*' },
  ]);
});

test('disabled clients are never server roots; matching schema-1 dependencies are softened', () => {
  const client = mod('cosmetic', { environment: 'CLIENT', depends: { absent: '*' }, breaks: { consumer: '*' } });
  const nestedClient = mod('widget', { __nested: true, environment: 'client' });
  const check = audit([client, nestedClient, mod('consumer', { depends: { cosmetic: '1.x' }, breaks: { widget: '*' } })]);
  assert.deepEqual(check, { issuesTotal: 1, incomplete: false, issues: [{ kind: 'client-only', modId: 'cosmetic' }] });
  assert.deepEqual(kinds(audit([client, consumer({ cosmetic: '2.x' })])), ['client-only', 'uncertain']);
  assert.deepEqual(kinds(audit([{ ...client, provides: ['alias'] }, consumer({ alias: '*' })])), ['client-only', 'uncertain']);
  assert.deepEqual(kinds(audit([client, mod('cosmetic'), consumer({ cosmetic: '2.x' })])), ['version', 'client-only']);
});

test('only distinct active root records with the same real ID report duplicate once', () => {
  const copies = [mod('library'), mod('library', { version: '2' }), mod('library', { version: '3' })];
  const alias = mod('compat', { provides: ['library'] });
  const nested = mod('library', { __nested: true });
  assert.deepEqual(audit([...copies, alias, nested]).issues, [{ kind: 'duplicate', modId: 'library' }]);
  assert.deepEqual(audit([copies[0], alias, nested]), clean);
  assert.deepEqual(kinds(audit([...copies, consumer({ library: '2' })])), ['duplicate', 'uncertain']);
});

test('optional C2ME internals cannot impose Java 22 on a working Java 21 root; nested records can provide dependencies', () => {
  const optional = mod('c2me-opts-natives-math', { __nested: true, depends: { java: '>=22', nonexistent: '*' },
    breaks: { minecraft: '*' }, provides: ['mathlib'] });
  const root = mod('c2me', { depends: { minecraft: '1.21.4', java: '>=21' } });
  assert.deepEqual(audit([root, optional]), clean);
  assert.deepEqual(audit([root, optional, consumer({ mathlib: '1.0' })]), clean);
  const second = mod('mathlib', { __nested: true, version: '2' });
  assert.deepEqual(audit([optional, second, consumer({ mathlib: '>=1' })]), clean);
  for (const rule of [{ depends: { mathlib: '1' } }, { depends: { mathlib: '3' } }, { breaks: { mathlib: '*' } }]) {
    const result = audit([optional, second, mod('example', rule)]);
    assert.deepEqual(kinds(result), ['uncertain']);
    assert.equal(result.incomplete, true);
  }
  assert.deepEqual(kinds(audit([optional, mod('example', { breaks: { mathlib: '*' } })])), ['uncertain']);
});

test('Fabric numeric comparison, padded components, build metadata, wildcard prefixes and AND/OR semantics', () => {
  for (const [found, required] of [
    ['1', '1.0.0'], ['1.2.3+mc1.21.4', '=1.2.3+different'], ['1.2.10', '>1.2.9 <1.3'],
    ['1.2.3.4', '>=1.2.3.3'], ['1.2.3', ['<1', '>=1.2.2 <=1.2.3']], ['0.9', '^0.2'],
    ['1.2.99', '~1.2.1'], ['1.2.1', '=1.2.X'], ['1.2.0-beta.1', '1.2.x'], ['1.2.3', '1.x.x'],
    ['1.21.0-rc.2', '>=1.21- <1.21'], ['1.0.0', '>1.0-rc.42'], ['1.0-beta.11', '>1.0-beta.2'],
    ['1.0-beta.1', '>1.0-beta'], ['1.0-beta.a', '>1.0-beta.10'], ['1.0-alpha', '>1.0-ALPHA'],
    ['1.0-98765432109876543211', '>1.0-98765432109876543210'], ['opaque', '*'],
  ]) {
    assert.deepEqual(single(found, required), clean, JSON.stringify([found, required]));
    assert.deepEqual(kinds(single(found, required, 'breaks')), ['breaks']);
  }
  for (const [found, required] of [
    ['1.2', '>1.2.0'], ['1.2', '<1.2.0'], ['1.2.3.4', '1.2.3'], ['1.2.10', '<1.2.9'],
    ['1.21.4', '>=1.20 <1.21'], ['1.2', ['1.1', '1.3']], ['1.3', '~1.2'], ['1.1', '~1'],
    ['2', '^1.2.3'], ['1.1', '^1.2'], ['1.20.1', '1.2.x'], ['1.0-beta', '>=1.0'],
    ['1.0-beta.2', '>1.0-beta.11'], ['1.0-1', '>=1.0-alpha'], ['1.0', '<1.0+other'],
  ]) {
    assert.deepEqual(kinds(single(found, required)), ['version'], JSON.stringify([found, required]));
    assert.deepEqual(single(found, required, 'breaks'), clean);
  }
});

test('builtins: feature-level Java cannot decide patches; missing versions never manufacture facts', () => {
  for (const java of ['>=21', '>20', '^21', '<22', '21.x', ['=21.0.2', '>=21']]) {
    assert.deepEqual(audit([consumer({ java })]), clean, java);
  }
  for (const java of ['<21', '>=22', '=17', '^20', '>=21.0.1 <20']) {
    assert.deepEqual(kinds(audit([consumer({ java })])), ['version'], java);
  }
  for (const java of ['21', '=21.0', '<=21', '>21', '>=21.0.1', '21.0.x', '~21', '<21.1']) {
    assert.deepEqual(kinds(audit([consumer({ java })])), ['uncertain'], java);
  }
  const need = consumer({ minecraft: '1.20.x', fabricloader: '>=0.17', java: '>=22' });
  assert.deepEqual(audit([need]).issues.map(row => [row.kind, row.dependency, row.found]), [
    ['version', 'minecraft', '1.21.4'], ['version', 'fabricloader', '0.16.10'], ['version', 'java', '21'],
  ]);
  for (const gameVersion of [null, '24w12a', '1.21-pre1']) {
    const result = audit([need], { gameVersion, loaderVersion: null, javaMajor: null });
    assert.deepEqual(kinds(result), ['uncertain', 'uncertain', 'uncertain']);
    assert.equal(result.incomplete, true);
  }
});

test('unknown providers, unsupported predicates or incomplete scans never assert missing or version', () => {
  const need = consumer({ missing: '*', library: '2.x' });
  for (const extra of [null, {}, mod('a'), mod('INVALID'), mod('bad', { schemaVersion: 0 }),
    mod('broken', { environment: 'other' }), mod('broken', { provides: '../bad' }),
    mod('broken', { version: 42 }), mod('broken', { __nested: 'true' })]) {
    const result = audit([need, mod('library'), extra]);
    assert.equal(result.incomplete, true);
    assert.deepEqual(kinds(result), ['uncertain', 'uncertain']);
  }
  assert.deepEqual(kinds(audit([need, mod('library')], { complete: false })), ['uncertain', 'uncertain']);
  assert.deepEqual(audit([], { complete: false }), { ...clean, incomplete: true });
  for (const required of ['>=1.0 || <=0.9', '1.x.1', '~1.x', '==1', 'v1.2', '>= 2', '1-rc..1', '1..2',
    '>=2147483648', '>=2/../../bad', '1\n', {}, false, [], ['1', 5], Array(17).fill('1'), '1.'.repeat(250000)]) {
    const result = audit([consumer({ hidden: required })]);
    assert.deepEqual(result, { issues: [{ kind: 'uncertain', modId: 'consumer', dependency: 'hidden' }],
      issuesTotal: 1, incomplete: true });
  }
  assert.deepEqual(kinds(single('opaque', '>=1')), ['uncertain']);
});

test('untrusted metadata cannot inject code or expose names, paths, suffixes, links or arbitrary fields', () => {
  const secret = 'PRIVATE';
  const special = JSON.parse('{"__proto__":"*","bad/name":"*","https://example.invalid":"*","x\\n":"*"}');
  special['a'.repeat(64)] = '*';
  special['abcdefab-1234-9876-5432-abcdef123456'] = '*';
  Object.defineProperty(special, 'mymod', { enumerable: true, get() { assert.fail('evaluated metadata'); } });
  const result = audit([mod('consumer', { name: secret, depends: special, breaks: { library: '>=1.0+PRIVATE' } }),
    mod('library', { version: '2.0+PRIVATE' }), mod('bad/path'), mod('other', { depends: ['x'] })]);
  assert.equal(result.incomplete, true);
  assert.deepEqual(result.issues, [
    { kind: 'breaks', modId: 'consumer', dependency: 'library' },
    { kind: 'uncertain', modId: 'consumer', dependency: 'mymod' },
    { kind: 'uncertain', modId: 'other' },
  ]);
  assert.ok(!JSON.stringify(result).includes(secret));
});

test('bounded work and result priority preserve useful issues beyond the first hundred notices', () => {
  const clients = Array.from({ length: 200 }, (_, i) => mod('client_' + i, { environment: 'client' }));
  const result = audit([...clients, consumer({ absent: '*' }), mod('twice'), mod('twice')]);
  assert.equal(result.issuesTotal, 202);
  assert.equal(result.issues.length, 100);
  assert.deepEqual(kinds(result).slice(0, 3), ['duplicate', 'missing', 'client-only']);
  const rules = Object.fromEntries(Array.from({ length: 5000 }, (_, i) => ['dep_' + i, '*']));
  const limited = audit([consumer(rules)]);
  assert.equal(limited.incomplete, true);
  assert.equal(limited.issues.length, 100);
  assert.ok(limited.issuesTotal < Object.keys(rules).length);
  const huge = Array(1000000);
  const result2 = audit([consumer({ absent: '*' }), mod('library', { provides: huge })]);
  assert.deepEqual(kinds(result2), ['uncertain']);
  assert.equal(audit(huge).incomplete, true);
  const expensive = Array(16).fill(Array(8).fill('>=1.2.3-alpha.1').join(' '));
  const many = Object.fromEntries(Array.from({ length: 500 }, (_, i) => ['lib_' + i, expensive]));
  const budgeted = audit([consumer(many)]);
  assert.equal(budgeted.incomplete, true);
  assert.ok(budgeted.issuesTotal >= 100 && budgeted.issuesTotal < 500);
});
