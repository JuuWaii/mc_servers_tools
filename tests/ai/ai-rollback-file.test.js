// R7 governed file rollback: exact route, bounded in-memory handles, identity/CAS.
// No external provider/credentials/profile; stub translator + temp roots only.
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createHash } from 'node:crypto';
import { closeSync, linkSync, mkdtempSync, realpathSync, mkdirSync, readFileSync, readdirSync, renameSync, symlinkSync, unlinkSync, writeFileSync, rmSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { handle } from '../../backend/ai/routes.mjs';
import { createRollbackStore } from '../../backend/ai/src/rollback-store.js';
import { createPlanStore, planFile, readSafePlanFile, writeSafeAtomic } from '../../backend/ai/src/pipeline.js';

const sha = (text) => createHash('sha256').update(text).digest('hex');
let stubCalls = 0;
const stubProvider = { __testOnly: true, resolve: (r) => r, translate: async (spec) => { stubCalls += 1; return spec.text.replace(/[\u4e00-\u9fff]/g, '译'); } };
const sessions = {
  admin: { actor: 's-admin', sessionId: 'sess-admin', scopes: ['operate'], instanceIds: null },
  limited: { actor: 's-limited', sessionId: 'sess-limited', scopes: ['operate'], instanceIds: ['inst-a'] },
  other: { actor: 's-other', sessionId: 'sess-other', scopes: ['operate'], instanceIds: null },
  noScope: { actor: 's-noscope', sessionId: 'sess-noscope', scopes: ['read'], instanceIds: null },
  scopeOnly: { actor: 's-scopeonly', sessionId: 'sess-scopeonly', scope: ['operate'], instanceIds: null },
};

let fixtureSeq = 0;
function fixture() {
  const seq = ++fixtureSeq;
  for (const [name, session] of Object.entries(sessions)) session.sessionId = `sess-${name}-${seq}`;
  const base = mkdtempSync(join(tmpdir(), 'mc-ai-rollback-'));
  const rootA = join(base, 'A'); const rootB = join(base, 'B'); mkdirSync(rootA); mkdirSync(rootB);
  writeFileSync(join(rootA, 'config.json'), JSON.stringify({ motd: '欢迎 %s 来到服务器', 'max-players': 20 }, null, 2) + '\n');
  writeFileSync(join(rootB, 'config.json'), JSON.stringify({ motd: '欢迎', 'max-players': 10 }, null, 2) + '\n');
  return { base, rootA, rootB, overlayDir: join(base, 'overlay') };
}
function start(f) {
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    const session = sessions[req.headers['x-test-actor']];
    const claimed = await handle({
      req, res, url, session, parts: url.pathname.split('/').slice(1),
      services: { translator: stubProvider, instanceService: { rootFor: (id) => ({ 'inst-a': f.rootA, 'inst-b': f.rootB })[id] } },
      config: { ai: { overlayDir: f.overlayDir, timeoutMs: 5000 } },
    });
    if (!claimed) res.writeHead(404).end();
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({
    base: `http://127.0.0.1:${server.address().port}`,
    close: () => new Promise((r) => server.close(r)),
  })));
}
const post = (base, path, actor, body) => fetch(base + path, {
  method: 'POST', headers: { 'content-type': 'application/json', 'x-test-actor': actor }, body: JSON.stringify(body),
});
async function applyFile(base, actor = 'admin') {
  const planned = await post(base, '/api/v1/ai/plan-file', actor, { instanceId: 'inst-a', relPath: 'config.json', type: 'json', targetLang: 'zh', confirmOutbound: true });
  const plannedText = await planned.clone().text();
  assert.equal(planned.status, 200, plannedText);
  const plan = JSON.parse(plannedText);
  const applied = await post(base, '/api/v1/ai/apply-file', actor, { planId: plan.planId, confirm: true, challenge: plan.consentChallenge });
  const appliedText = await applied.clone().text();
  assert.equal(applied.status, 200, appliedText);
  return { plan, applied: JSON.parse(appliedText) };
}

test('plan-file hazards are rejected before the stub provider is reached', async (t) => {
  const f = fixture(); const srv = await start(f);
  try {
    const path = join(f.rootA, 'config.json');
    const plan = () => post(srv.base, '/api/v1/ai/plan-file', 'admin', { instanceId: 'inst-a', relPath: 'config.json', type: 'json', targetLang: 'zh', confirmOutbound: true });
    const before = stubCalls;
    // final symlink
    unlinkSync(path); symlinkSync(join(f.rootB, 'config.json'), path);
    let res = await plan(); assert.equal(res.status, 400); assert.equal((await res.json()).error.code, 'SYMLINK_ESCAPE');
    // parent symlink
    unlinkSync(path); mkdirSync(join(f.rootB, 'dir')); writeFileSync(join(f.rootB, 'dir', 'config.json'), '{"motd":"你好"}');
    symlinkSync(join(f.rootB, 'dir'), join(f.rootA, 'linkdir'));
    res = await post(srv.base, '/api/v1/ai/plan-file', 'admin', { instanceId: 'inst-a', relPath: 'linkdir/config.json', type: 'json', targetLang: 'zh', confirmOutbound: true });
    assert.equal(res.status, 400);
    // hardlink (nlink=2)
    const source = join(f.rootA, 'copy.json'); writeFileSync(source, '{"motd":"你好"}'); linkSync(source, path);
    res = await plan(); assert.equal(res.status, 400); assert.equal((await res.json()).error.code, 'HARDLINK_REJECTED');
    // FIFO (nonblocking, rejected before provider)
    unlinkSync(path);
    try { execFileSync('mkfifo', [path], { stdio: 'ignore' }); } catch { t.skip('mkfifo unavailable'); return; }
    res = await plan(); assert.equal(res.status, 400); assert.equal((await res.json()).error.code, 'NOT_A_FILE');
    // invalid UTF-8
    unlinkSync(path); writeFileSync(path, Buffer.from([0xc3, 0x28]));
    res = await plan(); assert.equal(res.status, 400); assert.equal((await res.json()).error.code, 'INVALID_UTF8');
    // BOM is explicitly rejected (exact-byte rollback ambiguity)
    writeFileSync(path, Buffer.concat([Buffer.from([0xEF, 0xBB, 0xBF]), Buffer.from('{"motd":"你好"}')]));
    res = await plan(); assert.equal(res.status, 400); assert.equal((await res.json()).error.code, 'BOM_REJECTED');
    // supported plan max
    writeFileSync(path, Buffer.alloc(1024 * 1024 + 1, 0x61));
    res = await plan(); assert.equal(res.status, 400); assert.equal((await res.json()).error.code, 'FILE_TOO_LARGE');
    assert.equal(stubCalls, before, 'symlink/hardlink/fifo/invalid/oversize hooks never reach provider');
  } finally { await srv.close(); rmSync(f.base, { recursive: true, force: true }); }
});

test('apply rejects symlink/hardlink after plan and does not overwrite target', async () => {
  const f = fixture(); const srv = await start(f);
  try {
    const path = join(f.rootA, 'config.json');
    const before = readFileSync(path, 'utf8');
    const planned = await post(srv.base, '/api/v1/ai/plan-file', 'admin', { instanceId: 'inst-a', relPath: 'config.json', type: 'json', targetLang: 'zh', confirmOutbound: true });
    const plan = await planned.json();
    unlinkSync(path); symlinkSync(join(f.rootB, 'config.json'), path);
    const applySymlink = await post(srv.base, '/api/v1/ai/apply-file', 'admin', { planId: plan.planId, confirm: true, challenge: plan.consentChallenge });
    assert.equal(applySymlink.status, 400);
    assert.equal((await applySymlink.json()).error.code, 'SYMLINK_ESCAPE');
    assert.equal(readFileSync(join(f.rootB, 'config.json'), 'utf8').includes('欢迎'), true);

    const planned2 = await post(srv.base, '/api/v1/ai/plan-file', 'admin', { instanceId: 'inst-a', relPath: 'config.json', type: 'json', targetLang: 'zh', confirmOutbound: true });
    // The path is still a symlink: plan-file must fail before apply; make a normal file then hardlink it.
    assert.equal((await planned2.json()).error.code, 'SYMLINK_ESCAPE');
    unlinkSync(path); const source = join(f.rootA, 'copy.json'); writeFileSync(source, before); linkSync(source, path);
    const planned3 = await post(srv.base, '/api/v1/ai/plan-file', 'admin', { instanceId: 'inst-a', relPath: 'config.json', type: 'json', targetLang: 'zh', confirmOutbound: true });
    assert.equal(planned3.status, 400);
    assert.equal((await planned3.json()).error.code, 'HARDLINK_REJECTED');
  } finally { await srv.close(); rmSync(f.base, { recursive: true, force: true }); }
});

test('rollback rejects a hardlink/symlink target and never overwrites it', async () => {
  const f = fixture(); const srv = await start(f);
  try {
    const path = join(f.rootA, 'config.json');
    const { applied } = await applyFile(srv.base);
    const translated = readFileSync(path, 'utf8');
    const source = join(f.rootA, 'keep.json'); writeFileSync(source, translated); unlinkSync(path); linkSync(source, path);
    const res = await post(srv.base, '/api/v1/ai/rollback-file', 'admin', { runId: applied.runId });
    assert.equal(res.status, 400);
    assert.equal((await res.json()).error.code, 'HARDLINK_REJECTED');
    assert.equal(readFileSync(path, 'utf8'), translated);
  } finally { await srv.close(); rmSync(f.base, { recursive: true, force: true }); }
});

test('planFile rejects a translated result above the rollback read ceiling', async () => {
  await assert.rejects(planFile({ instanceId: 'inst-a', relPath: 'config.json', type: 'json', content: '{"motd":"Welcome"}', targetLang: 'zh', provider: 'stub', translator: async () => '译'.repeat(400000) }), { code: 'FILE_TOO_LARGE' });
});

test('atomic writer revalidates dev/ino/size/mtime just before rename and leaves target intact', () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'mc-ai-atomic-')));
  const target = join(root, 'config.json');
  writeFileSync(target, '{"motd":"original"}\n');
  const safe = readSafePlanFile(root, target);
  try {
    const concurrent = Buffer.from('{"motd":"concurrent"}\n');
    writeFileSync(target, concurrent);
    assert.throws(
      () => writeSafeAtomic(root, target, Buffer.from('{"motd":" translation "}\n'), safe.stat),
      (e) => e.code === 'FILE_RACE',
    );
    assert.deepEqual(readFileSync(target), concurrent, 'target not overwritten');
    assert.equal(readdirSync(root).some((name) => name.startsWith('.mc-ai-')), false, 'no temp leftover');
  } finally { closeSync(safe.fd); rmSync(root, { recursive: true, force: true }); }
});

test('apply-file output preserved; POST /rollback-file restores exact bytes and runId', async () => {
  const f = fixture(); const srv = await start(f);
  try {
    const before = readFileSync(join(f.rootA, 'config.json'), 'utf8');
    const bBefore = readFileSync(join(f.rootB, 'config.json'), 'utf8');
    const { applied } = await applyFile(srv.base);
    assert.equal(applied.applied, true);
    assert.equal(typeof applied.runId, 'string');
    assert.equal(applied.beforeHash, sha(before));
    assert.equal(applied.afterHash, sha(readFileSync(join(f.rootA, 'config.json'), 'utf8')));
    assert.equal('rollbackBytes' in applied, false, 'apply output preserved');
    const rolled = await post(srv.base, '/api/v1/ai/rollback-file', 'admin', { runId: applied.runId });
    assert.equal(rolled.status, 200);
    const body = await rolled.json();
    assert.equal(body.rolledBack, true);
    assert.equal(body.runId, applied.runId);
    assert.equal(body.restoredHash, sha(before));
    assert.equal(readFileSync(join(f.rootA, 'config.json'), 'utf8'), before);
    assert.equal(readFileSync(join(f.rootB, 'config.json'), 'utf8'), bBefore);
    assert.equal(JSON.stringify(body).includes(before), false, 'no source text in response');
  } finally { await srv.close(); rmSync(f.base, { recursive: true, force: true }); }
});

test('rollback is one-use; replay fails closed without touching bytes', async () => {
  const f = fixture(); const srv = await start(f);
  try {
    const before = readFileSync(join(f.rootA, 'config.json'), 'utf8');
    const { applied } = await applyFile(srv.base);
    assert.equal((await post(srv.base, '/api/v1/ai/rollback-file', 'admin', { runId: applied.runId })).status, 200);
    const afterFirst = readFileSync(join(f.rootA, 'config.json'), 'utf8');
    const replay = await post(srv.base, '/api/v1/ai/rollback-file', 'admin', { runId: applied.runId });
    assert.ok([404, 409].includes(replay.status));
    assert.equal(readFileSync(join(f.rootA, 'config.json'), 'utf8'), afterFirst);
    assert.equal(afterFirst, before);
  } finally { await srv.close(); rmSync(f.base, { recursive: true, force: true }); }
});

test('identity, ACL and operate scope are rechecked; failed identity does not consume run', async () => {
  const f = fixture(); const srv = await start(f);
  try {
    const { applied } = await applyFile(srv.base);
    assert.equal((await post(srv.base, '/api/v1/ai/rollback-file', 'other', { runId: applied.runId })).status, 404);
    assert.equal((await post(srv.base, '/api/v1/ai/rollback-file', 'admin', { runId: applied.runId })).status, 200);

    const limitedApplied = await applyFile(srv.base, 'limited');
    sessions.limited.instanceIds = [];
    assert.equal((await post(srv.base, '/api/v1/ai/rollback-file', 'limited', { runId: limitedApplied.applied.runId })).status, 403);
    sessions.limited.instanceIds = ['inst-a'];
    assert.equal((await post(srv.base, '/api/v1/ai/rollback-file', 'limited', { runId: limitedApplied.applied.runId })).status, 200);

    const scopeApplied = await applyFile(srv.base);
    sessions.admin.scopes = ['read'];
    assert.equal((await post(srv.base, '/api/v1/ai/rollback-file', 'admin', { runId: scopeApplied.applied.runId })).status, 403);
    sessions.admin.scopes = ['operate'];
    assert.equal((await post(srv.base, '/api/v1/ai/rollback-file', 'admin', { runId: scopeApplied.applied.runId })).status, 200);
  } finally {
    sessions.admin.scopes = ['operate']; sessions.limited.instanceIds = ['inst-a'];
    await srv.close(); rmSync(f.base, { recursive: true, force: true });
  }
});

test('concurrent file change is not overwritten; conflict consumes the run', async () => {
  const f = fixture(); const srv = await start(f);
  try {
    const { applied } = await applyFile(srv.base);
    const concurrent = JSON.stringify({ motd: 'concurrent', 'max-players': 99 }, null, 2) + '\n';
    writeFileSync(join(f.rootA, 'config.json'), concurrent);
    const conflict = await post(srv.base, '/api/v1/ai/rollback-file', 'admin', { runId: applied.runId });
    assert.equal(conflict.status, 409);
    assert.equal((await conflict.json()).error.code, 'ROLLBACK_CONFLICT');
    assert.equal(readFileSync(join(f.rootA, 'config.json'), 'utf8'), concurrent, 'no overwrite');
    assert.ok([404, 409].includes((await post(srv.base, '/api/v1/ai/rollback-file', 'admin', { runId: applied.runId })).status));
  } finally { await srv.close(); rmSync(f.base, { recursive: true, force: true }); }
});

test('concurrent rollback race has exactly one winner and restores once', async () => {
  const f = fixture(); const srv = await start(f);
  try {
    const before = readFileSync(join(f.rootA, 'config.json'), 'utf8');
    const { applied } = await applyFile(srv.base);
    const [a, b] = await Promise.all([
      post(srv.base, '/api/v1/ai/rollback-file', 'admin', { runId: applied.runId }),
      post(srv.base, '/api/v1/ai/rollback-file', 'admin', { runId: applied.runId }),
    ]);
    const statuses = [a.status, b.status].sort((x, y) => x - y);
    assert.equal(statuses.filter((s) => s === 200).length, 1);
    assert.equal(statuses.filter((s) => s === 404 || s === 409).length, 1);
    assert.equal(readFileSync(join(f.rootA, 'config.json'), 'utf8'), before);
  } finally { await srv.close(); rmSync(f.base, { recursive: true, force: true }); }
});

test('failed apply deletes the plan and its underlying plan-store entry', async () => {
  const f = fixture(); const srv = await start(f);
  try {
    const planned = await post(srv.base, '/api/v1/ai/plan-file', 'admin', { instanceId: 'inst-a', relPath: 'config.json', type: 'json', targetLang: 'zh', confirmOutbound: true });
    const plan = await planned.json();
    const concurrent = JSON.stringify({ motd: 'concurrent', 'max-players': 42 }, null, 2) + '\n';
    writeFileSync(join(f.rootA, 'config.json'), concurrent);
    const failed = await post(srv.base, '/api/v1/ai/apply-file', 'admin', { planId: plan.planId, confirm: true, challenge: plan.consentChallenge });
    assert.equal(failed.status, 400);
    assert.equal((await failed.json()).error.code, 'CONFLICT');
    const replay = await post(srv.base, '/api/v1/ai/apply-file', 'admin', { planId: plan.planId, confirm: true, challenge: plan.consentChallenge });
    assert.equal(replay.status, 404, 'plan entry deleted on apply failure');
    assert.equal(readFileSync(join(f.rootA, 'config.json'), 'utf8'), concurrent);
  } finally { await srv.close(); rmSync(f.base, { recursive: true, force: true }); }
});

test('plan store delete releases unconfirmed/confirmed plan memory', () => {
  const store = createPlanStore();
  const id = store.put({ instanceId: 'inst-a', relPath: 'config.json', rollbackBytes: 1 });
  store.confirm(id);
  assert.equal(store.get(id).instanceId, 'inst-a');
  assert.equal(store.delete(id), true);
  assert.throws(() => store.get(id), (e) => e.code === 'UNKNOWN_PLAN');
});

test('rollback root is rechecked before the one-use claim; root mismatch does not consume run', async () => {
  const f = fixture(); const srv = await start(f);
  try {
    const before = readFileSync(join(f.rootA, 'config.json'), 'utf8');
    const { applied } = await applyFile(srv.base);
    const moved = join(f.base, 'A-moved'); mkdirSync(moved);
    f.rootA = moved;
    const mismatch = await post(srv.base, '/api/v1/ai/rollback-file', 'admin', { runId: applied.runId });
    assert.equal(mismatch.status, 409);
    assert.equal((await mismatch.json()).error.code, 'INSTANCE_MISMATCH');
    f.rootA = join(f.base, 'A');
    assert.equal((await post(srv.base, '/api/v1/ai/rollback-file', 'admin', { runId: applied.runId })).status, 200);
    assert.equal(readFileSync(join(f.rootA, 'config.json'), 'utf8'), before);
  } finally { await srv.close(); rmSync(f.base, { recursive: true, force: true }); }
});

test('rollback body is exact {runId}; unknown keys/arrays fail without consuming run', async () => {
  const f = fixture(); const srv = await start(f);
  try {
    const { applied } = await applyFile(srv.base);
    const extra = await post(srv.base, '/api/v1/ai/rollback-file', 'admin', { runId: applied.runId, extra: 1 });
    assert.equal(extra.status, 400); assert.equal((await extra.json()).error.code, 'BAD_BODY');
    const array = await fetch(srv.base + '/api/v1/ai/rollback-file', { method: 'POST', headers: { 'content-type': 'application/json', 'x-test-actor': 'admin' }, body: '[]' });
    assert.equal(array.status, 400); assert.equal((await array.json()).error.code, 'BAD_BODY');
    assert.equal((await post(srv.base, '/api/v1/ai/rollback-file', 'admin', { runId: applied.runId })).status, 200);
  } finally { await srv.close(); rmSync(f.base, { recursive: true, force: true }); }
});

test('session.scope fallback is accepted consistently at apply and rollback', async () => {
  const f = fixture(); const srv = await start(f);
  try {
    const before = readFileSync(join(f.rootA, 'config.json'), 'utf8');
    const { applied } = await applyFile(srv.base, 'scopeOnly');
    assert.equal((await post(srv.base, '/api/v1/ai/rollback-file', 'scopeOnly', { runId: applied.runId })).status, 200);
    assert.equal(readFileSync(join(f.rootA, 'config.json'), 'utf8'), before);
  } finally { await srv.close(); rmSync(f.base, { recursive: true, force: true }); }
});

test('applying after same-path root replacement is 409 before any writer/capacity', async () => {
  const f = fixture(); const srv = await start(f);
  try {
    const planned = await post(srv.base, '/api/v1/ai/plan-file', 'admin', { instanceId: 'inst-a', relPath: 'config.json', type: 'json', targetLang: 'zh', confirmOutbound: true });
    const plan = await planned.json();
    const oldRoot = join(f.base, 'A-old'); renameSync(join(f.base, 'A'), oldRoot); mkdirSync(join(f.base, 'A'));
    const newContent = JSON.stringify({ motd: 'new-root', 'max-players': 1 }, null, 2) + '\n';
    writeFileSync(join(f.base, 'A', 'config.json'), newContent);
    const res = await post(srv.base, '/api/v1/ai/apply-file', 'admin', { planId: plan.planId, confirm: true, challenge: plan.consentChallenge });
    assert.equal(res.status, 409, await res.clone().text());
    assert.equal((await res.json()).error.code, 'INSTANCE_MISMATCH');
    assert.equal(readFileSync(join(f.base, 'A', 'config.json'), 'utf8'), newContent);
    assert.equal(readFileSync(join(oldRoot, 'config.json'), 'utf8').includes('欢迎'), true);
  } finally { await srv.close(); rmSync(f.base, { recursive: true, force: true }); }
});

test('backup directory symlink is rejected without creating dirs outside the root', async () => {
  const f = fixture(); const srv = await start(f);
  try {
    const planned = await post(srv.base, '/api/v1/ai/plan-file', 'admin', { instanceId: 'inst-a', relPath: 'config.json', type: 'json', targetLang: 'zh', confirmOutbound: true });
    const plan = await planned.json();
    const before = readFileSync(join(f.rootA, 'config.json'), 'utf8');
    const outside = join(f.base, 'outside'); mkdirSync(outside); symlinkSync(outside, join(f.rootA, '.mc'));
    const res = await post(srv.base, '/api/v1/ai/apply-file', 'admin', { planId: plan.planId, confirm: true, challenge: plan.consentChallenge });
    assert.equal(res.status, 400, await res.clone().text());
    assert.equal((await res.json()).error.code, 'SYMLINK_ESCAPE');
    assert.deepEqual(readdirSync(outside), []);
    assert.equal(readFileSync(join(f.rootA, 'config.json'), 'utf8'), before);
  } finally { await srv.close(); rmSync(f.base, { recursive: true, force: true }); }
});

test('rollback store is bounded/TTL and capacity reservations never evict existing runs', () => {
  let now = 1_000_000;
  const store = createRollbackStore({ ttlMs: 1000, maxEntries: 2, maxBytes: 10, clock: () => now });
  const r1 = store.reserve(4);
  assert.equal(store.commit(r1, { runId: 'run-1', rollback: async () => ({}) }), true);
  const r2 = store.reserve(4);
  assert.equal(store.commit(r2, { runId: 'run-2', rollback: async () => ({}) }), true);
  assert.equal(store.reserve(1), null, 'full capacity fails before apply rather than evicting');
  assert.equal(store.get('run-1').runId, 'run-1');
  now += 1001;
  assert.equal(store.get('run-1'), undefined, 'TTL prunes expired entries');
  assert.equal(store.size(), 0);
  const reservation = store.reserve(10);
  assert.equal(store.commit(reservation, { runId: 'run-3', rollback: async () => ({}) }), true);
  assert.equal(store.reserve(1), null, 'byte aggregate cap');
  assert.equal(store.get('run-3').runId, 'run-3');

  let now2 = 2_000_000;
  const store2 = createRollbackStore({ ttlMs: 1000, maxEntries: 5, maxBytes: 100, clock: () => now2 });
  const first = store2.reserve(1);
  const handle = { runId: 'run-a', rollback: async () => ({}) };
  assert.equal(store2.commit(first, handle), true);
  const duplicate = store2.reserve(1);
  assert.equal(store2.commit(duplicate, { runId: 'run-a', rollback: async () => ({}) }), false);
  assert.equal(store2.get('run-a').runId, 'run-a', 'duplicate never replaces existing');
  const invalid = store2.reserve(1);
  assert.equal(store2.commit(invalid, { runId: '', rollback: async () => ({}) }), false);
  const invalid2 = store2.reserve(1);
  assert.equal(store2.commit(invalid2, { runId: 'run-b' }), false);
  const expiring = store2.reserve(1);
  const expiringHandle = { runId: 'run-exp', rollback: async () => ({}) };
  assert.equal(store2.commit(expiring, expiringHandle), true);
  now2 += 1001;
  assert.equal(store2.get('run-exp'), undefined);
  assert.equal(store2.consume('run-exp', expiringHandle), false, 'claim time-checks expiry');
});
