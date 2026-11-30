// Benign under-sandbox network probe only; never starts Java/Minecraft.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DENY_ALL_PROFILE, validateDenyAllPolicy, STRICT_DENY_CODES } from './round31/offline-policy.mjs';

const PROBE = new URL('./round31/network-deny-probe.mjs', import.meta.url).pathname;
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mc001-r31-probe-'));

test('Round31 deny-all benign probe: all network fails closed, no listener, no game', async () => {
  try {
    validateDenyAllPolicy();
    const profile = path.join(tmp, 'deny-all.sb');
    fs.writeFileSync(profile, DENY_ALL_PROFILE, { mode: 0o600 });
    const child = spawn('/usr/bin/sandbox-exec', ['-f', profile, process.execPath, PROBE, '36543'], { stdio: ['ignore', 'pipe', 'pipe'] });
    let out = ''; let err = '';
    child.stdout.on('data', (b) => { out += b.toString(); });
    child.stderr.on('data', (b) => { err += b.toString(); });
    const exit = await new Promise((resolve) => {
      const timer = setTimeout(() => { child.kill('SIGKILL'); resolve({ code: 'TIMEOUT' }); }, 8000);
      child.once('exit', (code, signal) => { clearTimeout(timer); resolve({ code, signal }); });
    });
    assert.equal(exit.code, 0, err);
    const line = out.split('\n').find((x) => x.startsWith('RESULT '));
    assert.ok(line, out);
    const r = JSON.parse(line.slice('RESULT '.length));
    for (const k of ['bindLoopback', 'bindWildcard', 'outboundLoopback', 'outboundExternal']) {
      assert.ok(STRICT_DENY_CODES.includes(r[k]), `${k}=${r[k]} must be EPERM/EACCES`);
    }
    assert.equal(fs.existsSync('/tmp/mc001-r31-game-listener'), false);
    console.log('ROUND31-DENY-PROBE ' + JSON.stringify({ ...r, gameStarted: false, processChildren: 0 }));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
