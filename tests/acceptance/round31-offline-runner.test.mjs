import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { preflightDenyAll, runBenignProbe, waitExitOrClose } from './round31/offline-runner.mjs';

test('Round31 offline runner: benign deny-all probe only; no game/bootstrap code', async () => {
  preflightDenyAll();
  const probe = await runBenignProbe({ port: 36543 });
  assert.equal(probe.gameStarted, false);
  assert.equal(probe.result.bindLoopback, 'EPERM');
  assert.equal(probe.result.bindWildcard, 'EPERM');
  assert.equal(probe.result.outboundLoopback, 'EPERM');
  assert.equal(probe.result.outboundExternal, 'EPERM');
  // Error-path regression: spawn failure must resolve via error/close, not hang.
  const missing = spawn('/nonexistent/mc001-round31', ['x'], { stdio: ['ignore', 'pipe', 'pipe'] });
  const missingExit = await waitExitOrClose(missing, 2000);
  assert.ok(missingExit.code === 'ERROR' || missingExit.code === null || missingExit.code === -2, JSON.stringify(missingExit));
  const normal = spawn(process.execPath, ['-e', 'process.exit(0)'], { stdio: ['ignore', 'pipe', 'pipe'] });
  assert.equal((await waitExitOrClose(normal, 2000)).code, 0);
  console.log('ROUND31-OFFLINE-RUNNER ' + JSON.stringify({ probe: probe.result, gameStarted: false, httpBootstrap: false, bootstrapBuilders: false, errorPathResolved: true }));
});
