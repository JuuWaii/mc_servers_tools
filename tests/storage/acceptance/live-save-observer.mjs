// Round34 live save observation helper (storage side).
//
// Called by runtime's real Vanilla 1.20.4 lifecycle harness *after* the game is
// already running. This helper never starts/stops/creates an instance, never
// enables hot routes, and never executes a JAR. It only sends console commands
// through the established authenticated HTTP closure and observes manager logs.
//
// Strict Vanilla 1.20.4 INFO grammar (official en_us facts):
//   [HH:MM:SS] [Server thread/INFO]: Automatic saving is now disabled
//   [HH:MM:SS] [Server thread/INFO]: Saved the game
//   [HH:MM:SS] [Server thread/INFO]: Automatic saving is now enabled
// Paper `[HH:MM:SS INFO]:` and generic `/Saved/` are intentionally rejected.
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

const INFO = /^\[\d{2}:\d{2}:\d{2}(?:\.\d+)?\]\s+\[Server thread\/INFO\]:\s*(.*?)\s*$/;
export const VANILLA_SAVE_ACK = Object.freeze({
  saveOff: 'Automatic saving is now disabled',
  flush: 'Saved the game',
  saveOn: 'Automatic saving is now enabled',
});

function nowMs() { return Date.now(); }
async function defaultSleep(ms) { await new Promise((resolve) => setTimeout(resolve, ms)); }

function bodyOf(result) {
  // Accept either parsed body directly or { status, body } from the HTTP closure.
  if (result && typeof result === 'object' && 'status' in result && 'body' in result) {
    if (Number(result.status) >= 400) {
      throw Object.assign(new Error(`HTTP ${result.status}`), { code: 'LIVE_SAVE_HTTP_ERROR', status: result.status, body: result.body });
    }
    return result.body;
  }
  return result;
}

async function currentIdentity(readIdentity) {
  const id = await readIdentity();
  if (!id || !Number.isInteger(id.pid) || typeof id.startText !== 'string' || !id.startText) {
    throw Object.assign(new Error('readIdentity must return {pid:integer,startText:string}'), { code: 'LIVE_SAVE_IDENTITY_UNAVAILABLE' });
  }
  return { pid: id.pid, startText: id.startText };
}

function sameIdentity(a, b) {
  return Boolean(a && b && a.pid === b.pid && a.startText === b.startText);
}

function isExactAck(line, expected) {
  const m = INFO.exec(String(line ?? ''));
  return Boolean(m && m[1] === expected);
}

/**
 * Observe a live Vanilla save protocol through an already-running manager.
 *
 * Live observer requires the timestamped Vanilla INFO form:
 *   [HH:MM:SS] [Server thread/INFO]: <exact message>
 * (no timestamp / Paper's [HH:MM:SS INFO]: are rejected).
 *
 * @param {{
 *   request: (urlPath: string, opts?: {method?: string, body?: unknown}) => Promise<any>,
 *   instanceId: string,
 *   readIdentity: () => Promise<{pid:number,startText:string}>,
 *   evidencePath?: string,
 *   evidenceDir?: string,
 *   timeoutMs?: number,
 *   pollMs?: number,
 *   sleep?: (ms:number) => Promise<void>,
 *   persistEvidence?: boolean,
 * }} opts
 * @returns {Promise<object>} evidence. By default no file is written; a caller
 *   must pass evidencePath or persistEvidence=true (then a temp dir is used unless
 *   evidenceDir/evidencePath is explicit), so tests never write into the repo.
 */
export async function observeLiveVanillaSave({
  request, instanceId, readIdentity, evidencePath = null, evidenceDir = null,
  timeoutMs = 20000, pollMs = 100, sleep = defaultSleep, persistEvidence = false,
} = {}) {
  assert.equal(typeof request, 'function', 'request callback required');
  assert.equal(typeof readIdentity, 'function', 'readIdentity callback required');
  assert.equal(typeof instanceId, 'string', 'instanceId required');
  const startedAt = new Date().toISOString();
  const evidence = {
    at: startedAt,
    slice: 'round34-live-vanilla-save-observation',
    instanceId,
    gameStartedByHelper: false,
    hotEnabled: false,
    executedJar: false,
    commands: [],
    acks: {},
    identity: { before: null, beforeRelease: null },
    release: { owned: false, attempted: false, skipped: false, confirmed: false },
    result: null,
  };
  let cursor = 0;
  let pauseAttempted = false;
  let saveOnAttempted = false;
  let saveOnConfirmed = false;
  let originalIdentity = null;
  let error = null;
  const assertSameLiveIdentity = async (label) => {
    // Observational guard only: no atomic PID/CAS guarantee until API offers one.
    const current = await currentIdentity(readIdentity);
    if (!sameIdentity(originalIdentity, current)) {
      throw Object.assign(new Error(`${label}: live process identity changed`), {
        code: 'LIVE_SAVE_IDENTITY_CHANGED', expected: originalIdentity, actual: current,
      });
    }
    return current;
  };
  const pollAck = async (expectMessage, label, { checkIdentity = true } = {}) => {
    const deadline = nowMs() + timeoutMs;
    while (nowMs() < deadline) {
      if (checkIdentity) await assertSameLiveIdentity(`${label}:poll`);
      const since = cursor;
      const body = bodyOf(await request(`/api/v1/instances/${encodeURIComponent(instanceId)}/logs?cursor=${since}`, { method: 'GET' }));
      const items = Array.isArray(body?.items) ? body.items : [];
      for (const item of items) {
        if (!Number.isInteger(item?.seq) || item.seq <= since || item.seq <= cursor) continue; // stale outside new cursor
        if (item?.stream === 'stdout' && isExactAck(item.line, expectMessage)) {
          cursor = item.seq;
          return { line: item.line, seq: item.seq, at: new Date().toISOString() };
        }
        if (item.seq > cursor) cursor = item.seq;
      }
      if (Number.isInteger(body?.lastSeq) && body.lastSeq > cursor && items.length === 0) cursor = body.lastSeq;
      await sleep(pollMs);
    }
    throw Object.assign(new Error(`${label} exact ack not observed`), { code: 'LIVE_SAVE_ACK_TIMEOUT', label });
  };
  const command = async (line, expectMessage, label) => {
    await assertSameLiveIdentity(`${label}:before-command`);
    if (label === 'save-off') pauseAttempted = true;
    if (label === 'save-on') saveOnAttempted = true;
    evidence.commands.push({ label, line, at: new Date().toISOString() });
    bodyOf(await request(`/api/v1/instances/${encodeURIComponent(instanceId)}/console`, { method: 'POST', body: { command: line } }));
    const ack = await pollAck(expectMessage, label);
    evidence.acks[label] = ack;
    if (label === 'save-on') saveOnConfirmed = true;
    return ack;
  };

  try {
    // Establish current manager log cursor and exact original process identity before any command.
    const initial = bodyOf(await request(`/api/v1/instances/${encodeURIComponent(instanceId)}/logs?cursor=0`, { method: 'GET' }));
    cursor = Number.isInteger(initial?.lastSeq) ? initial.lastSeq : 0;
    evidence.logCursorStart = cursor;
    originalIdentity = await currentIdentity(readIdentity);
    evidence.identity.before = originalIdentity;

    await command('save-off', VANILLA_SAVE_ACK.saveOff, 'save-off');
    await command('save-all flush', VANILLA_SAVE_ACK.flush, 'flush');
    await command('save-on', VANILLA_SAVE_ACK.saveOn, 'save-on');
    evidence.result = 'PASS';
  } catch (caught) {
    error = caught;
    evidence.error = { name: caught?.name, code: caught?.code, message: String(caught?.message ?? caught) };
    evidence.result = 'FAIL';
  } finally {
    // Release on any pause attempt without an exact confirmed save-on resume.
    // Only owned pauses, and only if the same live {pid,startText} is still present.
    const needsRelease = Boolean(error && pauseAttempted && !saveOnConfirmed);
    evidence.release.owned = needsRelease;
    if (needsRelease) {
      let beforeRelease = null;
      try {
        beforeRelease = await currentIdentity(readIdentity);
        evidence.identity.beforeRelease = beforeRelease;
        if (!sameIdentity(originalIdentity, beforeRelease)) {
          evidence.release.skipped = true;
          evidence.release.skipReason = 'identity_changed';
        } else {
          evidence.release.attempted = true;
          saveOnAttempted = true;
          evidence.commands.push({ label: 'save-on-release', line: 'save-on', at: new Date().toISOString() });
          bodyOf(await request(`/api/v1/instances/${encodeURIComponent(instanceId)}/console`, { method: 'POST', body: { command: 'save-on' } }));
          const ack = await pollAck(VANILLA_SAVE_ACK.saveOn, 'save-on-release');
          evidence.acks['save-on-release'] = ack;
          evidence.release.confirmed = true;
        }
      } catch (releaseError) {
        // readIdentity failure must not cause a console call; request/poll failures were already attempted.
        evidence.release.error = { name: releaseError?.name, code: releaseError?.code, message: String(releaseError?.message ?? releaseError) };
        if (!evidence.release.attempted) evidence.release.skipped = true;
        if (!evidence.release.skipReason) evidence.release.skipReason = releaseError?.code ?? 'release_failed';
      }
    } else if (error && saveOnConfirmed) {
      evidence.release.skipReason = 'save-on-confirmed';
    } else if (!error) {
      evidence.release.skipReason = 'success';
    } else {
      evidence.release.skipReason = 'no-owned-pause-attempt';
    }
    evidence.saveOnAttempted = saveOnAttempted;
    evidence.saveOnConfirmed = saveOnConfirmed;
    evidence.finishedAt = new Date().toISOString();
    const shouldPersist = persistEvidence === true || Boolean(evidencePath);
    if (shouldPersist) {
      // Never default into the repository: explicit path/dir or OS temp only.
      const dir = evidenceDir ?? (evidencePath ? path.dirname(evidencePath) : os.tmpdir());
      await mkdir(dir, { recursive: true });
      const out = evidencePath ?? path.join(dir, `round34-live-save-${new Date().toISOString().replace(/[:.]/g, '-')}-${randomBytes(3).toString('hex')}.json`);
      await writeFile(out, JSON.stringify(evidence, null, 2) + '\n', { flag: 'wx' });
      evidence.evidencePath = out;
    }
  }
  if (error) throw error;
  return evidence;
}
