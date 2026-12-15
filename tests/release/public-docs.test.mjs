// Check exactly the release files a reader can reach from the public README.
import assert from 'node:assert/strict';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import test from 'node:test';
import { VERSION } from '../../backend/core/config.js';

const root = resolve(import.meta.dirname, '../..');
const read = p => readFileSync(join(root, p), 'utf8');

test('the release links, application version and package locks agree', () => {
  for (const project of ['frontend', 'backend']) {
    const pkg = JSON.parse(read(project + '/package.json'));
    const lock = JSON.parse(read(project + '/package-lock.json'));
    assert.equal(pkg.version, VERSION);
    assert.equal(lock.version, VERSION);
    assert.equal(lock.packages[''].version, VERSION);
  }
  const urls = read('README.md').match(/https:\/\/github\.com\/JuuWaii\/mc_servers_tools\/releases\/download\/[^\s)"]+/g) ?? [];
  const base = 'https://github.com/JuuWaii/mc_servers_tools/releases/download/v' + VERSION + '/';
  const expected = ['arm64', 'x86_64'].map(arch => base + 'BlockIsle-' + VERSION + '-macos-' + arch + '.dmg');
  assert.deepEqual([...new Set(urls)].sort(), [...expected, base + 'BlockIsle-Check.html', base + 'BlockIsle-Mods.html', base + 'SHA256SUMS'].sort());
});

test('local navigation and screenshots in the guides exist in a fresh checkout', () => {
  const guides = ['README.md', 'README-AI.md', ...readdirSync(join(root, 'docs'))
    .filter(name => name.endsWith('.md')).map(name => 'docs/' + name)];
  for (const guide of guides) {
    const prose = read(guide).replace(/^```[\s\S]*?^```/gm, '');
    const matches = prose.matchAll(/(?:\]\(|(?:src|srcset|href)=")(?![a-z]+:|#)([^\s")#]+)/gi);
    for (const [, link] of matches) {
      const target = resolve(root, dirname(guide), decodeURIComponent(link));
      assert.ok(!relative(root, target).startsWith('..') && existsSync(target), guide + ' → ' + link);
    }
  }
});
