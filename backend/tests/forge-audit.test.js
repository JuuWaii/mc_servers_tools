import assert from 'node:assert/strict';
import test from 'node:test';
import { auditForgeMetadata, validModId } from '../components/forge-audit.mjs';

const run = (record, ...other) => auditForgeMetadata({ records: [record, ...other], core: 'neoforge',
  gameVersion: '1.21.4', loaderVersion: '21.4.18', complete: true });
const record = (needs, modId = 'app', version = '1') => ({ modId, needs, version });
const check = (versionRange, found = '1.2.0', type = 'required') =>
  run(record([{ modId: 'lib', versionRange, type }]), record([], 'lib', found));
const clean = { incomplete: false, issuesTotal: 0, issues: [] };

test('numeric Maven bounds, inclusive singletons, disjoint unions and zero padding', () => {
  for (const range of [undefined, '', '*', '[1.2]', '[1.2.0.0]', '(,1.2]', '[1.2,)', '[1.2,1.2]',
    '[1.2, 1.10)', '(1.1,2.0)', '(,1.0],[1.2,)', '[1.0,1.3]']) {
    assert.deepEqual(check(range), clean, String(range));
  }
  for (const required of ['[1.10,)', '[1.2.1]', '(,1.2)', '(1.2,)', '[0,1.2)', '(,1.2),(1.2,2],[3,)']) {
    assert.deepEqual(check(required), { incomplete: false, issuesTotal: 1,
      issues: [{ kind: 'version', modId: 'app', dependency: 'lib', required, found: '1.2.0' }] });
    assert.deepEqual(check(required, '1.2.0', 'incompatible'), clean);
  }
  assert.equal(check('[1.0,2)', '1.2', 'incompatible').issues[0].kind, 'breaks');
  assert.equal(check('*', '1.0-beta', 'incompatible').issues[0].kind, 'breaks');
  assert.deepEqual(check('*', '1.0-beta'), clean);
});

test('unknown predicates, qualifiers, unsound intervals and private strings never become mismatches or displayed values', () => {
  for (const raw of ['[1..2]', '1.2', '>=1', '1.2-SNAPSHOT', '(1.2)', '[,1.2]', '[2,1]', '(1,1]',
    '[]', '(,)', '[2,3],[1,2]', '[1,2],', ' '.repeat(128) + '[1]', '[1,2]\nPRIVATE', '../PRIVATE',
    'https://PRIVATE', '[1,2.3.0-beta)', false, null, ['[1]'], {}]) {
    const audit = check(raw);
    assert.deepEqual(audit, { incomplete: true, issuesTotal: 1,
      issues: [{ kind: 'uncertain', modId: 'app', dependency: 'lib', found: '1.2.0' }] }, String(raw));
  }
  for (const actual of ['1.0+PRIVATE', '1.2-beta', '2..0', '1.0\n', '1.2/PRIVATE', null]) {
    assert.deepEqual(check('[2,)', actual).issues, [{ kind: 'uncertain', modId: 'app', dependency: 'lib', required: '[2,)' }]);
  }
  for (const id of ['x', '0a', 'Aaa', 'some-name', '../a', 'a'.repeat(65), 'ghp_' + 'x'.repeat(40), null, 2]) {
    assert.equal(validModId(id), false);
  }
  assert.equal(validModId('a_' + 'z'.repeat(62)), true);
});

test('only applicable hard server edges create cycles, and only cycle members are reported', () => {
  const edge = (modId, ordering, extra) => ({ modId, ordering, ...extra });
  const { issues } = run(
    record([edge('bb', 'BEFORE')], 'aa'),
    record([edge('cc', 'BEFORE')], 'bb'),
    record([edge('aa', 'BEFORE')], 'cc'),
    record([edge('aa', 'AFTER')], 'upstream'),
    record([edge('ee', 'AFTER')], 'dd'),
    record([edge('dd', 'BEFORE')], 'ee'),
    record([edge('gg', 'AFTER')], 'ff'),
    record([edge('ff', 'AFTER', { type: 'optional' })], 'gg'),
    record([edge('ii', 'BEFORE')], 'hh'),
    record([edge('hh', 'BEFORE', { side: 'CLIENT' })], 'ii'),
    record([edge('kk', 'NONE')], 'jj'),
    record([edge('jj', 'BEFORE')], 'kk'));
  assert.ok(issues.every(i => i.kind === 'cycle'));
  assert.deepEqual(issues.map(i => i.modId).sort(), ['aa', 'bb', 'cc']);
});

test('ambiguous providers, partial coverage and 1.21.1 support exceptions are not hard failures', () => {
  const rules = record([{ modId: 'lib' }, { modId: 'absent', type: 'optional' }, { modId: 'soft', type: 'discouraged' }]);
  assert.deepEqual(run(rules, record([], 'lib'), record([], 'lib')).issues, [
    { kind: 'duplicate', modId: 'lib' }, { kind: 'uncertain', modId: 'app', dependency: 'lib' }]);
  assert.deepEqual(auditForgeMetadata({ core: 'neoforge', complete: false, records: [rules] }).issues,
    [{ kind: 'uncertain', modId: 'app', dependency: 'lib' }]);
  const support = auditForgeMetadata({ core: 'forge', complete: true, gameVersion: '1.21.1', loaderVersion: '52.0.1',
    records: [record([{ modId: 'minecraft', mandatory: true, versionRange: '[1.21]' },
      { modId: 'forge', mandatory: true, versionRange: '[51,52)' }])] });
  assert.deepEqual(support.issues.map(i => i.kind), ['uncertain', 'uncertain']);
});
