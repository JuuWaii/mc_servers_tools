// Round33 exact documented localhost:36543 sandbox policy + parent lsof monitor.
// No game launch in this module; no wildcard permission claim.
import fs from 'node:fs';
import { pathToFileURL } from 'node:url';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';

export const PORT = 36543;
export const PROFILE_PATH = new URL('../../sources/fixtures/fabric-r5-loopback-network.sb', import.meta.url).pathname;
export const EXACT_SOURCE_PROFILE = fs.readFileSync(PROFILE_PATH, 'utf8');
export const EXPECTED_PROFILE_SHA256 = '90c7d6369139517a943de993e77deeb3fc0cc782b2acb1617ff061d31c813989';
export const FIXED_SERVER_PROPERTIES = 'server-ip=127.0.0.1\nserver-port=36543\nonline-mode=false\nenable-rcon=false\nenable-query=false\n';
export function validateExactPolicy(profile = EXACT_SOURCE_PROFILE) {
  if (createHash('sha256').update(profile).digest('hex') !== EXPECTED_PROFILE_SHA256) throw new Error('ROUND33_POLICY_HASH_MISMATCH');
  if (!/\(deny network\*\)/.test(profile)) throw new Error('ROUND33_POLICY_NO_DENY');
  if (!profile.includes('(allow network-bind (local tcp "localhost:36543"))')) throw new Error('ROUND33_POLICY_BIND');
  if (!profile.includes('(allow network-inbound (local tcp "localhost:36543"))')) throw new Error('ROUND33_POLICY_INBOUND');
  if (!profile.includes('(allow network-outbound (remote tcp "localhost:36543"))')) throw new Error('ROUND33_POLICY_OUTBOUND');
  if ((profile.match(/allow network/g) ?? []).length !== 3) throw new Error('ROUND33_POLICY_EXTRA_ALLOW');
  return { exact: true, port: PORT, wildcardPermissionClaim: false };
}
export function acquirePortLock(port = PORT, timeoutMs = 45000) {
  // Fixed-name mkdir is atomic. No automatic stale deletion: a stale lock is a
  // hard timeout, not something this helper may remove. Release only removes the
  // exact directory inode it acquired (dev/ino), never a successor's lock.
  const dir = path.join(os.tmpdir(), `.mc001-r33-port-${port}.lockdir`);
  const end = Date.now() + timeoutMs;
  for (;;) {
    try {
      fs.mkdirSync(dir, { mode: 0o700 });
      const identity = fs.lstatSync(dir);
      return () => {
        try {
          const now = fs.lstatSync(dir);
          if (now.isDirectory() && now.dev === identity.dev && now.ino === identity.ino) fs.rmdirSync(dir);
        } catch { /* already gone/changed */ }
      };
    } catch (e) {
      if (e.code !== 'EEXIST') throw e;
      if (Date.now() >= end) throw new Error('ROUND33_PORT_LOCK_TIMEOUT');
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
    }
  }
}
export function assertFixedConfig(root) {
  const file = root instanceof URL ? new URL('server.properties', root) : new URL('server.properties', pathToFileURL(path.resolve(root) + path.sep));
  const text = fs.readFileSync(file, 'utf8');
  if (text !== FIXED_SERVER_PROPERTIES) throw new Error('ROUND33_SERVER_PROPERTIES_NOT_SEALED');
  if (PORT < 30000 || PORT > 65535) throw new Error('ROUND33_PORT_NOT_HIGH');
  return { serverIp: '127.0.0.1', port: PORT, highPort: true, sealed: true };
}
function lsofNames(args) {
  try {
    const out = execFileSync('lsof', args, { encoding: 'utf8' });
    return out.split('\n').filter((x) => x.startsWith('n')).map((x) => x.slice(1));
  } catch { return []; }
}
export function ownedListenerNames(pid) {
  if (!Number.isInteger(pid) || pid <= 0) throw new Error('ROUND33_PID_INVALID');
  return lsofNames(['-nP', '-a', '-p', String(pid), '-iTCP', '-sTCP:LISTEN', '-Fn']);
}
export function allOwnedListenerNames(pid) {
  if (!Number.isInteger(pid) || pid <= 0) throw new Error('ROUND33_PID_INVALID');
  return lsofNames(['-nP', '-a', '-p', String(pid), '-iTCP', '-sTCP:LISTEN', '-Fn']);
}
export function assertOnlyAllowedListener(pid, allowedPort = PORT) {
  const names = allOwnedListenerNames(pid);
  if (names.length === 0) throw new Error('ROUND33_LISTENER_MISSING');
  const allowed = `127.0.0.1:${allowedPort}`;
  if (names.length !== 1 || names[0] !== allowed) throw new Error('ROUND33_LISTENER_NOT_EXACT ' + JSON.stringify(names));
  return { pid, names, allowed };
}
export function assertExactListener(pid, port = PORT) {
  return assertOnlyAllowedListener(pid, port);
}
export async function monitorExactListener({ pid, port = PORT, intervalMs = 50, durationMs = 30000, onSample = null } = {}) {
  const deadline = Date.now() + durationMs;
  while (Date.now() < deadline) {
    const sample = assertExactListener(pid, port);
    onSample?.(sample);
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  return true;
}
