// Benign sandbox exact LISTEN + parent lsof + non-loopback inbound challenge.
// No Java/Minecraft.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { EXACT_SOURCE_PROFILE, PORT, acquirePortLock, assertOnlyAllowedListener } from './round33/sandbox-policy.mjs';
const LISTENER = new URL('./round33/sandbox-listener.mjs', import.meta.url).pathname;

function nonLoopbackIPv4() {
  for (const list of Object.values(os.networkInterfaces())) for (const a of list ?? []) if (a.family === 'IPv4' && !a.internal) return a.address;
  return null;
}
function connect(host, port, timeoutMs = 1200) {
  return new Promise((resolve) => {
    const c = net.connect({ host, port });
    c.once('connect', () => { c.destroy(); resolve('CONNECTED'); });
    c.once('error', (e) => resolve(e.code ?? 'ERROR'));
    setTimeout(() => { c.destroy(); resolve('TIMEOUT'); }, timeoutMs).unref();
  });
}
test('Round33 sandbox exact LISTEN: parent lsof exact; non-loopback inbound not accepted', async () => {
  const releaseLock = acquirePortLock(PORT);
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mc001-r33-listen-'));
  let child = null;
  try {
    const profile = path.join(tmp, 'exact.sb'); fs.writeFileSync(profile, EXACT_SOURCE_PROFILE);
    let out = '';
    for (let attempt = 0; attempt < 10; attempt++) {
      child = spawn('/usr/bin/sandbox-exec', ['-f', profile, process.execPath, LISTENER, String(PORT)], { stdio: ['pipe', 'pipe', 'pipe'] });
      out = '';
      child.stdout.on('data', (b) => { out += b.toString(); });
      let exited = false;
      child.once('exit', () => { exited = true; });
      await new Promise((resolve) => {
        const t = setTimeout(resolve, 1500);
        child.stdout.on('data', () => { if (out.includes('READY')) { clearTimeout(t); resolve(); } });
      });
      if (!exited && out.includes('READY')) {
        try { assert.deepEqual(assertOnlyAllowedListener(child.pid), { pid: child.pid, names: [`127.0.0.1:${PORT}`], allowed: `127.0.0.1:${PORT}` }); break; }
        catch { /* retry */ }
      }
      try { child.kill('SIGKILL'); } catch { /* ignore */ }
      await new Promise((r) => child.once('exit', r));
      await new Promise((r) => setTimeout(r, 250));
      child = null;
    }
    assert.ok(child, 'sandbox listener could not acquire exact port');
    assert.equal(await connect('127.0.0.1', PORT), 'CONNECTED');
    const lan = nonLoopbackIPv4();
    if (lan) {
      const r = await connect(lan, PORT);
      assert.notEqual(r, 'CONNECTED', `non-loopback ${lan}:${PORT} must not connect`);
    }
    console.log('ROUND33-SANDBOX-LISTEN ' + JSON.stringify({ listenerPid: child.pid, exactLsof: true, loopbackConnect: true, nonLoopbackHost: lan, nonLoopbackInbound: lan ? 'rejected' : 'no-lan-ip', gameStarted: false }));
    if (!child.stdin.writableEnded) child.stdin.end('stop\n');
  } finally {
    if (child && child.exitCode === null) { try { if (!child.stdin.writableEnded) child.stdin.end('stop\n'); } catch { /* ignore */ } await new Promise((r) => { const t = setTimeout(() => { child.kill('SIGKILL'); r(); }, 2000); child.once('exit', () => { clearTimeout(t); r(); }); }); }
    fs.rmSync(tmp, { recursive: true, force: true });
    releaseLock();
  }
});
