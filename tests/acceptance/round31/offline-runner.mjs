// Round31 landing scope: benign all-network-denied probe + policy only.
// No game bootstrap, no direct Java diagnostic, no live start code.
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { DENY_ALL_PROFILE, validateDenyAllPolicy, assertBindDenialCode } from './offline-policy.mjs';
import { makeOwnedBase, cleanupOwned } from '../round30/manager-delivery.mjs';

const SANDBOX = '/usr/bin/sandbox-exec';
const PROBE = new URL('./network-deny-probe.mjs', import.meta.url).pathname;
const MAX_CAPTURE = 64 * 1024;

export function preflightDenyAll() {
  if (!fs.existsSync(SANDBOX)) throw new Error('ROUND31_SANDBOX_UNAVAILABLE');
  validateDenyAllPolicy(DENY_ALL_PROFILE);
  return { sandbox: SANDBOX };
}
function boundedAppend(current, chunk) { return (current + chunk).slice(0, MAX_CAPTURE); }
export function waitExitOrClose(child, timeoutMs = 5000) {
  if (!child || child.exitCode !== null) return Promise.resolve({ code: child?.exitCode ?? null, signal: child?.signalCode ?? null });
  return new Promise((resolve) => {
    let settled = false;
    const finish = (value) => { if (settled) return; settled = true; clearTimeout(timer); resolve(value); };
    const timer = setTimeout(() => finish({ code: 'TIMEOUT', signal: null }), timeoutMs);
    child.once('exit', (code, signal) => finish({ code, signal }));
    child.once('close', (code, signal) => finish({ code, signal }));
    child.once('error', (error) => finish({ code: 'ERROR', signal: null, error: error.message }));
  });
}

export async function runBenignProbe({ port = 36543, timeoutMs = 8000 } = {}) {
  preflightDenyAll();
  const owned = makeOwnedBase();
  let child = null;
  try {
    const profile = path.join(owned.base, 'deny-all.sb');
    fs.writeFileSync(profile, DENY_ALL_PROFILE, { mode: 0o600 });
    child = spawn(SANDBOX, ['-f', profile, process.execPath, PROBE, String(port)], { stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '', err = ''; let spawnError = null; let timedOut = false;
    child.stdout.on('data', (b) => { out = boundedAppend(out, b.toString()); });
    child.stderr.on('data', (b) => { err = boundedAppend(err, b.toString()); });
    child.once('error', (e) => { spawnError = e; });
    const timer = setTimeout(() => { timedOut = true; try { child.kill('SIGKILL'); } catch { /* ignore */ } }, timeoutMs);
    const exit = await waitExitOrClose(child, timeoutMs + 2000);
    clearTimeout(timer);
    if (spawnError) throw new Error('ROUND31_PROBE_SPAWN_FAILED ' + spawnError.message);
    if (exit.error) throw new Error('ROUND31_PROBE_SPAWN_FAILED ' + exit.error);
    if (timedOut || exit.code === 'TIMEOUT') throw new Error('ROUND31_PROBE_TIMEOUT');
    if (exit.code !== 0) throw new Error('ROUND31_PROBE_FAILED ' + err);
    const line = out.split('\n').find((x) => x.startsWith('RESULT '));
    if (!line) throw new Error('ROUND31_PROBE_NO_RESULT');
    const result = JSON.parse(line.slice('RESULT '.length));
    for (const k of ['bindLoopback', 'bindWildcard', 'outboundLoopback', 'outboundExternal']) assertBindDenialCode(result[k]);
    return { mode: 'benign-deny-all-probe', result, gameStarted: false, maxCaptureBytes: MAX_CAPTURE };
  } finally {
    if (child && child.exitCode === null) {
      try { child.kill('SIGKILL'); } catch { /* ignore */ }
      await waitExitOrClose(child, 3000);
    }
    cleanupOwned(owned.base, owned.token);
  }
}
