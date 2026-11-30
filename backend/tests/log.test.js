import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { LogBuffer, MAX_LOG_LINE_BYTES } from '../runtime/log-buffer.js';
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
