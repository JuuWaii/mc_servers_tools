// Round67: actual no-clobber whole-tree generation move in a synthetic temp root,
// using a fixed-name macOS renameatx_np(RENAME_EXCL) harness passed only an
// inherited directory fd 3. Real generation journal receives prepared ->
// old_moved -> new_installed; explicit precommit rollback is exercised. No DB,
// no game, no real instance/world/process, no product/native distribution.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { persistGenerationIntent, appendGenerationPhase, readGenerationPhases } from '../../backend/runtime/new-instance-generation-journal.js';

const ROOT = fileURLToPath(new URL('../../', import.meta.url));
const SRC = path.join(ROOT, 'tests/acceptance/round67-macos-generation-move.c');
const U = (n) => `01a00000-0000-7000-8000-${String(n).padStart(12, '0')}`;
function temp() { return fs.realpathSync(fs.mkdtempSync('/private/tmp/mc001-r67-move-')); }
function writeTree(dir, marker) {
  fs.mkdirSync(path.join(dir, 'world/region'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'server.jar'), `${marker}-jar`);
  fs.writeFileSync(path.join(dir, 'world/level.dat'), `${marker}-level`);
  fs.writeFileSync(path.join(dir, 'world/region/r.0.0.mca'), `${marker}-region`);
}
function readTree(dir) {
  return {
    jar: fs.readFileSync(path.join(dir, 'server.jar'), 'utf8'),
    level: fs.readFileSync(path.join(dir, 'world/level.dat'), 'utf8'),
    region: fs.readFileSync(path.join(dir, 'world/region/r.0.0.mca'), 'utf8'),
  };
}
function run(bin, rootFd, mode, extra = []) {
  const dirfd = fs.openSync(rootFd, 'r');
  try {
    const r = spawnSync(bin, [mode, ...extra], { stdio: ['ignore', 'pipe', 'pipe', dirfd], encoding: 'utf8' });
    let json = null; try { json = JSON.parse((r.stdout || '').trim()); } catch { /* absent */ }
    return { status: r.status, stdout: r.stdout, stderr: r.stderr, json };
  } finally { fs.closeSync(dirfd); }
}
function cleanup(root) {
  if (!root) return;
  try { fs.chmodSync(root, 0o755); } catch { /* ignore */ }
  fs.rmSync(root, { recursive: true, force: true });
}

test('Round67 actual whole-tree RENAME_EXCL move + journal phases + precommit rollback (synthetic only)', { skip: process.platform !== 'darwin' }, async () => {
  const tmp = temp(); const gen = path.join(tmp, 'gen'); const journalRoot = path.join(tmp, 'journal');
  fs.mkdirSync(gen); fs.mkdirSync(journalRoot);
  writeTree(path.join(gen, 'root'), 'OLD');
  writeTree(path.join(gen, 'new'), 'NEW');
  const marker = path.join(gen, '.owner');
  const markerBytes = 'mc001-r67-owned-temp-v1\n';
  const bin = path.join(tmp, 'move-probe');
  const compiled = spawnSync('clang', ['-O2', '-Wall', '-Wextra', '-mmacosx-version-min=13.0', '-o', bin, SRC], { encoding: 'utf8' });
  assert.equal(compiled.status, 0, compiled.stderr);
  const intent = { schemaVersion: 1, instanceId: U(1), nonce: U(9), oldGenerationId: U(2), newGenerationId: U(3), oldReceiptId: U(4), newReceiptId: U(5), phase: 'prepared' };
  const persisted = await persistGenerationIntent({ journalParent: journalRoot, intent });
  try {
    // Missing/invalid owned marker: harness fails closed before any move.
    let missing = run(bin, gen, 'old-to-oldgen');
    assert.equal(missing.status, 3); assert.equal(fs.existsSync(path.join(gen, 'root')), true);
    fs.writeFileSync(marker, 'WRONG-MARKER\n', { mode: 0o444 }); fs.chmodSync(marker, 0o444);
    let invalid = run(bin, gen, 'old-to-oldgen');
    assert.equal(invalid.status, 3); assert.equal(fs.existsSync(path.join(gen, 'root')), true);
    fs.chmodSync(marker, 0o644); fs.writeFileSync(marker, markerBytes); fs.chmodSync(marker, 0o444);
    // No arbitrary path args: fixed argc/mode only.
    const badArgs = spawnSync(bin, ['old-to-oldgen', '/tmp/arbitrary'], { encoding: 'utf8' });
    assert.equal(badArgs.status, 2);
    // No-clobber: pre-existing fixed destination is rejected with inode preservation.
    fs.mkdirSync(path.join(gen, 'oldgen')); fs.writeFileSync(path.join(gen, 'oldgen', 'occupied'), 'OCCUPIED');
    const blocked = run(bin, gen, 'old-to-oldgen');
    assert.equal(blocked.status, 0, blocked.stderr); assert.equal(blocked.json.result, 'eexist');
    assert.equal(readTree(path.join(gen, 'root')).jar, 'OLD-jar');
    assert.equal(fs.readFileSync(path.join(gen, 'oldgen', 'occupied'), 'utf8'), 'OCCUPIED');
    fs.rmSync(path.join(gen, 'oldgen'), { recursive: true, force: true });

    // prepared -> old_moved (whole old tree, same inode).
    const oldMove = run(bin, gen, 'old-to-oldgen');
    assert.equal(oldMove.status, 0, oldMove.stderr); assert.equal(oldMove.json.result, 'moved');
    assert.equal(oldMove.json.srcIno, oldMove.json.dstIno);
    assert.deepEqual(readTree(path.join(gen, 'oldgen')), { jar: 'OLD-jar', level: 'OLD-level', region: 'OLD-region' });
    assert.equal(fs.existsSync(path.join(gen, 'root')), false);
    const phase1 = await appendGenerationPhase({ journalParent: journalRoot, instanceId: intent.instanceId, nonce: intent.nonce, phase: 'old_moved', authority: persisted.authority });
    assert.equal(phase1.seq, 1); assert.equal(phase1.authorization, false);

    // old_moved -> new_installed (whole new tree).
    const newMove = run(bin, gen, 'new-to-root');
    assert.equal(newMove.status, 0, newMove.stderr); assert.equal(newMove.json.result, 'moved');
    assert.equal(newMove.json.srcIno, newMove.json.dstIno);
    assert.deepEqual(readTree(path.join(gen, 'root')), { jar: 'NEW-jar', level: 'NEW-level', region: 'NEW-region' });
    assert.deepEqual(readTree(path.join(gen, 'oldgen')), { jar: 'OLD-jar', level: 'OLD-level', region: 'OLD-region' });
    assert.equal(fs.existsSync(path.join(gen, 'new')), false);
    const phase2 = await appendGenerationPhase({ journalParent: journalRoot, instanceId: intent.instanceId, nonce: intent.nonce, phase: 'new_installed', authority: persisted.authority });
    assert.equal(phase2.seq, 2);
    const phases = await readGenerationPhases({ journalParent: journalRoot, instanceId: intent.instanceId, nonce: intent.nonce, authority: persisted.authority });
    assert.equal(phases.latestPhase, 'new_installed'); assert.equal(phases.authorization, false); assert.equal(phases.publicationAuthorized, false);
    assert.deepEqual(phases.phases.map((x) => x.phase), ['old_moved', 'new_installed']);

    // Explicit precommit rollback (no DB): root -> new, oldgen -> root.
    const rb1 = run(bin, gen, 'rollback-root-to-new');
    assert.equal(rb1.status, 0, rb1.stderr); assert.equal(rb1.json.result, 'moved');
    const rb2 = run(bin, gen, 'rollback-oldgen-to-root');
    assert.equal(rb2.status, 0, rb2.stderr); assert.equal(rb2.json.result, 'moved');
    assert.deepEqual(readTree(path.join(gen, 'root')), { jar: 'OLD-jar', level: 'OLD-level', region: 'OLD-region' });
    assert.deepEqual(readTree(path.join(gen, 'new')), { jar: 'NEW-jar', level: 'NEW-level', region: 'NEW-region' });
    assert.equal(fs.existsSync(path.join(gen, 'oldgen')), false);
    console.log('ROUND67-MOVE ' + JSON.stringify({ exclusive: true, existingTargetRejected: true, oldMoved: true, newInstalled: true, rollback: true, journalLatest: phases.latestPhase, authorization: false, noDb: true, noGame: true }));
  } finally {
    cleanup(tmp);
  }
});
