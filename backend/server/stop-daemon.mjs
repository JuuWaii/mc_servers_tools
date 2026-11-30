// Safe daemon stop: verify PID identity (start time + command + workspace)
// before signalling. Never trusts a bare pid file.
// Usage: node server/stop-daemon.mjs [--force] [--check]
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const DATA_DIR = process.env.MC001_DATA_DIR ? path.resolve(process.env.MC001_DATA_DIR) : null;
const FORCE = process.argv.includes('--force');
const CHECK_ONLY = process.argv.includes('--check');

function readIdentity(dir) {
  const file = path.join(dir, 'daemon.json');
  if (!fs.existsSync(file)) return null;
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

function psLine(pid) {
  try {
    const out = execFileSync('ps', ['-p', String(pid), '-o', 'lstart=,command='], { encoding: 'utf8' }).trim();
    if (!out) return null;
    const match = out.match(/^(.{24})\s+(.*)$/s);
    return match ? { lstart: match[1].trim(), command: match[2] } : { lstart: '', command: out };
  } catch {
    return null;
  }
}

function alive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

const dirs = [];
if (DATA_DIR) dirs.push(DATA_DIR);
else dirs.push(path.resolve(process.env.HOME ?? '/tmp', 'Library', 'Application Support', 'MC001'));

let identity = null;
for (const dir of dirs) {
  const candidate = readIdentity(dir);
  if (candidate) {
    identity = candidate;
    break;
  }
}
if (!identity) {
  console.error('[stop] no daemon.json found; refusing to guess a PID');
  process.exit(2);
}
const pid = Number(identity.pid);
if (!Number.isInteger(pid) || pid <= 0) {
  console.error('[stop] daemon.json has invalid pid');
  process.exit(2);
}
if (!alive(pid)) {
  console.log(`[stop] pid ${pid} is not running (stale identity file)`);
  process.exit(0);
}
const line = psLine(pid);
if (!line) {
  console.error(`[stop] cannot read process ${pid}; refusing`);
  process.exit(2);
}
const expectedCwd = identity.cwd ? path.resolve(identity.cwd) : null;
const commandMatches = line.command.includes('server/main.js') || line.command.includes(identity.entry ?? '');
const startMatches = !identity.lstart || line.lstart === identity.lstart;
const cwdMatches = expectedCwd
  ? execFileSync('lsof', ['-a', '-p', String(pid), '-d', 'cwd', '-Fn'], { encoding: 'utf8' }).includes(`n${expectedCwd}`)
  : true;
if (!commandMatches || !startMatches || !cwdMatches) {
  console.error('[stop] identity mismatch, refusing to signal', {
    pid,
    startMatches,
    commandMatches,
    cwdMatches,
    expected: { lstart: identity.lstart, cwd: expectedCwd, entry: identity.entry },
    actual: line,
  });
  process.exit(3);
}
console.log(`[stop] verified daemon pid=${pid} cwd=${expectedCwd} started=${line.lstart}`);
if (CHECK_ONLY) process.exit(0);

process.kill(pid, 'SIGTERM');
const deadline = Date.now() + 5000;
while (Date.now() < deadline && alive(pid)) {
  try {
    execFileSync('sleep', ['0.2']);
  } catch {
    /* ignore */
  }
}
if (alive(pid)) {
  if (!FORCE) {
    console.error('[stop] daemon still running after SIGTERM; use --force after re-checking identity');
    process.exit(4);
  }
  const recheck = psLine(pid);
  if (!recheck || recheck.lstart !== line.lstart) {
    console.error('[stop] identity changed before SIGKILL; refusing');
    process.exit(3);
  }
  process.kill(pid, 'SIGKILL');
  console.log('[stop] SIGKILL sent after re-verification');
} else {
  console.log('[stop] stopped');
}
