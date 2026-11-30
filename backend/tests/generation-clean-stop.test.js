import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { collectGenerationTreeBaseline } from '../runtime/generation-tree-baseline.js';
import { captureGenerationCleanStop, matchesStoppedGenerationTree } from '../runtime/generation-clean-stop.js';

test('clean stop accepts a saved synthetic world and rejects a subsequent write', async (t) => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'mc001-clean-stop-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const world = path.join(root, 'world');
  const logs = path.join(root, 'logs');
  fs.mkdirSync(world);
  fs.mkdirSync(logs);
  const chunk = path.join(world, 'r.0.0.fixture');
  fs.writeFileSync(chunk, 'first world state');
  fs.writeFileSync(chunk, 'world state after normal save');
  fs.writeFileSync(path.join(logs, 'console.log'), 'manager observed game exit');
  const proof = captureGenerationCleanStop(root, Date.now() - 1000);
  assert.ok(proof);
  const row = { root_json: proof.rootJson, cutoff_ms: proof.cutoffMs };
  assert.equal(matchesStoppedGenerationTree(row, await collectGenerationTreeBaseline({ root })), true);
  await delay(20);
  fs.writeFileSync(chunk, 'externally changed world');
  assert.equal(matchesStoppedGenerationTree(row, await collectGenerationTreeBaseline({ root })), false);
});
