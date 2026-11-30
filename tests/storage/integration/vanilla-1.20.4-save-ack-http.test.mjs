// Round33 R4: normal (not hot) ProcessManager console path against a test-only
// vanilla 1.20.4 READY fixture using the exact official INFO line structure.
// No Minecraft/JAR execution, no hot route enable, no user data.
import test from 'node:test';
import assert from 'node:assert/strict';
import { bootTestBackend, startApp, closeApp, httpJson } from './http-boot.mjs';
import { startJavaReadyFixture, procStartText, ensureJavaFixtureCompiled } from './java-ready-fixture.mjs';

const VANILLA_1_20_4 = {
  saveOff: /^\[\d{2}:\d{2}:\d{2}\] \[Server thread\/INFO\]: Automatic saving is now disabled$/,
  flush: /^\[\d{2}:\d{2}:\d{2}\] \[Server thread\/INFO\]: Saved the game$/,
  saveOn: /^\[\d{2}:\d{2}:\d{2}\] \[Server thread\/INFO\]: Automatic saving is now enabled$/,
};

function seedProcess(pm, instanceId, fixture) {
  pm.children.set(instanceId, {
    child: fixture.child,
    args: ['-cp', 'java-fixture', 'ReadyFixture', 'vanilla-1.20.4'],
    jarSha256: null,
    stopping: false,
    startedAtMs: Date.now(),
  });
  fixture.child.stdout.on('data', (chunk) => pm.onChunk(instanceId, 'stdout', chunk));
  pm.db.prepare(`INSERT INTO instance_process (instance_id, pid, pgid, start_token, bound_java_path, started_at_ms, proc_start_text)
    VALUES (?,?,?,?,?,?,?)
    ON CONFLICT(instance_id) DO UPDATE SET pid=excluded.pid, start_token=excluded.start_token,
      bound_java_path=excluded.bound_java_path, started_at_ms=excluded.started_at_ms, proc_start_text=excluded.proc_start_text`)
    .run(instanceId, fixture.child.pid, null, 'r33-start-token', 'java-fixture', Date.now(), procStartText(fixture.child.pid));
}
function unseedProcess(pm, instanceId) {
  try { pm.children.delete(instanceId); } catch { /* ignore */ }
  try { pm.db.prepare('DELETE FROM instance_process WHERE instance_id = ?').run(instanceId); } catch { /* ignore */ }
}
async function waitLine(pm, instanceId, cursor, pattern, timeoutMs = 5000) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    const hit = pm.logBuffer(instanceId).since(cursor).find((e) => pattern.test(e.line));
    if (hit) return hit.line;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error(`line not observed: ${pattern}`);
}

test('vanilla 1.20.4 exact INFO save-off/flush/save-on via normal HTTP console + consoleCommand', async (t) => {
  await ensureJavaFixtureCompiled();
  const env = bootTestBackend('vanilla-save-ack');
  t.after(() => closeApp(env));
  const inst = env.instanceService.create({ name: 'Vanilla Save Ack', mcVersion: '1.20.4', core: 'vanilla' });
  const { base, token } = await startApp(env);
  const pm = env.services.processManager;
  // Product hot remains disabled; this is only the normal console path.
  const caps = await httpJson(base, token, 'GET', '/api/v1/storage');
  assert.equal(caps.body.storage.hotBackup, 'unsupported');

  const fixture = await startJavaReadyFixture('vanilla-1.20.4');
  try {
    await fixture.ready;
    seedProcess(pm, inst.id, fixture);
    const cursor = pm.logBuffer(inst.id).seq;
    for (const [command, pattern] of [
      ['save-off', VANILLA_1_20_4.saveOff],
      ['save-all flush', VANILLA_1_20_4.flush],
      ['save-on', VANILLA_1_20_4.saveOn],
    ]) {
      const res = await httpJson(base, token, 'POST', `/api/v1/instances/${inst.id}/console`, { command });
      assert.equal(res.status, 200, JSON.stringify(res.body));
      const line = await waitLine(pm, inst.id, cursor, pattern);
      assert.match(line, pattern);
    }
    // Normal ProcessManager.consoleCommand (not adapter/hot route) confirms same exact line.
    const confirmed = await pm.consoleCommand(inst.id, 'save-all flush', {
      expect: (line) => VANILLA_1_20_4.flush.test(line),
      timeoutMs: 2000,
    });
    assert.equal(confirmed.matched, true);
    assert.match(confirmed.line, VANILLA_1_20_4.flush);
  } finally {
    await fixture.stop();
    unseedProcess(pm, inst.id);
  }
});
