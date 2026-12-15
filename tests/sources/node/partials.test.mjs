import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { linkSync, mkdirSync, readdirSync, renameSync, symlinkSync, writeFileSync } from 'node:fs';
import { chmod, link, lstat, mkdtemp, open, readFile, readdir, rm, symlink, truncate, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { ERRORS } from '../../../backend/core/errors.js';
import { rangeKey } from '../../../backend/sources/range-transfer.mjs';
import { TransferCenter, transferFor } from '../../../backend/sources/transfer-center.mjs';
import { checkpointDescription, checkpointLibrary } from '../../../backend/sources/transfer-checkpoint.mjs';
import { downloadWithRetries } from '../../../backend/sources/verified-transfer.mjs';
import { fixture, savedAfterPause, waitFor, MiB, url, data, digest } from '../transfer-fixture.mjs';

const TTL = 24 * 3600_000;
const total = 8 * MiB;
const conflict = { code: 'CONFLICT', status: 409 };
const allow = () => {};
const key = () => randomBytes(32).toString('hex');
const legacy = (size = total, next = 3) => ({ size, tag: '"privateETag"', parts: [{ start: 0, next, end: size }] });
const paths = (center, name) => ({
  part: join(center.store.root, name + '.part'), json: join(center.store.root, name + '.json'),
});
async function setup(t) {
  const root = await mkdtemp(join(tmpdir(), 'blockisle-inactive-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const center = new TransferCenter(root);
  await center.initialize();
  return center;
}
async function pair(center, saved = legacy(), name = key(), body = 'abc') {
  const { part, json } = paths(center, name);
  await writeFile(part, body, { mode: 0o600 });
  await writeFile(json, JSON.stringify(saved), { mode: 0o600 });
  return { name, part, json };
}
const items = async center => (await center.listPartials()).items;

test('extension changes only the private sidecar and retains the original sparse progress until exactly day seven', async t => {
  const center = await setup(t);
  const saved = { ...legacy(), parts: [{ start: 0, next: 3, end: MiB }, { start: MiB, next: MiB + 2, end: total }] };
  const { part, json, name } = await pair(center, saved);
  await truncate(part, MiB + 2);
  const earlier = new Date(Date.now() - TTL / 2);
  for (const path of [part, json]) await utimes(path, earlier, earlier);
  const before = await lstat(part, { bigint: true });
  const old = await lstat(json, { bigint: true });
  const [original] = await items(center);
  const expiresAtMs = original.lastWriteMs + 7 * TTL;
  assert.deepEqual(await center.extendPartial(original.id, allow), { extended: true, expiresAtMs });
  assert.deepEqual(await lstat(part, { bigint: true }), before);
  const after = await lstat(json, { bigint: true });
  assert.notEqual(after.ino, old.ino);
  assert.equal(after.mode & 0o7777n, 0o600n);
  const metadata = { ...saved, retainedFromNs: String(old.mtimeNs) };
  assert.deepEqual(JSON.parse(await readFile(json, 'utf8')), metadata);
  const [kept] = await items(center);
  assert.notEqual(kept.id, original.id);
  assert.deepEqual(kept, { ...original, id: kept.id, bytes: 5, extended: true, expiresAtMs });
  await assert.rejects(center.extendPartial(original.id, allow), conflict);
  await assert.rejects(center.removePartial(original.id, allow), conflict);
  await assert.rejects(center.extendPartial(kept.id, allow), conflict);

  await pair(center); // Not opted in. The restart should sweep just this pair.
  let now = original.lastWriteMs + 2 * TTL;
  t.mock.method(Date, 'now', () => now);
  const restart = new TransferCenter(join(center.store.root, '..'));
  await restart.initialize();
  const [fresh] = await items(restart);
  assert.notEqual(fresh.id, kept.id);
  assert.deepEqual(fresh, { ...kept, id: fresh.id });
  assert.equal((await readdir(center.store.root)).length, 2);
  await assert.rejects(restart.extendPartial(fresh.id, allow), conflict);
  now = expiresAtMs - 1;
  await restart.store.sweep();
  const slot = await restart.store.reserve(name);
  assert.deepEqual(await slot.load(), metadata);
  now++;
  assert.equal(await slot.load(), null);
  slot.release();
  assert.deepEqual(await items(restart), []);
  await assert.rejects(restart.extendPartial(fresh.id, allow), conflict);
  await restart.store.sweep();
  assert.deepEqual(await readdir(center.store.root), []);
});

test('extension rechecks authorization, expiry, lease and sweep immediately before publication', async t => {
  const center = await setup(t);
  const { name, json } = await pair(center);
  const [row] = await items(center);
  const forbidden = { status: 403, code: 'FORBIDDEN' };
  await assert.rejects(center.extendPartial('../' + row.id, allow), { status: 400 });
  for (const check of [undefined, () => false, () => { throw ERRORS.FORBIDDEN(); }, async () => true]) {
    await assert.rejects(center.extendPartial(row.id, check), forbidden);
  }
  const clock = t.mock.method(Date, 'now', Date.now);
  await assert.rejects(center.extendPartial(row.id, () => clock.mock.mockImplementation(() => row.expiresAtMs)), conflict);
  clock.mock.restore();
  let pending;
  await assert.rejects(center.extendPartial(row.id, () => { pending = center.store.sweep(); }), conflict);
  await pending;
  await assert.rejects(center.extendPartial(row.id, () => { pending = center.store.reserve(name); }), conflict);
  const slot = await pending;
  await assert.rejects(center.extendPartial(row.id, allow), conflict);
  slot.release();
  assert.deepEqual(await items(center), [row]);
  assert.equal(await readFile(json, 'utf8'), JSON.stringify(legacy()));
  assert.equal((await readdir(center.store.root)).length, 2);
  const results = await Promise.allSettled([center.extendPartial(row.id, allow), center.extendPartial(row.id, allow)]);
  assert.equal(results.filter(r => r.status === 'fulfilled').length, 1);
  assert.equal(results.find(r => r.status === 'rejected').reason.status, 409);
  const [kept] = await items(center);
  assert.equal(kept.extended, true);
  assert.deepEqual(await center.removePartial(kept.id, allow), { removed: true });
  assert.deepEqual(await readdir(center.store.root), []);
});

test('invalid retention markers cannot invent an expiry or enable reuse of expired data', async t => {
  const center = await setup(t);
  const names = [];
  for (const retainedFromNs of [true, null, '1', 0, -1, '9999999999999999999', '01', [String(Date.now())]]) {
    names.push((await pair(center, { ...legacy(), retainedFromNs })).name);
  }
  await pair(center, { ...legacy(), expiresAtMs: Number.MAX_SAFE_INTEGER });
  await pair(center, { ...legacy(), extended: true });
  assert.deepEqual(await items(center), []);
  for (const name of names) {
    const slot = await center.store.reserve(name);
    assert.equal(await slot.load(), null);
    slot.release();
  }
  const later = Date.now() + 2 * TTL;
  t.mock.method(Date, 'now', () => later);
  await center.store.sweep();
  assert.deepEqual(await readdir(center.store.root), []);
});

test('fresh metadata cannot promote an older download across the count or byte quota', async t => {
  for (const mode of ['count', 'bytes']) {
    const center = await setup(t);
    const older = await pair(center, legacy(800 * MiB));
    if (mode === 'bytes') await truncate(older.part, 600 * MiB);
    const stamp = new Date(Date.now() - 60000);
    for (const path of [older.json, older.part]) await utimes(path, stamp, stamp);
    const [old] = await items(center);
    await center.extendPartial(old.id, allow);
    const count = mode === 'count' ? 32 : 1;
    const newer = new Date(stamp.valueOf() + 30000);
    for (let i = 0; i < count; i++) {
      const { part, json } = await pair(center, legacy(700 * MiB));
      if (mode === 'bytes') await truncate(part, 500 * MiB);
      for (const path of [json, part]) await utimes(path, newer, newer);
    }
    const retained = await items(center);
    assert.equal(retained.length, count);
    assert.ok(retained.every(row => !row.extended && row.total === 700 * MiB));
    await center.store.sweep();
    await assert.rejects(lstat(older.part), { code: 'ENOENT' });
    await assert.rejects(lstat(older.json), { code: 'ENOENT' });
    assert.deepEqual(await items(center), retained);
  }
});

test('two concurrent extensions cannot spend the same last bytes of the 1 GiB quota', async t => {
  const center = await setup(t);
  for (let i = 0; i < 2; i++) {
    const { part, json } = await pair(center, legacy(512 * MiB));
    // Both records together have room for one retention marker, not two.
    await truncate(part, 512 * MiB - (await lstat(json)).size - 24);
  }
  const rows = await items(center);
  const results = await Promise.allSettled(rows.map(row => center.extendPartial(row.id, allow)));
  assert.equal(results.filter(r => r.status === 'fulfilled').length, 1);
  assert.equal(results.find(r => r.status === 'rejected').reason.status, 409);
  await center.store.sweep();
  const retained = await items(center);
  assert.equal(retained.length, 2);
  assert.equal(retained.filter(row => row.extended).length, 1);
});

test('a failed sidecar sync leaves the original pair usable without temporary files', async t => {
  const center = await setup(t);
  const { part, json } = await pair(center);
  const [row] = await items(center);
  const file = await open(part, 'r');
  const proto = Object.getPrototypeOf(file);
  await file.close();
  t.mock.method(proto, 'sync', async () => { throw Object.assign(new Error('private path'), { code: 'ENOSPC' }); });
  await assert.rejects(center.extendPartial(row.id, allow), conflict);
  assert.deepEqual(await items(center), [row]);
  assert.equal(await readFile(json, 'utf8'), JSON.stringify(legacy()));
  assert.equal(await readFile(part, 'utf8'), 'abc');
  assert.equal((await readdir(center.store.root)).length, 2);
});

test('a swapped staging file is neither published nor unlinked', async t => {
  const center = await setup(t);
  const { part } = await pair(center);
  const [row] = await items(center);
  const { root } = center.store;
  let staged;
  await assert.rejects(center.extendPartial(row.id, () => {
    staged = join(root, readdirSync(root).find(name => name.startsWith('.write-')));
    renameSync(staged, staged + '.original');
    symlinkSync(part, staged);
  }), conflict);
  assert.ok((await lstat(staged)).isSymbolicLink());
  assert.deepEqual(await items(center), [row]);
});

test('automatic reuse works beyond the first day and still checks the final digest', async t => {
  const f = await fixture(t);
  await f.center.configure({ parallelism: 1 });
  const name = rangeKey(url, f.task().options, ['core.install', 'A']);
  const prefix = 128 * 1024;
  await pair(f.center, { ...legacy(f.size, prefix), tag: '"release1"' }, name, data.subarray(0, prefix));
  const [old] = await items(f.center);
  await f.center.extendPartial(old.id, allow);
  t.mock.method(Date, 'now', () => old.lastWriteMs + 6 * TTL);
  const next = new TransferCenter(f.root);
  await next.initialize();
  assert.equal(f.requests.length, 0);
  const job = f.task(next);
  assert.equal((await job.start()).resumedFrom, prefix);
  assert.equal(f.requests.length, 1);
  assert.equal(f.requests[0].guard, '"release1"');
  assert.equal(f.requests[0].start, prefix);
  assert.equal(f.sent(), f.size - prefix);
  assert.equal(digest(await readFile(job.dest)), f.sha256);
  assert.deepEqual(await f.leftovers(), []);
});

test('a pause with no new bytes preserves the extension, a new durable range gets the normal TTL', async t => {
  const prefix = 65536;
  const f = await fixture(t, { policy: i => i ? { stopAfter: prefix } : { stall: true } });
  await f.center.configure({ parallelism: 1 });
  const initial = f.task();
  const name = rangeKey(url, initial.options, ['core.install', 'A']);
  await pair(f.center, { ...legacy(f.size, prefix), tag: '"release1"' }, name, data.subarray(0, prefix));
  const [original] = await items(f.center);
  await f.center.extendPartial(original.id, allow);
  const [kept] = await items(f.center);
  const stop = async (center, job, bytes) => {
    const stopped = assert.rejects(job.start(), { code: 'CANCELED' });
    try {
      await waitFor(() => job.view().bytes === bytes && job.view().connections === 1);
      job.control('pause');
      await waitFor(() => job.view().pauseCheckpoint?.state === 'saved');
      assert.equal(job.view().pauseCheckpoint.bytes, bytes);
    } finally {
      center.closing = true;
      job.op.controller.abort();
      await stopped;
    }
  };
  await stop(f.center, initial, prefix);
  assert.deepEqual(await items(f.center), [kept]);
  const next = new TransferCenter(f.root);
  await next.initialize();
  await stop(next, f.task(next), 2 * prefix);
  const [fresh] = await items(next);
  assert.equal(fresh.bytes, 2 * prefix);
  assert.equal(Object.hasOwn(fresh, 'extended'), false);
  assert.equal(fresh.expiresAtMs, fresh.lastWriteMs + TTL);
  assert.equal(f.sent(), prefix);
});

test('core titles distinguish builds, ignore display labels and require a matching version hint', async t => {
  const center = await setup(t);
  const kind = 'core.library.download';
  const saved = { ...legacy(), kind, label: 'private/file.jar' };
  const hint = (name, source, gameVersion, build) =>
    checkpointLibrary(name, { kind, instanceId: null }, { source, gameVersion, build });
  const first = key(), second = key(), third = key();
  const library = hint(first, 'paper', '1.21.4', '232');
  await pair(center, { ...saved, library }, first);
  await pair(center, { ...saved, library: hint(second, 'mojang', '26.3', '26.3') }, second);
  await pair(center, { ...saved, library: hint(third, 'folia', '1.21.4', '10') }, third);
  await pair(center, { ...saved, library });
  await pair(center, saved);
  const rows = await items(center);
  assert.deepEqual(rows.filter(row => row.resumeKind === 'core').map(row => row.label).sort(),
    ['Folia 1.21.4 · 构建 10', 'Mojang 原版 26.3', 'Paper 1.21.4 · 构建 232']);
  assert.equal(rows.filter(row => !row.resumeKind && row.label === null).length, 2);
  for (const secret of ['private', 'file.jar', first, second, third, library.binding]) {
    assert.equal(JSON.stringify(rows).includes(secret), false);
  }
});

test('legacy sparse ranges report only written islands, with stable opaque IDs and no effect on mtime or preferences', async t => {
  const center = await setup(t);
  await center.configure({ gameLimitKiBps: 768 });
  const saved = legacy();
  saved.parts = [{ start: 0, next: 3, end: MiB }, { start: MiB, next: MiB + 2, end: total }];
  const entry = await pair(center, saved);
  await truncate(entry.part, MiB + 2);
  const before = await lstat(entry.json);
  const { items: first, sampledAtMs } = await center.listPartials();
  assert.equal(first.length, 1);
  const [{ id }] = first;
  const lastWriteMs = Math.floor(before.mtimeMs);
  assert.match(id, /^[a-f0-9]{64}$/);
  assert.notEqual(id, entry.name);
  assert.ok(sampledAtMs >= lastWriteMs && sampledAtMs <= Date.now());
  assert.deepEqual(first, [{ id, kind: null, label: null, bytes: 5, total, lastWriteMs, expiresAtMs: lastWriteMs + TTL }]);
  assert.deepEqual(await items(center), first);
  assert.equal((await lstat(entry.json)).mtimeMs, before.mtimeMs);
  for (const bad of [null, '', id.toUpperCase(), '../' + id, id.slice(1), id + '.part', [id], 1]) {
    await assert.rejects(center.removePartial(bad, allow), { status: 400, code: 'BAD_REQUEST' });
  }
  await assert.rejects(center.removePartial(entry.name, allow), conflict);
  assert.deepEqual(await center.removePartial(id, allow), { removed: true });
  await assert.rejects(center.removePartial(id, allow), conflict);
  assert.deepEqual(await items(center), []);
  assert.deepEqual(await readdir(center.store.root), ['preferences.json']);
});

test('pause while a range write drains freezes the UI but preserves the completed disk write at shutdown', async t => {
  const f = await fixture(t, { size: data.length });
  await f.center.configure({ parallelism: 1 });
  const file = f.task();
  const probe = await open(import.meta.filename, 'r');
  const proto = Object.getPrototypeOf(probe);
  await probe.close();
  const write = proto.write;
  let paused, written = 0;
  t.mock.method(proto, 'write', async function (...args) {
    if (typeof args[3] !== 'number') return write.apply(this, args);
    if (!paused) {
      file.control('pause');
      paused = file.view();
    }
    const result = await write.apply(this, args);
    written += result.bytesWritten;
    return result;
  });
  const stopped = assert.rejects(file.start(), { code: 'CANCELED' });
  try {
    await waitFor(() => paused && written > 0);
    const receipt = await savedAfterPause(f, file);
    assert.ok(receipt.saved > receipt.frozen);
    assert.equal(receipt.saved, written);
    assert.equal(file.view().bytes, paused.bytes);
    assert.equal(file.view().state, 'paused');
  } finally {
    f.center.closing = true;
    file.op.controller.abort();
    await stopped;
  }
  const next = new TransferCenter(f.root);
  await next.initialize();
  const [saved] = await items(next);
  assert.equal(saved.bytes, written);
  assert.ok(saved.bytes > paused.bytes);
  assert.equal(file.view().bytes, saved.bytes);
});

test('a paused or queued file is not disposable; restart lists it but only a new matching operation resumes', async t => {
  const f = await fixture(t, { size: data.length, delay: 2 });
  const owner = 'private-instance';
  const file = f.task(f.center, 'core.install', owner);
  const first = assert.rejects(file.start({ displayName: 'Private Name.jar' }), { code: 'CANCELED' });
  await waitFor(() => file.view().bytes >= 196608);
  file.control('pause');
  await waitFor(async () => (await f.leftovers()).length === 2);
  assert.deepEqual(await items(f.center), []);
  await f.center.store.sweep();
  assert.equal((await f.leftovers()).length, 2);
  f.center.closing = true;
  file.op.controller.abort();
  await first;
  const written = file.view().bytes;
  const [previous] = await items(f.center);
  const joined = f.requests.length;
  const next = new TransferCenter(f.root);
  await next.initialize();
  const [saved] = await items(next);
  assert.notEqual(saved.id, previous.id);
  await assert.rejects(next.removePartial(previous.id, allow), conflict);
  assert.equal(saved.kind, 'core.install');
  assert.equal(saved.label, null);
  assert.equal(saved.bytes, written);
  const name = rangeKey(url, file.options, ['core.install', owner]);
  assert.doesNotMatch(await readFile(paths(next, name).json, 'utf8'), /Private|private|https|mojang|op-/);
  assert.doesNotMatch(JSON.stringify(saved), /private|release1|https|Name|jar|op-/i);
  assert.equal(f.requests.length, joined);
  assert.deepEqual(next.list(), []);
  const resumed = f.task(next, 'core.install', owner);
  const signal = new AbortController().signal;
  await next.acquire(signal);
  await next.acquire(signal);
  const done = resumed.start();
  await waitFor(() => resumed.view().state === 'queued');
  assert.deepEqual(await items(next), []);
  await assert.rejects(next.removePartial(saved.id, allow), conflict);
  assert.equal(f.requests.length, joined);
  next.release();
  next.release();
  await waitFor(() => resumed.view().bytes > written);
  assert.deepEqual(await items(next), []);
  await assert.rejects(next.removePartial(saved.id, allow), conflict);
  const result = await done;
  assert.equal(result.resumedFrom, written);
  assert.ok(f.requests.slice(joined).every(req => req.start > 0 && req.guard === '"release1"'));
  assert.equal(digest(await readFile(resumed.dest)), f.sha256);
  assert.deepEqual(await items(next), []);
  assert.deepEqual(await f.leftovers(), []);
  t.diagnostic(JSON.stringify({ written, resumed: result.resumedFrom, requestsBefore: joined, requestsAfter: f.requests.length }));
});

test('Temurin labels come only from a matching public release; no original URL, name or private identifier survives', async t => {
  const f = await fixture(t, { delay: 2 });
  const kind = 'runtime.provision';
  const label = 'Temurin 21.0.13.1+2-LTS';
  const asset = 'https://github.com/adoptium/temurin21-binaries/releases/download/jdk-21.0.13.1%2B2/private-name.tar.gz';
  const file = f.task(f.center, kind, 'private-instance');
  const transfer = assert.rejects(downloadWithRetries(asset, { ...file.options, displayName: label,
    allowedHosts: ['github.com'] }), { code: 'CANCELED' });
  await waitFor(() => file.view().bytes >= 65536);
  f.center.closing = true;
  file.op.controller.abort();
  await transfer;
  const metadata = await f.center.store.read((await f.leftovers()).find(name => name.endsWith('.json')));
  assert.deepEqual(Object.keys(metadata).sort(), ['kind', 'label', 'parts', 'size', 'tag']);
  assert.doesNotMatch(JSON.stringify(metadata), /private|github|https|op-/);
  const [saved] = await items(f.center);
  assert.equal(saved.kind, kind);
  assert.equal(saved.label, label);
  assert.doesNotMatch(JSON.stringify(saved), /release1|github|private|https/);
  for (const other of [asset.replace('github.com', 'github.com.example'), url, asset.replace('21-binaries', '17-binaries'),
    asset.replace('jdk-21', 'jdk-25'), asset + '?signature=value', asset.replace('private-name', '../../account')]) {
    assert.deepEqual(checkpointDescription(kind, other, label), { kind });
  }
  assert.deepEqual(checkpointDescription('components.install', asset, label), { kind: 'components.install' });
  assert.deepEqual(checkpointDescription('unknown', asset, label), {});
  for (const privateName of ['username', label + ' secret', label + '/some/file', label + '\n', 'Temurin 21.0.13.1+22222222']) {
    assert.deepEqual(checkpointDescription(kind, asset, privateName), { kind });
  }
});

test('malformed, empty, complete, orphaned, oversized, linked, invalid-mode or expired files are never listed or cleaned by GET', async t => {
  const center = await setup(t);
  const base = legacy();
  for (const saved of [null, 1, {}, legacy(total, 0), legacy(3), legacy(total, 4), legacy(total, 0.5),
    legacy(Number.MAX_SAFE_INTEGER + 1), legacy(2 ** 31), { ...base, tag: 'W/"weak"' },
    { ...base, parts: [null] }, { ...base, parts: [{ start: 1, next: 2, end: total }] },
    { ...base, parts: [{ start: 0, next: 1, end: 2 }, { start: 1, next: 2, end: total }] },
    { ...base, parts: [{ start: 0, next: 1, end: total - 1 }] }, { ...base, parts: Array(17).fill(base.parts[0]) },
    { ...base, path: '/some/file' }]) await pair(center, saved);
  const complete = await pair(center, legacy(total, total));
  await truncate(complete.part, total);
  const beyond = await pair(center);
  await truncate(beyond.part, total + 1);
  const big = await pair(center);
  await writeFile(big.json, ' '.repeat(4097));
  const readonly = await pair(center);
  await chmod(readonly.part, 0o400);
  const bad = await pair(center);
  await writeFile(bad.json, '{');
  const expired = await pair(center);
  await utimes(expired.json, 1, 1);
  await writeFile(paths(center, key()).part, 'unpaired');
  await writeFile(paths(center, key()).json, JSON.stringify(base), { mode: 0o600 });
  await writeFile(join(center.store.root, '.write-' + 'a'.repeat(36)), 'unpaired');
  const target = join(center.store.root, 'user-file');
  await writeFile(target, 'abc', { mode: 0o600 });
  for (const field of ['json', 'part']) {
    const unsafe = await pair(center);
    await chmod(unsafe[field], 0o644);
    for (const attach of [link, symlink]) {
      const victim = await pair(center);
      await rm(victim[field]);
      await attach(target, victim[field]);
    }
  }
  const files = await readdir(center.store.root);
  assert.deepEqual(await items(center), []);
  assert.deepEqual(await readdir(center.store.root), files);
  assert.equal(await readFile(target, 'utf8'), 'abc');
});

test('updated leases and identical atomic republishes invalidate older IDs; a verifying task stays hidden', async t => {
  const f = await fixture(t);
  const file = f.task();
  const task = transferFor(file.op.controller.signal);
  const name = rangeKey(url, file.options, ['core.install', 'A']);
  const original = legacy(f.size);
  await pair(f.center, original, name);
  const [old] = await items(f.center);
  const slot = await f.center.store.reserve(name);
  await slot.checkpoint(original);
  slot.release();
  const [updated] = await items(f.center);
  assert.notEqual(old.id, updated.id);
  await assert.rejects(f.center.removePartial(old.id, allow), conflict);
  await task.run(f.size, name, async (_, active) => {
    active.status = 'verifying';
    slot.release(); // stale releases cannot drop someone else's reservation
    await assert.rejects(slot.clear(), { code: 'PARTIAL_INVALID' });
    await assert.rejects(slot.checkpoint(legacy()), { code: 'PARTIAL_INVALID' });
    assert.deepEqual(await items(f.center), []);
    await assert.rejects(f.center.removePartial(updated.id, allow), conflict);
    return { size: f.size };
  });
  const [again] = await items(f.center);
  await writeFile(paths(f.center, name).part, 'xyz');
  await assert.rejects(f.center.removePartial(again.id, allow), conflict);
  const [latest] = await items(f.center);
  const removals = await Promise.allSettled([f.center.removePartial(latest.id, allow), f.center.removePartial(latest.id, allow)]);
  assert.equal(removals.filter(r => r.status === 'fulfilled').length, 1);
  assert.equal(removals.find(r => r.status === 'rejected').reason.status, 409);
  assert.equal(f.requests.length, 0);
});

test('a pending reservation wins at the final authorization boundary without dropping progress', async t => {
  const center = await setup(t);
  const { name, part } = await pair(center);
  const [item] = await items(center);
  let pending;
  await assert.rejects(center.removePartial(item.id, () => { pending = center.store.reserve(name); }), conflict);
  const owner = await pending;
  assert.ok(owner);
  assert.deepEqual(await items(center), []);
  await center.store.sweep();
  assert.equal(await readFile(part, 'utf8'), 'abc');
  owner.release();
  assert.equal((await items(center)).length, 1);
});

test('no writes after authorization failure, including loss between the two file removals, or expiry at commit', async t => {
  const center = await setup(t);
  const { part, json } = await pair(center);
  const [item] = await items(center);
  const revoked = { status: 403, code: 'FORBIDDEN' };
  await assert.rejects(center.removePartial(item.id), revoked);
  await assert.rejects(center.removePartial(item.id, () => { throw ERRORS.FORBIDDEN(); }), revoked);
  await assert.rejects(center.removePartial(item.id, () => false), revoked);
  await assert.rejects(center.removePartial(item.id, async () => { throw ERRORS.FORBIDDEN(); }), revoked);
  const now = t.mock.method(Date, 'now', Date.now);
  await assert.rejects(center.removePartial(item.id, () => { now.mock.mockImplementation(() => item.expiresAtMs); }), conflict);
  now.mock.restore();
  assert.equal(await readFile(part, 'utf8'), 'abc');
  let calls = 0;
  await assert.rejects(center.removePartial(item.id, () => {
    if (++calls === 2) throw ERRORS.FORBIDDEN();
  }), revoked);
  assert.equal(calls, 2);
  await assert.rejects(lstat(part), { code: 'ENOENT' });
  assert.ok((await lstat(json)).isFile());
  assert.deepEqual(await items(center), []);
  await center.store.sweep();
  assert.deepEqual(await readdir(center.store.root), []);
});

for (const method of ['removePartial', 'extendPartial']) for (const swap of ['part', 'json', 'symlink', 'hardlink', 'directory']) {
  test(method + ' rejects a switched ' + swap + ' and preserves the original and replacement', async t => {
    const center = await setup(t);
    const { part, json } = await pair(center);
    const [item] = await items(center);
    const other = join(center.store.root, '..', 'outside');
    await writeFile(other, 'abc', { mode: 0o600 });
    await assert.rejects(center[method](item.id, () => {
      if (swap === 'directory') {
        renameSync(center.store.root, center.store.root + '.original');
        mkdirSync(center.store.root, { mode: 0o700 });
        writeFileSync(part, 'abc', { mode: 0o600 });
        writeFileSync(json, JSON.stringify(legacy()), { mode: 0o600 });
      } else {
        const path = swap === 'json' ? json : part;
        renameSync(path, path + '.original');
        if (swap === 'symlink') symlinkSync(other, path);
        else if (swap === 'hardlink') linkSync(other, path);
        else writeFileSync(path, swap === 'json' ? JSON.stringify(legacy()) : 'abc', { mode: 0o600 });
      }
    }), conflict);
    assert.equal(await readFile(other, 'utf8'), 'abc');
    assert.equal(await readFile(part, 'utf8'), 'abc');
    assert.equal(await readFile(json, 'utf8'), JSON.stringify(legacy()));
    if (swap === 'directory') await assert.rejects(center.listPartials(), conflict);
    else assert.ok((await lstat((swap === 'json' ? json : part) + '.original')).isFile());
  });
}

test('inventory observes the same 32-entry and 1 GiB retention order without triggering a sweep', async t => {
  for (const mode of ['count', 'bytes']) {
    const center = await setup(t);
    const n = mode === 'count' ? 33 : 2;
    const size = mode === 'count' ? total : 800 * MiB;
    const now = Date.now();
    for (let i = 0; i < n; i++) {
      const { part, json } = await pair(center, legacy(size));
      if (mode === 'bytes') await truncate(part, 600 * MiB);
      const at = new Date(now - 10000 - i * 2000);
      for (const path of [part, json]) await utimes(path, at, at);
    }
    const expected = await items(center);
    assert.equal(expected.length, n - 1);
    assert.equal((await readdir(center.store.root)).length, 2 * n);
    await center.store.sweep();
    assert.deepEqual(await items(center), expected);
    assert.equal((await readdir(center.store.root)).length, 2 * (n - 1));
  }
});

test('read-only inventory never recreates a missing directory or follows a substituted one', async t => {
  const center = await setup(t);
  const { root } = center.store;
  await pair(center);
  const [saved] = await items(center);
  const old = root + '.moved';
  renameSync(root, old);
  await assert.rejects(center.listPartials(), conflict);
  await assert.rejects(center.removePartial(saved.id, allow), conflict);
  await assert.rejects(lstat(root), { code: 'ENOENT' });
  await symlink(old, root);
  await assert.rejects(center.listPartials(), conflict);
  await assert.rejects(center.removePartial(saved.id, allow), conflict);
  assert.equal((await readdir(old)).length, 2);
});

test('untrusted checkpoint descriptions and filenames cannot become public labels or path selectors', async t => {
  const center = await setup(t);
  await pair(center, { ...legacy(), kind: 'runtime.provision', label: 'account-identifier' });
  await pair(center, { ...legacy(), kind: 'core.install', label: 'Temurin 21.0.13+2-LTS' });
  await pair(center, { ...legacy(), kind: 'private-kind', label: 'private-name' });
  const entries = await items(center);
  assert.equal(entries.length, 3);
  assert.ok(entries.every(item => item.label === null));
  assert.deepEqual(new Set(entries.map(item => item.kind)), new Set([null, 'runtime.provision', 'core.install']));
  assert.doesNotMatch(JSON.stringify(entries), /private|identifier|Temurin|ETag/);
});

test('a competing sweep or a new payload before metadata removal fails closed', async t => {
  const center = await setup(t);
  const { part, json } = await pair(center);
  const [item] = await items(center);
  let sweeping;
  await assert.rejects(center.removePartial(item.id, () => { sweeping = center.store.sweep(); }), conflict);
  await sweeping;
  assert.deepEqual(await items(center), [item]);
  let calls = 0;
  await assert.rejects(center.removePartial(item.id, () => {
    if (++calls === 2) writeFileSync(part, 'new', { mode: 0o600, flag: 'wx' });
  }), conflict);
  assert.equal(await readFile(part, 'utf8'), 'new');
  assert.equal(await readFile(json, 'utf8'), JSON.stringify(legacy()));
  assert.notEqual((await items(center))[0].id, item.id);
});
