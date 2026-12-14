import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const exec = promisify(execFile);
const root = fileURLToPath(new URL('../../', import.meta.url));

test('native installer transfer, cancellation, quarantine and exclusive publication with URLProtocol fixtures', {
  skip: process.platform !== 'darwin', timeout: 180_000,
}, async t => {
  const dir = await mkdtemp(join(await realpath(tmpdir()), 'blockisle-installer-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const bin = join(dir, 'test-installer');
  const chip = process.arch === 'arm64' ? 'arm64' : 'x86_64';
  const env = { PATH: '/usr/bin:/bin:/usr/sbin:/sbin', HOME: dir, CFFIXED_USER_HOME: dir, TMPDIR: dir };
  if (process.env.DEVELOPER_DIR) env.DEVELOPER_DIR = process.env.DEVELOPER_DIR;
  await exec('/usr/bin/xcrun', [
    'swiftc', '-O', '-swift-version', '5', '-target', chip + '-apple-macosx13.0',
    '-module-cache-path', join(dir, 'modules'), 'desktop/shell/ReleaseUpdate.swift',
    'desktop/shell/InstallerDownload.swift', 'tests/release/InstallerDownloadTests.swift', '-o', bin,
  ], { cwd: root, env, timeout: 140_000 });
  const recovery = await mkdtemp(join(dir, 'recovery-'));
  for (const stage of ['checkpoint', 'resume']) {
    await exec(bin, [stage], { cwd: recovery, env, timeout: 10_000 });
  }
  const { stdout } = await exec(bin, [], { cwd: dir, env, timeout: 15_000 });
  assert.match(stdout, /Installer offline checks passed/);
});
