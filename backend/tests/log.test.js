import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { LogBuffer, MAX_LOG_BUFFER_BYTES, MAX_LOG_LINE_BYTES } from '../runtime/log-buffer.js';
import { ProcessManager } from '../runtime/process-manager.js';
import { EventBus } from '../server/events.js';

test('memory ring drops oldest and reports dropped count', () => {
  const buffer = new LogBuffer({ capacity: 2 });
  buffer.append('stdout', 'a');
  buffer.append('stdout', 'b');
  buffer.append('stdout', 'c');
  assert.equal(buffer.lines.length, 2);
  assert.equal(buffer.lines[0].line, 'b');
  assert.equal(buffer.info().dropped, 1);
});

test('disk log rotates by quota and keeps bounded files', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mc001-log-'));
  const file = path.join(dir, 'console.log');
  const buffer = new LogBuffer({ capacity: 10 });
  buffer.enableDisk(file, { maxBytes: 200, maxFiles: 2 });
  for (let i = 0; i < 30; i++) buffer.append('stdout', `line-${i}-${'x'.repeat(20)}`);
  assert.ok(fs.existsSync(file));
  assert.ok(fs.existsSync(`${file}.1`));
  assert.ok(!fs.existsSync(`${file}.3`), 'maxFiles bounds rotation');
  assert.ok(buffer.info().disk.bytes <= 200);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('batched log lines preserve sequence and rotate at the same byte boundary as single writes', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mc001-log-batch-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const settings = { maxBytes: 160, maxFiles: 3 };
  const texts = Array.from({ length: 13 }, (_, i) => `批量日志 ${i}`);
  const batched = new LogBuffer({ capacity: 4 });
  const single = new LogBuffer({ capacity: 4 });
  const batchFile = path.join(dir, 'batch');
  const singleFile = path.join(dir, 'single');
  batched.enableDisk(batchFile, settings);
  single.enableDisk(singleFile, settings);
  const tsMs = 1_800_000_000_000;
  const expected = texts.map((text) => single.append('stdout', text, tsMs));
  assert.deepEqual(batched.appendBatch('stdout', texts, tsMs), expected);
  assert.deepEqual(batched.since(), expected.slice(-4));
  assert.deepEqual(batched.info(), single.info());
  for (const suffix of ['', '.1', '.2', '.3']) {
    assert.deepEqual(fs.readFileSync(batchFile + suffix), fs.readFileSync(singleFile + suffix));
  }
});

function processFixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mc001-log-framing-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const bus = new EventBus({ bufferSize: 32 });
  return { bus, manager: new ProcessManager({ bus, dataDir: dir, logCapacity: 3 }) };
}

test('stream framing keeps one cursor position per line and preserves split UTF-8 and CRLF', (t) => {
  const { manager, bus } = processFixture(t);
  const write = bytes => manager.onChunk('fixture', 'stdout', Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes));
  write('first\n');
  const bytes = Buffer.from('群组🧱\r\n');
  for (const byte of bytes) write(Buffer.from([byte]));
  write('x'.repeat(MAX_LOG_LINE_BYTES) + '\r');
  assert.equal(manager.logBuffer('fixture').seq, 2);
  write('\n');
  const entries = manager.logBuffer('fixture').since(1);
  assert.deepEqual(entries.map(({ seq, line, truncated }) => [seq, line, truncated]), [
    [2, '群组🧱', undefined], [3, 'x'.repeat(MAX_LOG_LINE_BYTES), undefined],
  ]);
  assert.deepEqual(bus.since(0).map(event => event.data.seq), [1, 2, 3]);
});

test('overlong unfinished lines retain a bounded prefix and cannot create standalone suffix or readiness events', (t) => {
  const { manager, bus } = processFixture(t);
  const write = (text, stream = 'stdout') => manager.onChunk('fixture', stream, Buffer.from(text));
  write('normal\n');
  write('READY ' + '🧱'.repeat(MAX_LOG_LINE_BYTES));
  const block = '界'.repeat(MAX_LOG_LINE_BYTES);
  for (let i = 0; i < 32; i++) write(block);
  write('stderr retained\n', 'stderr');
  const buffer = manager.logBuffer('fixture');
  assert.equal(buffer.seq, 2, 'unclosed stdout does not consume cursor positions');
  write('suffix\r\nnext\n' + '多'.repeat(MAX_LOG_LINE_BYTES) + '\n');
  const [truncated, next, batched] = buffer.since(2);
  assert.deepEqual([truncated.seq, next.seq, batched.seq], [3, 4, 5]);
  for (const entry of [truncated, batched]) {
    assert.equal(entry.truncated, true);
    assert.ok(Buffer.byteLength(entry.line) <= MAX_LOG_LINE_BYTES);
    assert.match(entry.line, / \[truncated\]$/);
    assert.doesNotMatch(entry.line, /\uFFFD|suffix/);
  }
  assert.equal(next.line, 'next');
  assert.equal(buffer.info().truncated, 2);
  assert.equal(buffer.info().dropped, 2);
  assert.ok(bus.since(0).every(event => event.topic === 'log.line'));
});

test('console polling never confirms truncated output and reports each collected line at most once', async (t) => {
  const { manager } = processFixture(t);
  manager.writeConsole = () => manager.onChunk('fixture', 'stdout', Buffer.from(`ACK ${'字'.repeat(MAX_LOG_LINE_BYTES)}\n`));
  const result = await manager.consoleCommand('fixture', 'synthetic observation', { expect: /^ACK/, timeoutMs: 240 });
  assert.equal(result.matched, false);
  assert.equal(result.timedOut, true);
  assert.equal(result.output.split('\n').length, 1);
  assert.match(result.output, / \[truncated\]$/);
});

test('disk limits include line framing and remain enforced when rotation cannot proceed', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mc001-log-quota-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'console.log');
  const log = new LogBuffer();
  log.enableDisk(file, { maxBytes: 120, maxFiles: 2 });
  log.appendBatch('stdout', Array(5).fill('界🧱'.repeat(MAX_LOG_LINE_BYTES)));
  for (const leaf of ['console.log', 'console.log.1', 'console.log.2']) {
    const bytes = fs.readFileSync(path.join(dir, leaf));
    assert.ok(bytes.length <= 120);
    const frame = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    assert.match(frame, / \[truncated\]\n$/);
  }
  assert.ok(!fs.existsSync(`${file}.3`));
  assert.equal(log.info().truncated, 5);
  const obstructed = path.join(dir, 'obstructed.log');
  log.enableDisk(obstructed, { maxBytes: 120, maxFiles: 1 });
  log.append('stderr', 'Q'.repeat(MAX_LOG_LINE_BYTES));
  const prior = fs.readFileSync(obstructed);
  fs.mkdirSync(`${obstructed}.1`);
  log.append('stderr', 'another line');
  assert.deepEqual(fs.readFileSync(obstructed), prior);
  assert.equal(log.info().disk.dropped, 1);
  assert.equal(log.info().disk.errors, 1);
});

test('byte eviction removes as many complete rows as necessary, then returns to the normal line window', () => {
  const buffer = new LogBuffer();
  const full = '🧱'.repeat(2048);
  buffer.appendBatch('stdout', Array(512).fill('🧱'));
  buffer.appendBatch('stdout', Array(1023).fill(full));
  buffer.append('stderr', '界'.repeat(2048));
  assert.equal(buffer.info().bytes, 8 * 1024 * 1024);
  assert.equal(buffer.info().dropped, 0);
  buffer.append('stdout', full);
  assert.equal(buffer.info().firstSeq, 514);
  assert.equal(buffer.info().dropped, 513);
  assert.equal(buffer.info().bytes, MAX_LOG_BUFFER_BYTES - 2048);
  assert.equal(buffer.info().truncated, 0);
  assert.equal(buffer.since(1535)[0].stream, 'stderr');
  for (let i = 0; i < 4300; i++) buffer.append('stdout', '字' + i);
  const rows = buffer.since();
  const info = buffer.info();
  assert.equal(rows.length, 2000);
  assert.equal(info.bytes, rows.reduce((sum, entry) => sum + Buffer.byteLength(entry.line), 0));
  assert.equal(info.dropped, info.lastSeq - rows.length);
  assert.deepEqual(buffer.since(info.firstSeq - 50), rows);
  assert.deepEqual(buffer.since(info.lastSeq - 700), rows.slice(-700));
  assert.deepEqual(buffer.since(info.lastSeq + 1), []);
  assert.ok(rows.every((entry, i) => entry.seq === info.firstSeq + i && entry.line === '字' + (2300 + i)));
});

test('a batch larger than the byte window still publishes and persists every line; replay shares retained payloads', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mc001-log-bytes-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const bus = new EventBus();
  const pm = new ProcessManager({ bus, dataDir: dir });
  const ring = pm.logBuffer('A');
  const file = path.join(dir, 'console.log');
  ring.enableDisk(file, { maxBytes: 12 * 1024 * 1024 });
  pm.appendLog('B', 'stderr', 'peer');
  const peer = pm.logBuffer('B').info();
  let seen = 0;
  const unsub = bus.subscribe(event => {
    assert.equal(event.topic, 'log.line');
    assert.equal(event.instanceId, 'A');
    assert.equal(event.data.seq, ++seen);
    assert.equal(event.data.truncated, true);
    assert.equal(event.data.line.includes('\uFFFD'), false);
    assert.equal(Buffer.byteLength(event.data.line), MAX_LOG_LINE_BYTES);
  });
  t.after(unsub);
  const count = 1100;
  const input = Buffer.from(('a'.repeat(2) + '界'.repeat(2800) + '\r\n').repeat(count));
  pm.onChunk('A', 'stdout', input);
  assert.equal(seen, count);
  assert.equal(fs.statSync(file).size, ring.info().disk.bytes);
  assert.equal(fs.readFileSync(file, 'utf8').split('\n').length, count + 1);
  assert.equal(ring.info().bytes, MAX_LOG_BUFFER_BYTES);
  assert.equal(ring.info().truncated, count);
  assert.equal(ring.info().dropped, count - 1024);
  assert.equal(ring.info().firstSeq, count - 1024 + 1);
  assert.equal(ring.info().lastSeq, count);
  const rows = ring.since();
  const events = bus.since(0);
  assert.equal(events.length, 1000);
  for (const event of events) assert.equal(event.data, rows[event.data.seq - ring.info().firstSeq]);
  assert.deepEqual(pm.logBuffer('B').info(), peer);
});

test('split CRLF, malformed UTF-8 expansion and truncation markers are charged by final UTF-8 bytes', t => {
  const { manager } = processFixture(t);
  const ring = manager.logBuffer('fixture');
  const write = bytes => manager.onChunk('fixture', 'stdout', bytes);
  const exact = '🧱'.repeat(2048);
  write(Buffer.from(exact + '\r'));
  write(Buffer.from('\n' + exact + '🧱\r'));
  write(Buffer.from('\n'));
  write(Buffer.alloc(3000, 0xff));
  write(Buffer.from('\n'));
  const rows = ring.since();
  assert.equal(rows[0].line, exact);
  assert.equal(rows[0].truncated, undefined);
  assert.ok(rows[1].line.endsWith(' [truncated]') && !rows[1].line.includes('\uFFFD'));
  assert.equal(rows[2].truncated, true);
  assert.ok(rows.every(row => Buffer.byteLength(row.line) <= MAX_LOG_LINE_BYTES));
  assert.equal(ring.info().bytes, rows.reduce((n, row) => n + Buffer.byteLength(row.line), 0));
  assert.equal(ring.info().truncated, 2);
});

test('a valid stdout save acknowledgement survives eviction between console polls', async t => {
  const { manager } = processFixture(t);
  const id = 'hot';
  const ring = new LogBuffer();
  manager.logs.set(id, ring);
  const rec = {};
  manager.children.set(id, rec);
  const ack = '[Server thread/INFO]: Saved the game';
  manager.appendLog(id, 'stdout', ack);
  manager.writeConsole = () => {
    manager.appendLog(id, 'stderr', ack);
    manager.appendLog(id, 'stdout', ack + '界'.repeat(3000));
    manager.appendLog(id, 'stdout', ack);
    const batch = Buffer.from(('x'.repeat(MAX_LOG_LINE_BYTES) + '\n').repeat(128));
    for (let i = 0; i < 8; i++) manager.onChunk(id, 'stdout', batch);
  };
  const result = await manager.consoleCommand(id, 'save-all flush', {
    expect: /^\[Server thread\/INFO\]: Saved the game/, hotOwner: {}, expectedRec: rec, timeoutMs: 250,
  });
  assert.equal(ring.info().firstSeq, 5);
  assert.equal(result.matched, true);
  assert.equal(result.seq, 4);
  assert.equal(result.line, ack);
});

test('console observations release on errors and cannot confirm a replaced process or cancelled request', async t => {
  const { manager } = processFixture(t);
  const rec = {};
  const id = 'pending';
  const controller = new AbortController();
  let inspected = 0;
  const options = {
    expectedRec: rec, hotOwner: {}, timeoutMs: 500, signal: controller.signal,
    expect(text) { inspected++; return text === 'ack'; },
  };
  manager.children.set(id, rec);
  manager.writeConsole = () => { throw Error('write failed'); };
  await assert.rejects(manager.consoleCommand(id, 'test', options), /write failed/);
  manager.appendLog(id, 'stdout', 'ignore');
  assert.equal(inspected, 0);
  manager.writeConsole = () => {
    manager.appendLog('other', 'stdout', 'ack');
    manager.appendLog(id, 'stdout', 'ack');
    manager.children.set(id, {});
  };
  await assert.rejects(manager.consoleCommand(id, 'test', options), { code: 'STORAGE_HOT_PROCESS_CHANGED' });
  assert.equal(inspected, 1);
  manager.children.set(id, rec);
  manager.writeConsole = () => {
    manager.appendLog(id, 'stdout', 'candidate');
    controller.abort();
  };
  await assert.rejects(manager.consoleCommand(id, 'test', options), { name: 'AbortError' });
  manager.appendLog(id, 'stdout', 'ignore');
  assert.equal(inspected, 2);
});
