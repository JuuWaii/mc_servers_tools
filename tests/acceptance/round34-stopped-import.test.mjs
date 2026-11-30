// Round34: reuse the existing, already-tested R1 in-process loopback HTTP
// createApp import (no daemon, no game). No new live harness; exact test-only
// gates run before any EULA. This wrapper only reads R1 evidence.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const R1 = fileURLToPath(new URL('../sources/e2e/run-r1-readiness-negative-e2e.mjs', import.meta.url));
const execFileAsync = promisify(execFile);
test('Round34 stopped-only: existing R1 HTTP import/receipt/JDK17 gates; no EULA/game', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mc001-r34-r1-'));
  const evidence = path.join(tmp, 'r1-readiness-negative.json');
  try {
    let stdout = ''; let stderr = '';
    try {
      const home = path.join(tmp, 'home'); const tmpdir = path.join(tmp, 'tmp'); fs.mkdirSync(home, { recursive: true }); fs.mkdirSync(tmpdir, { recursive: true });
      const r = await execFileAsync(process.execPath, [R1], {
        cwd: fileURLToPath(new URL('../../', import.meta.url)),
        env: {
          PATH: '/usr/bin:/bin:/usr/sbin:/sbin', HOME: home, TMPDIR: tmpdir,
          LANG: 'en_US.UTF-8', LC_ALL: 'en_US.UTF-8', MC_EVIDENCE_OUT: evidence,
        },
        timeout: 60000,
        killSignal: 'SIGKILL',
        maxBuffer: 10 * 1024 * 1024,
      });
      stdout = r.stdout; stderr = r.stderr;
    } catch (error) {
      stdout = error.stdout ?? ''; stderr = error.stderr ?? '';
      assert.fail(`R1 wrapper failed (${error.code ?? error.signal ?? 'error'}): ${stdout}${stderr}${error.message}`);
    }
    assert.equal(typeof stdout, 'string');
    assert.equal(stderr.includes('R1 READINESS NEGATIVE FAIL'), false, stderr);
    const e = JSON.parse(fs.readFileSync(evidence, 'utf8'));
    assert.equal(e.externalNetworkUsed, false);
    assert.equal(e.loopbackHttpUsed, true);
    assert.equal(e.standaloneDaemonStarted, false);
    assert.equal(e.jdk.probe, 'java -version');
    assert.equal(e.jdk.major, 17);
    assert.match(e.jdk.version, /^17\./);
    assert.equal(e.eulaTouched, false);
    assert.equal(e.installerExecuted, false);
    assert.equal(e.launcherExecuted, false);
    assert.equal(e.gameStarted, false);
    assert.equal(e.activePreviewTouched, false);
    assert.equal(e.cache.sha256, 'c03fa6f39daa69ddf413c965a3a83084db746a7a138ce535a693293b5472d363');
    assert.equal(e.cache.size, 49150256);
    assert.equal(e.core.viaGenuineCoreWriteService, true);
    assert.equal(e.jdk.managed, 'temurin-17');
    assert.equal(e.eula.aUnaccepted, true);
    assert.equal(e.eula.bUnaccepted, true);
    assert.equal(e.eula.blocked, true);
    assert.equal(e.eligibilityA.eula, false);
    assert.equal(e.eligibilityA.eligibility, 'blocked');
    assert.equal(e.otherInstance.unchanged, true);
    console.log('ROUND34-STOPPED-IMPORT ' + JSON.stringify({ reusedR1: true, artifactSha: e.cache.sha256, jdkVersion: e.jdk.version, jdkProbe: e.jdk.probe, eulaTouched: e.eulaTouched, gameStarted: e.gameStarted, standaloneDaemonStarted: e.standaloneDaemonStarted, externalNetworkUsed: e.externalNetworkUsed, loopbackHttpUsed: e.loopbackHttpUsed }));
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
});
