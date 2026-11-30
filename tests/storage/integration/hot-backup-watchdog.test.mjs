import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { testDir } from '../helpers.mjs';
import { spawnHotBackupWatchdog } from '../../../backend/runtime/hot-backup-watchdog.js';

const watchdogModule = new URL('../../../backend/runtime/hot-backup-watchdog.js', import.meta.url).href;
const fakeGame = `
  import { appendFileSync } from 'node:fs';
  import { createInterface } from 'node:readline';
  const receipts = process.argv[1];
  let saved = true;
  const record = message => appendFileSync(receipts, JSON.stringify({ pid: process.pid, message }) + '\\n');
  record('READY');
  const input = createInterface({ input: process.stdin });
  input.on('line', command => {
    if (command === 'mark') record('marked');
    if (command === 'save-off') { saved = false; record('Automatic saving is now disabled'); }
    if (command === 'save-all flush' && !saved) record('Saved the game');
    if (command === 'save-on' && !saved) { saved = true; record('Automatic saving is now enabled'); }
  });
  setTimeout(() => process.exit(77), 8000).unref();
`;

async function until(fn, timeoutMs = 5000) {
  const deadline = performance.now() + timeoutMs;
  do {
    const value = fn();
    if (value) return value;
    await delay(25);
  } while (performance.now() < deadline);
  throw new Error('Timed out waiting for fixture evidence');
}

function readReceipts(file) {
  if (!fs.existsSync(file)) return [];
  return fs.readFileSync(file, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line));
}

function live(pid) {
  try { process.kill(pid, 0); return true; }
  catch (error) { if (error.code !== 'ESRCH') throw error; return false; }
}

test('armed watchdog restores the same instance stdin after the controller is SIGKILLed', async () => {
  const receiptFile = path.join(testDir('watchdog-controller-crash'), 'game-receipts.jsonl');
  const controller = spawn(process.execPath, ['--input-type=module', '-e', `
    import { spawn } from 'node:child_process';
    import { spawnHotBackupWatchdog } from ${JSON.stringify(watchdogModule)};
    const game = spawn(process.execPath, ['--input-type=module', '-e', ${JSON.stringify(fakeGame)}, process.argv[1]], {
      stdio: ['pipe', 'ignore', 'ignore'],
    });
    const watchdog = spawnHotBackupWatchdog(game.stdin);
    if (!(await watchdog.waitUntilArmed())) throw Error('Watchdog did not arm');
    game.stdin.write('mark\\nsave-off\\nsave-all flush\\n');
  `, receiptFile], { stdio: ['ignore', 'ignore', 'inherit'] });
  const controllerExit = once(controller, 'exit');
  let gamePid;
  try {
    const before = await until(() => {
      const rows = readReceipts(receiptFile);
      gamePid = rows[0]?.pid;
      return rows.length >= 4 && rows;
    });
    assert.deepEqual(before, ['READY', 'marked', 'Automatic saving is now disabled', 'Saved the game']
      .map(message => ({ pid: gamePid, message })));
    assert.equal(live(gamePid), true);
    assert.equal(controller.kill('SIGKILL'), true);
    assert.deepEqual(await controllerExit, [null, 'SIGKILL']);
    assert.equal(live(controller.pid), false);
    const after = await until(() => {
      const rows = readReceipts(receiptFile);
      return rows.length > before.length && rows;
    });
    assert.deepEqual(after, [...before, { pid: gamePid, message: 'Automatic saving is now enabled' }]);
    await until(() => !live(gamePid));
  } finally {
    if (controller.exitCode === null && controller.signalCode === null) {
      controller.kill('SIGKILL');
      await controllerExit;
    }
    gamePid ??= readReceipts(receiptFile)[0]?.pid;
    if (gamePid && live(gamePid)) {
      const command = execFileSync('ps', ['-p', String(gamePid), '-o', 'command='], { encoding: 'utf8' });
      assert.ok(command.includes(receiptFile));
      process.kill(gamePid, 'SIGKILL');
      await until(() => !live(gamePid));
    }
  }
});

test('watchdog lease restores saving if the controller keeps the pipe open', async () => {
  const receiptFile = path.join(testDir('watchdog-lease'), 'game-receipts.jsonl');
  const game = spawn(process.execPath, ['--input-type=module', '-e', fakeGame, receiptFile], { stdio: ['pipe', 'ignore', 'ignore'] });
  const gameExit = once(game, 'exit');
  const watchdog = spawnHotBackupWatchdog(game.stdin, { leaseMs: 150 });
  try {
    assert.equal(await watchdog.waitUntilArmed(), true);
    game.stdin.write('save-off\n');
    await until(() => readReceipts(receiptFile).some(row => row.message === 'Automatic saving is now disabled'));
    watchdog.startLease();
    const resumed = await until(() => readReceipts(receiptFile).find(row => row.message === 'Automatic saving is now enabled'));
    assert.equal(resumed.pid, game.pid);
    assert.equal(game.stdin.writable, true);
    assert.equal(await watchdog.disarm(), false);
  } finally {
    await watchdog.rescue();
    game.stdin.end();
    await gameExit;
  }
});
