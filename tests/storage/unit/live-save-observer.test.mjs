// Round34 unit tests for the storage live-save helper. No HTTP/game: the request
// closure and identity getter are mocked; exact Vanilla 1.20.4 lines are used.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { testDir } from '../helpers.mjs';
import { observeLiveVanillaSave, VANILLA_SAVE_ACK } from '../acceptance/live-save-observer.mjs';

const PREFIX = '[12:34:56] [Server thread/INFO]:';
function makeManager({ failFlush = true, staleFlush = false, failPost = false, flushLine = null } = {}) {
  let seq = 0;
  const lines = [];
  const commands = [];
  let saveOnAttempts = 0;
  let splitSaveOn = false;
  const push = (line) => lines.push({ seq: ++seq, stream: 'stdout', line, tsMs: Date.now() });
  const request = async (urlPath, opts = {}) => {
    const u = new URL(urlPath, 'http://manager');
    if (u.pathname.endsWith('/console')) {
      if (failPost) return { status: 500, body: { error: { code: 'POST_FAILED' } } };
      const command = opts.body?.command;
      commands.push(command);
      if (command === 'save-off') push(`${PREFIX} ${VANILLA_SAVE_ACK.saveOff}`);
      else if (command === 'save-all flush') {
        if (!failFlush) push(flushLine ?? `${PREFIX} ${VANILLA_SAVE_ACK.flush}`);
        else if (staleFlush) {
          // Deliberately return an old ACK as an out-of-window item in a later poll.
          lines.unshift({ seq: Math.max(1, seq), stream: 'stdout', line: `${PREFIX} ${VANILLA_SAVE_ACK.flush}`, tsMs: Date.now() });
        }
      } else if (command === 'save-on') {
        saveOnAttempts += 1;
        if (!splitSaveOn || saveOnAttempts > 1) push(`${PREFIX} ${VANILLA_SAVE_ACK.saveOn}`);
      }
      return { status: 200, body: { accepted: true } };
    }
    if (u.pathname.endsWith('/logs')) {
      const cursor = Number(u.searchParams.get('cursor') ?? 0);
      return { status: 200, body: { items: lines.filter((line) => line.seq > cursor || line.seq <= cursor), lastSeq: seq, firstSeq: lines[0]?.seq ?? 1 } };
    }
    throw new Error(`unexpected ${opts.method ?? 'GET'} ${urlPath}`);
  };
  return { request, commands, push, setSplitSaveOn: (v) => { splitSaveOn = v; } };
}
function identitySequence(list) {
  let i = 0;
  return async () => list[Math.min(i++, list.length - 1)];
}
const SAME = { pid: 4242, startText: 'Wed Nov 20 10:00:00 2026' };
const OTHER = { pid: 9999, startText: 'Wed Nov 20 10:01:00 2026' };

test('success: exact save-off→flush→save-on ACKs in order', async () => {
  const manager = makeManager({ failFlush: false });
  const evidence = await observeLiveVanillaSave({
    request: manager.request,
    instanceId: '00000000-0000-4000-8000-000000000001',
    readIdentity: identitySequence([SAME]),
    persistEvidence: false,
    timeoutMs: 300,
    pollMs: 5,
  });
  assert.equal(evidence.result, 'PASS');
  assert.deepEqual(manager.commands, ['save-off', 'save-all flush', 'save-on']);
  assert.equal(evidence.acks['save-off'].line, `${PREFIX} ${VANILLA_SAVE_ACK.saveOff}`);
  assert.equal(evidence.acks.flush.line, `${PREFIX} ${VANILLA_SAVE_ACK.flush}`);
  assert.equal(evidence.acks['save-on'].line, `${PREFIX} ${VANILLA_SAVE_ACK.saveOn}`);
  assert.equal(evidence.hotEnabled, false);
  assert.equal(evidence.gameStartedByHelper, false);
});

test('failure restores save-on only when owned + same live identity', async () => {
  const manager = makeManager({ failFlush: true });
  const err = await observeLiveVanillaSave({
    request: manager.request,
    instanceId: '00000000-0000-4000-8000-000000000002',
    readIdentity: identitySequence([SAME]),
    persistEvidence: false,
    timeoutMs: 80,
    pollMs: 5,
  }).catch((e) => e);
  assert.equal(err.code, 'LIVE_SAVE_ACK_TIMEOUT');
  assert.deepEqual(manager.commands, ['save-off', 'save-all flush', 'save-on']);
});

test('failure release evidence is persisted with wx and shows save-on confirmed', async () => {
  const manager = makeManager({ failFlush: true });
  const dir = testDir('round34-live-helper');
  const out = path.join(dir, 'evidence.json');
  await observeLiveVanillaSave({
    request: manager.request,
    instanceId: '00000000-0000-4000-8000-000000000003',
    readIdentity: identitySequence([SAME]),
    evidencePath: out,
    timeoutMs: 80,
    pollMs: 5,
  }).catch(() => {});
  const evidence = JSON.parse(fs.readFileSync(out, 'utf8'));
  assert.equal(evidence.result, 'FAIL');
  assert.equal(evidence.release.owned, true);
  assert.equal(evidence.release.attempted, true);
  assert.equal(evidence.release.confirmed, true);
  assert.equal(evidence.commands.at(-1).label, 'save-on-release');
  assert.equal(evidence.hotEnabled, false);
  assert.equal(evidence.gameStartedByHelper, false);
});

test('PID/startText replacement skips save-on release and records evidence', async () => {
  const manager = makeManager({ failFlush: true });
  const dir = testDir('round34-live-replaced');
  const out = path.join(dir, 'evidence.json');
  let replaced = false;
  setTimeout(() => { replaced = true; }, 20);
  const readIdentity = async () => (replaced ? OTHER : SAME);
  const err = await observeLiveVanillaSave({
    request: manager.request,
    instanceId: '00000000-0000-4000-8000-000000000004',
    readIdentity,
    evidencePath: out,
    timeoutMs: 80,
    pollMs: 5,
  }).catch((e) => e);
  assert.ok(['LIVE_SAVE_IDENTITY_CHANGED', 'LIVE_SAVE_ACK_TIMEOUT'].includes(err.code), err.code);
  assert.equal(manager.commands.includes('save-on'), false);
  const evidence = JSON.parse(fs.readFileSync(out, 'utf8'));
  assert.equal(evidence.release.owned, true);
  assert.equal(evidence.release.attempted, false);
  assert.equal(evidence.release.skipped, true);
});

test('exact grammar rejects generic/Paper lines (no false ACK)', async () => {
  const manager = makeManager({ failFlush: true });
  manager.push('[12:34:56] [Server thread/INFO]: <Steve> Saved the game');
  manager.push('[12:34:56 INFO]: Saved the game');
  const err = await observeLiveVanillaSave({
    request: manager.request,
    instanceId: '00000000-0000-4000-8000-000000000005',
    readIdentity: identitySequence([SAME]),
    persistEvidence: false,
    timeoutMs: 80,
    pollMs: 5,
  }).catch((e) => e);
  assert.equal(err.code, 'LIVE_SAVE_ACK_TIMEOUT');
});


test('stale seq outside new cursor is ignored; no false ACK', async () => {
  const manager = makeManager({ failFlush: true, staleFlush: true });
  const err = await observeLiveVanillaSave({
    request: manager.request,
    instanceId: '00000000-0000-4000-8000-000000000006',
    readIdentity: identitySequence([SAME]),
    persistEvidence: false,
    timeoutMs: 80,
    pollMs: 5,
  }).catch((e) => e);
  assert.equal(err.code, 'LIVE_SAVE_ACK_TIMEOUT');
});

test('POST status wrapper error is not ignored', async () => {
  const manager = makeManager({ failPost: true });
  const err = await observeLiveVanillaSave({
    request: manager.request,
    instanceId: '00000000-0000-4000-8000-000000000007',
    readIdentity: identitySequence([SAME]),
    persistEvidence: false,
    timeoutMs: 50,
    pollMs: 5,
  }).catch((e) => e);
  assert.equal(err.code, 'LIVE_SAVE_HTTP_ERROR');
});

test('save-on ack pending/timed out still triggers finally release retry', async () => {
  const manager = makeManager({ failFlush: false });
  manager.setSplitSaveOn(true);
  const err = await observeLiveVanillaSave({
    request: manager.request,
    instanceId: '00000000-0000-4000-8000-000000000008',
    readIdentity: identitySequence([SAME]),
    persistEvidence: false,
    timeoutMs: 80,
    pollMs: 5,
  }).catch((e) => e);
  assert.equal(err.code, 'LIVE_SAVE_ACK_TIMEOUT');
  assert.deepEqual(manager.commands, ['save-off', 'save-all flush', 'save-on', 'save-on']);
});

test('readIdentity error before any command causes no console call', async () => {
  const manager = makeManager({ failFlush: false });
  const err = await observeLiveVanillaSave({
    request: manager.request,
    instanceId: '00000000-0000-4000-8000-000000000009',
    readIdentity: async () => { throw Object.assign(new Error('identity source down'), { code: 'LIVE_SAVE_IDENTITY_UNAVAILABLE' }); },
    persistEvidence: false,
    timeoutMs: 50,
    pollMs: 5,
  }).catch((e) => e);
  assert.equal(err.code, 'LIVE_SAVE_IDENTITY_UNAVAILABLE');
  assert.deepEqual(manager.commands, []);
});


test('mandatory timestamp grammar: untimestamped exact message is rejected', async () => {
  const manager = makeManager({ failFlush: false, flushLine: `[Server thread/INFO]: ${VANILLA_SAVE_ACK.flush}` });
  const err = await observeLiveVanillaSave({
    request: manager.request,
    instanceId: '00000000-0000-4000-8000-00000000000a',
    readIdentity: identitySequence([SAME]),
    persistEvidence: false,
    timeoutMs: 80,
    pollMs: 5,
  }).catch((e) => e);
  assert.equal(err.code, 'LIVE_SAVE_ACK_TIMEOUT');
});

test('default evidence persistence is off (no repo/temp side effect) unless explicit', async () => {
  const manager = makeManager({ failFlush: false });
  const evidence = await observeLiveVanillaSave({
    request: manager.request,
    instanceId: '00000000-0000-4000-8000-00000000000b',
    readIdentity: identitySequence([SAME]),
    timeoutMs: 300,
    pollMs: 5,
  });
  assert.equal(evidence.result, 'PASS');
  assert.equal(evidence.evidencePath, undefined);
  // Explicit persistEvidence=true without path uses OS temp, never repo evidence dir.
  const manager2 = makeManager({ failFlush: false });
  const ev2 = await observeLiveVanillaSave({
    request: manager2.request,
    instanceId: '00000000-0000-4000-8000-00000000000c',
    readIdentity: identitySequence([SAME]),
    persistEvidence: true,
    timeoutMs: 300,
    pollMs: 5,
  });
  assert.ok(ev2.evidencePath.startsWith(os.tmpdir()), ev2.evidencePath);
  fs.rmSync(ev2.evidencePath, { force: true });
});
