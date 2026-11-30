// Benign parent-side lsof monitor test. No manager/JVM/game.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { validateExactPolicy, assertFixedConfig, assertExactListener, ownedListenerNames, PORT, acquirePortLock } from './round33/sandbox-policy.mjs';

function spawnNode(code) { return spawn(process.execPath, ['-e', code], { stdio: ['pipe', 'pipe', 'pipe'] }); }
function waitExit(child, ms = 3000) {
  if (child.exitCode !== null) return Promise.resolve(child.exitCode);
  return new Promise((resolve) => { const t = setTimeout(() => { child.kill('SIGKILL'); resolve('TIMEOUT'); }, ms); child.once('exit', (c) => { clearTimeout(t); resolve(c); }); });
}
async function spawnReady(host) {
  for (let attempt = 0; attempt < 8; attempt++) {
    const child = spawnNode(`const net=require('net'); const s=net.createServer(); s.listen({host:'${host}',port:${PORT}},()=>{console.log('READY')}); process.stdin.once('data',()=>s.close(()=>process.exit(0)));`);
    let out = ''; child.stdout.on('data', (b) => { out += b.toString(); });
    await new Promise((resolve) => { const t = setTimeout(resolve, 800); child.stdout.on('data', () => { if (out.includes('READY')) { clearTimeout(t); resolve(); } }); });
    if (out.includes('READY')) return child;
    child.kill('SIGKILL'); await waitExit(child);
    await new Promise((r) => setTimeout(r, 250));
  }
  return null;
}
test('Round33 exact policy fixed config + parent lsof exact/wildcard detection; no game', async () => {
  validateExactPolicy();
  const releaseLock = acquirePortLock(PORT);
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mc001-r33-monitor-'));
  let exact = null; let wildcard = null;
  try {
    fs.writeFileSync(path.join(root, 'server.properties'), `server-ip=127.0.0.1\nserver-port=${PORT}\nonline-mode=false\nenable-rcon=false\nenable-query=false\n`);
    assertFixedConfig(root);
    exact = await spawnReady('127.0.0.1');
    assert.ok(exact, 'exact listener could not bind');
    assert.deepEqual(ownedListenerNames(exact.pid), [`127.0.0.1:${PORT}`]);
    assert.deepEqual(assertExactListener(exact.pid), { pid: exact.pid, names: [`127.0.0.1:${PORT}`], allowed: `127.0.0.1:${PORT}` });
    exact.stdin.end('x'); await waitExit(exact); exact = null;
    wildcard = await spawnReady('0.0.0.0');
    assert.ok(wildcard, 'wildcard listener could not bind');
    assert.deepEqual(ownedListenerNames(wildcard.pid), [`*:${PORT}`]);
    assert.throws(() => assertExactListener(wildcard.pid), /NOT_EXACT/);
    wildcard.stdin.end('x'); await waitExit(wildcard); wildcard = null;
    console.log('ROUND33-MONITOR ' + JSON.stringify({ exactPolicy: true, exactLsof: true, wildcardRejected: true, gameStarted: false }));
  } finally {
    for (const c of [exact, wildcard]) if (c && c.exitCode === null) { try { c.kill('SIGKILL'); } catch { /* ignore */ } await waitExit(c); }
    fs.rmSync(root, { recursive: true, force: true });
    releaseLock();
  }
});
