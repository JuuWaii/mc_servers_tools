// Round33 prelaunch policy verification + supervised runner held. No game.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { validateExactPolicy, assertFixedConfig, PORT } from './round33/sandbox-policy.mjs';
import { prelaunchVerify, startSupervised } from './round33/supervised-runner.mjs';

test('Round33 prelaunch exact config/policy/port and supervised game runner held', async () => {
  validateExactPolicy();
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mc001-r33-prelaunch-'));
  let verified = null;
  try {
    fs.writeFileSync(path.join(root, 'server.properties'), `server-ip=127.0.0.1\nserver-port=${PORT}\nonline-mode=false\nenable-rcon=false\nenable-query=false\n`);
    assertFixedConfig(root);
    for (let i = 0; i < 20; i++) {
      try { verified = await prelaunchVerify({ root, port: PORT }); break; } catch (e) { if (!/PORT_BUSY/.test(e.message) || i === 19) throw e; await new Promise((r) => setTimeout(r, 250)); }
    }
    assert.equal(verified.fixedConfig, true);
    assert.equal(verified.portFree, true);
    assert.equal(verified.exactPolicy, true);
    assert.equal(verified.gameStarted, false);
    assert.equal(typeof verified.releasePortLock, 'function');
    await assert.rejects(() => startSupervised({ prep: { root, port: PORT } }), /ROUND33_GAME_SUPERVISION_HELD_FOR_REVIEW/);
    assert.throws(() => assertFixedConfig(root + '/missing'));
  } finally { verified?.releasePortLock?.(); fs.rmSync(root, { recursive: true, force: true }); }
  console.log('ROUND33-PRELAUNCH ' + JSON.stringify({ fixedConfig: true, exactPolicy: true, portFree: true, supervisedRunnerHeld: true, gameStarted: false }));
});
