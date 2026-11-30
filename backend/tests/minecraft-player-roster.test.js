import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseMinecraftRoster, playerActionCommand } from '../runtime/minecraft-player-roster.js';

const parse = (line, stream = 'stdout') => parseMinecraftRoster({ line, stream });

test('roster requires an owned stdout console line, complete names and exact count', () => {
  assert.deepEqual(parse('[12:34:56] [Server thread/INFO]: There are 2 of a max of 20 players online: Alice, Bob_1'),
    { online: 2, max: 20, players: ['Alice', 'Bob_1'], reason: null });
  assert.deepEqual(parse('[12:34:56 INFO]: There are 0/20 players online: '),
    { online: 0, max: 20, players: [], reason: null });
  assert.deepEqual(parse('[12:34:56] [Server thread/INFO] [minecraft/DedicatedServer]: There are 1 of a max of 20 players online: Alice'),
    { online: 1, max: 20, players: ['Alice'], reason: null });
  assert.equal(parse('[12:34:56] [Server thread/INFO]: <Alice> There are 0 of a max of 20 players online:'), null);
  assert.equal(parse('[12:34:56] [Other thread/INFO]: There are 0 of a max of 20 players online:'), null);
  assert.equal(parse('[12:34:56] [Server thread/INFO]: There are 0 of a max of 20 players online:', 'stderr'), null);
  assert.equal(parse('[Server thread/INFO]: There are 2 of a max of 20 players online: Alice'), null);
  assert.equal(parse('[Server thread/INFO]: There are 2 of a max of 20 players online: Alice, ALICE'), null);
  assert.equal(parse('[Server thread/INFO]: There are 1 of a max of 20 players online: Alice, Bob'), null);
});

test('typed player mutations always target one literal account in one command', () => {
  for (const action of ['op', 'deop', 'ban', 'pardon', 'kick']) {
    assert.equal(playerActionCommand({ action, player: 'Bob_1' }), action + ' Bob_1');
  }
  assert.equal(playerActionCommand({ action: 'kick', player: 'Bob_1', reason: '  团队测试  ' }), 'kick Bob_1 团队测试');
  for (const input of [
    { action: 'stop', player: 'Alice' }, { action: 'op', player: '@a' },
    { action: 'ban', player: 'Alice Bob' }, { action: 'pardon', player: 'Alice', reason: 'new' },
    { action: 'kick', player: 'Alice', reason: 'foo\nstop' }, { action: 'kick', player: 'Alice', reason: 'x'.repeat(161) },
  ]) assert.equal(playerActionCommand(input), null);
});
