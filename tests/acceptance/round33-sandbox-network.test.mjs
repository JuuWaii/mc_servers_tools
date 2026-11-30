// Round33 benign exact-policy outbound/LAN denial proof. No game/JVM.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EXACT_SOURCE_PROFILE, FIXED_SERVER_PROPERTIES, PORT, validateExactPolicy, assertFixedConfig, acquirePortLock } from './round33/sandbox-policy.mjs';
const PROBE = new URL('./round33/sandbox-network-probe.mjs', import.meta.url).pathname;
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mc001-r33-net-'));
test('Round33 exact sandbox denies external/private outflow; exact bind; wildcard not claimed', async () => {
  validateExactPolicy();
  const releasePort = acquirePortLock(PORT);
  try {
    const root = path.join(tmp, 'root'); fs.mkdirSync(root);
    fs.writeFileSync(path.join(root, 'server.properties'), FIXED_SERVER_PROPERTIES);
    assertFixedConfig(root);
    const profile = path.join(tmp, 'exact.sb'); fs.writeFileSync(profile, EXACT_SOURCE_PROFILE);
    let r = null;
    for (let attempt = 0; attempt < 10; attempt++) {
      const child = spawn('/usr/bin/sandbox-exec', ['-f', profile, process.execPath, PROBE, String(PORT)], { stdio: ['ignore', 'pipe', 'pipe'] });
      let out = ''; let err = '';
      child.stdout.on('data', (b) => { out += b.toString(); }); child.stderr.on('data', (b) => { err += b.toString(); });
      const exit = await new Promise((resolve) => { const t = setTimeout(() => { child.kill('SIGKILL'); resolve('TIMEOUT'); }, 8000); child.once('exit', (c) => { clearTimeout(t); resolve(c); }); });
      assert.equal(exit, 0, err);
      const line = out.split('\n').find((x) => x.startsWith('RESULT ')); assert.ok(line, out);
      r = JSON.parse(line.slice('RESULT '.length));
      if (r.bindExact === 'SUCCESS') break;
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
    assert.equal(r.bindExact, 'SUCCESS', JSON.stringify(r));
    assert.ok(['EPERM', 'EACCES'].includes(r.outboundExternal), JSON.stringify(r));
    assert.ok(['EPERM', 'EACCES'].includes(r.outboundPrivate), JSON.stringify(r));
    assert.equal(typeof r.bindWildcard, 'string');
    // Explicitly do NOT assert wildcard denial: sandbox is not a kernel guarantee.
    console.log('ROUND33-SANDBOX-NET ' + JSON.stringify({ ...r, wildcardClaimedDenied: false, gameStarted: false }));
  } finally { releasePort(); fs.rmSync(tmp, { recursive: true, force: true }); }
});
