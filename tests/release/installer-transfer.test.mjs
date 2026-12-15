import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const run = promisify(execFile);
const cwd = fileURLToPath(new URL('../../', import.meta.url));

test('the Mac updater can pause and retry a saved transfer without overlapping work', {
  skip: process.platform !== 'darwin', timeout: 180000,
}, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'blockisle-transfer-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const program = join(dir, 'transfer-tests');
  const chip = process.arch === 'arm64' ? 'arm64' : 'x86_64';
  await run('/usr/bin/xcrun', [
    'swiftc', '-swift-version', '5', '-target', chip + '-apple-macosx13.0',
    'desktop/shell/ReleaseUpdate.swift', 'desktop/shell/InstallerDownload.swift', 'desktop/shell/InstallerTransfer.swift',
    'desktop/shell/UpdatePanel.swift', 'tests/release/InstallerTransferTests.swift', '-o', program,
  ], { cwd, timeout: 145000 });
  const { stdout } = await run(program, [], { cwd: dir, timeout: 25000 });
  assert.match(stdout, /Installer reconnect countdown, ordered checkpoints, pause and exhaustion passed/);
  assert.match(stdout, /Installer progress, pause, single writer, private retry and cleanup passed/);
});
