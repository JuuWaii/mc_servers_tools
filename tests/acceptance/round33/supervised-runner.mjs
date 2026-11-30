// Round33 reviewed supervised runner boundary. startSupervised is held until
// Lead/QA approve; no test invokes it. Parent runs outside sandbox and monitors
// exact lsof; child bootstrap runs inside the exact documented policy.
import fs from 'node:fs';
import net from 'node:net';
import { validateExactPolicy, assertFixedConfig, PORT, acquirePortLock } from './sandbox-policy.mjs';

export const PROFILE = new URL('../../sources/fixtures/fabric-r5-loopback-network.sb', import.meta.url).pathname;

export async function prelaunchVerify(prep) {
  validateExactPolicy();
  assertFixedConfig(prep.root);
  const port = prep.port ?? PORT;
  const releasePortLock = acquirePortLock(port);
  try {
    await new Promise((resolve, reject) => {
      const s = net.createServer();
      s.once('error', () => reject(new Error('ROUND33_PRELAUNCH_PORT_BUSY')));
      s.listen({ host: '127.0.0.1', port }, () => s.close(() => resolve(true)));
    });
  } catch (error) { releasePortLock(); throw error; }
  return { fixedConfig: true, portFree: true, exactPolicy: true, gameStarted: false, port, releasePortLock };
}

export async function startSupervised() {
  // Deliberately no spawn/env/path code. Lead will implement the reviewed
  // bootstrap only after precise sealed prep + fixed profile + sanitized env.
  throw new Error('ROUND33_GAME_SUPERVISION_HELD_FOR_REVIEW');
}
