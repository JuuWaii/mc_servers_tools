import test from 'node:test';
import assert from 'node:assert/strict';
import { diagnoseExit } from '../runtime/exit-diagnosis.js';
import { LogBuffer, MAX_LOG_LINE_BYTES } from '../runtime/log-buffer.js';

const row = (seq, line, stream = 'stderr') => ({ seq, line, stream, tsMs: 1700000000000 + seq });
const crash = '[12:00:01] [Server thread/ERROR]: Encountered an unexpected exception';
const startFailed = '[12:00:01] [ServerMain/ERROR]: Failed to start the minecraft server';
const heap = 'java.lang.OutOfMemoryError: Java heap space';
const uncaught = 'Exception in thread "Server thread" ' + heap;
const address = 'java.net.BindException: Address already in use';
const banner = '**** FAILED TO BIND TO PORT!';
const bindDetail = 'The exception was: ' + address;
const eula = 'You need to agree to the EULA in order to run the server. Go to eula.txt for more info.';
const storage = 'java.nio.file.FileSystemException: /private/hidden-user/level.dat: No space left on device';
const access = 'java.nio.file.AccessDeniedException: /private/hidden-user/session.lock';
const lock = 'net.minecraft.util.DirectoryLock$LockException: ./world/session.lock: already locked (possibly by other Minecraft instance?)';
const version = 'java.lang.UnsupportedClassVersionError: net/minecraft/bundler/Main has been compiled by a more recent version of the Java Runtime (class file version 65.0), this version of the Java Runtime only recognizes class file versions up to 61.0';
const corrupt = 'Error: Invalid or corrupt jarfile /private/hidden-user/my server.jar';
const fabric = 'net.fabricmc.loader.impl.FormattedException: Some of your mods are incompatible with the game or each other!';

function expect(entries, code = 'unknown', seq = null, partial = false, scanned = entries.length) {
  assert.deepEqual(diagnoseExit(entries), { code, seq, scanned, partial });
}

test('JVM exception and launcher signatures are distinct and return no raw values', () => {
  for (const [code, line] of [
    ['heap', uncaught],
    ['heap', 'Caused by: java.lang.OutOfMemoryError: GC overhead limit exceeded'],
    ['heap', 'Terminating due to ' + heap],
    ['native-memory', 'Could not reserve enough space for 4194304KB object heap'],
    ['native-memory', 'java.lang.OutOfMemoryError: unable to create native thread: possibly out of memory or process/resource limits reached'],
    ['native-memory', 'java.lang.OutOfMemoryError: Cannot reserve 8192 bytes of direct buffer memory (allocated: 64000, limit: 65536)'],
    ['native-memory', '# Native memory allocation (mmap) failed to map 123456 bytes. Error detail: committing reserved memory.'],
    ['native-memory', '# There is insufficient memory for the Java Runtime Environment to continue.'],
    ['java-version', 'Caused by: ' + version],
    ['java-version', 'Exception in thread "main" ' + version],
    ['invalid-jar', corrupt],
    ['invalid-jar', 'Error: Unable to access jarfile server.jar'],
    ['invalid-jar', 'no main manifest attribute, in server.jar'],
    ['storage-full', 'java.io.IOException: No space left on device'],
    ['permission', 'java.io.FileNotFoundException: ./server.properties (Permission denied)'],
    ['permission', 'java.nio.file.FileSystemException: ./server.properties: Operation not permitted'],
    ['port', address + ': bind'],
  ]) {
    const entries = Object.freeze([Object.freeze(row(81, line))]);
    expect(entries, code, 81);
  }
  expect([row(1, 'Error occurred during initialization of VM', 'stdout'),
    row(2, 'Could not reserve enough space for object heap', 'stdout')], 'native-memory', 2);
  expect([row(1, 'Error: LinkageError occurred while loading main class net.minecraft.bundler.Main'),
    row(2, '\t' + version)], 'java-version', 2);
});

test('vanilla, Paper and loader console formats require a specific bind failure', () => {
  for (const prefix of ['[12:00:01] [Server thread/WARN]: ', '[12:00:01 WARN]: ',
    '[12:00:01] [Server thread/WARN] [minecraft/DedicatedServer]: ']) {
    const first = row(11, prefix + banner, 'stdout');
    expect([first]);
    expect([first, row(12, prefix + 'The exception was: java.net.BindException: Cannot assign requested address', 'stdout')]);
    expect([first, row(12, 'another stream'), row(13, prefix + bindDetail, 'stdout'),
      row(14, prefix + 'Perhaps a server is already running on that port?', 'stdout')], 'port', 13);
    expect([first, row(12, prefix + 'The exception was: io.netty.channel.unix.Errors$NativeIoException: bind(..) failed: Address already in use', 'stdout')], 'port', 12);
  }
});

test('a game failure header identifies the subsequent stack, including wrapped causes', () => {
  for (const [code, line] of [['world-lock', lock], ['heap', heap], ['storage-full', storage], ['permission', access]]) {
    expect([row(8, startFailed, 'stdout'), row(9, line, 'stdout')], code, 9);
  }
  expect([row(1, crash, 'stdout'), row(2, 'java.lang.RuntimeException: Could not save', 'stdout'),
    row(3, '\tat net.minecraft.server.Main.main(Main.java:100)', 'stdout'), row(4, 'Caused by: ' + storage, 'stdout')],
  'storage-full', 4);
  expect([row(1, '[12:00:01 ERROR]: ' + access, 'stdout')], 'permission', 1);
  expect([row(1, 'Caused by: ' + lock.replace('util.DirectoryLock$LockException', 'class_5125$class_5126'))], 'world-lock', 1);
});

test('explicit loader conflicts and game EULA prompt are recognized, generic loading failures are not', () => {
  for (const line of ['[12:00:01] [main/ERROR]: Incompatible mods found!',
    '[12:00:01] [main/ERROR] [FabricLoader/Resolution]: Incompatible mods found!',
    '[12:00:01] [main/ERROR] [net.minecraftforge.fml.loading.ModSorter/LOADING]: Missing or unsupported mandatory dependencies:',
    '[12:00:01] [main/ERROR] [ne.ne.fm.lo.ModSorter/LOADING]: Missing or unsupported mandatory dependencies:']) {
    expect([row(1, line, 'stdout')], 'mod-conflict', 1);
  }
  expect([row(7, fabric)], 'mod-conflict', 7);
  expect([row(7, 'net.neoforged.fml.ModLoadingException: Mod example requires examplelib 1.2 or above')], 'mod-conflict', 7);
  expect([row(7, '[12:00:01] [main/ERROR] [other.ModSorter/LOADING]: Missing or unsupported mandatory dependencies:')]);
  expect([row(7, '[12:00:01] [main/WARN] [FabricLoader/Resolution]: Incompatible mods found!')]);
  expect([row(7, 'net.neoforged.fml.ModLoadingException: Loading errors encountered:')]);
  for (const prefix of ['[12:00:01] [ServerMain/INFO]: ', '[12:00:01 INFO]: ',
    '[12:00:01] [main/INFO] [minecraft/Main]: ']) {
    expect([row(1, '\x1b[32m' + prefix + eula + '\x1b[m', 'stdout')], 'eula', 1);
  }
});

// Shortened JDK stack with synthetic source positions. Keep the launcher
// frames on both sides of the cause, as printed by the Fabric installer.
const setup = [
  'Exception in thread "main" java.lang.RuntimeException: Failed to setup fabric server',
  '\tat net.fabricmc.installer.ServerLauncher.main(ServerLauncher.java:60)',
  'Caused by: java.net.SocketTimeoutException: Read timed out',
  '\tat java.base/sun.nio.ch.NioSocketImpl.timedRead(NioSocketImpl.java:241)',
  '\tat java.base/java.net.Socket$SocketInputStream.read(Socket.java:710)',
  '\tat net.fabricmc.installer.util.Utils.downloadFile(Utils.java:99)',
  '\tat net.fabricmc.installer.server.MinecraftServerDownloader.downloadMinecraftServer(MinecraftServerDownloader.java:50)',
  '\tat net.fabricmc.installer.ServerLauncher.initialise(ServerLauncher.java:118)',
  '\tat net.fabricmc.installer.ServerLauncher.main(ServerLauncher.java:58)',
];
const trace = lines => lines.map((line, i) => row(81 + i, line));

test('Fabric startup points at the socket timeout only for the vanilla server download', () => {
  expect(trace(setup), 'fabric-download-timeout', 83);
  expect(trace(setup.with(2, 'Caused by: java.net.SocketTimeoutException: Connect timed out')),
    'fabric-download-timeout', 83);
  for (const [i, line] of [
    [0, setup[0].replace('"main"', '"plugin"')],
    [0, setup[0].replace('Failed to setup fabric server', 'Failed to download dependencies')],
    [1, setup[1].replace('net.fabricmc', 'another.fabricmc')],
    [2, 'java.net.SocketTimeoutException: Read timed out'],
    [2, 'Caused by: java.io.IOException: Read timed out'],
    [2, 'Caused by: java.net.SocketException: Connection reset'],
    [5, setup[5].replace('downloadFile', 'downloadJson')],
    [6, '\tat net.fabricmc.installer.server.ServerInstaller.downloadLibraries(ServerInstaller.java:60)'],
    [6, setup[6].replace('downloadMinecraftServer', 'downloadMinecraftServerMetadata')],
    [7, setup[7].replace('initialise', 'downloadDependencies')],
  ]) expect(trace(setup.with(i, line)));
  expect(trace(setup.slice(2)));
  expect(trace(setup.slice(0, -1)));
});

test('Fabric cannot join different stacks, pipes, chat or incomplete evidence', () => {
  const rows = trace(setup);
  for (const entry of rows) {
    const replace = changes => rows.map(r => r === entry ? { ...r, ...changes } : r);
    expect(replace({ stream: 'stdout' }));
    expect(replace({ line: '[12:00:01] [Server thread/INFO]: <Steve> ' + entry.line }));
    expect(replace({ truncated: true }), 'unknown', null, true);
    expect(replace({ seq: 0 }), 'unknown', null, true);
  }
  expect(rows.filter((_, i) => i !== 3), 'unknown', null, true);
  for (const unrelated of ['Caused by: java.io.IOException: download failed',
    '\tat plugin.Loader.load(Loader.java:42)', 'Exception in thread "worker" java.net.SocketTimeoutException',
    'ordinary output', '\x1b[31m' + setup[3], setup[3] + '\n' + setup[4]]) {
    expect(trace(setup.with(3, unrelated)));
  }
  const outside = [...rows, ...Array.from({ length: 492 }, (_, i) => row(90 + i, ''))];
  expect(outside, 'unknown', null, true, 500);
});

test('a ready server clears Fabric setup failures and cannot report one from later output', () => {
  const done = '[12:00:01] [Server thread/INFO]: Done (2.345s)! For help, type "help"';
  const rows = trace(setup);
  expect([...rows, row(90, done, 'stdout')]);
  expect([row(80, done, 'stdout'), ...rows]);
  expect([...rows, row(90, uncaught)], 'heap', 90);
  expect(trace(setup.with(2, 'Caused by: ' + storage)), 'storage-full', 83);
});

test('no classification from shutdown, exit status, chat, commands, plugins, website text or a warning', () => {
  expect([]);
  expect([row(2, '[12:00:01] [Server thread/INFO]: Stopping server', 'stdout'),
    row(3, 'process exited code=0 signal=none state=stopped', 'system')]);
  expect([row(1, 'process exited code=137 signal=SIGKILL state=crashed', 'system')]);
  for (const marker of [uncaught, heap, address, lock, storage, access, version, eula, corrupt, fabric]) {
    expect([row(1, marker, 'system')]);
    for (const prefix of ['[12:00:01] [Server thread/INFO]: <Steve> ', '[12:00:01] [Server thread/INFO]: Steve issued server command: /say ',
      '[12:00:01] [Server thread/WARN]: ', '[12:00:01] [Worker/ERROR]: ', '[12:00:01 ERROR]: [Plugin] ',
      '[12:00:01] [main/ERROR] [plugin/Test]: ', '<p>Error: ', 'https://example.invalid/', 'echo ', 'ignore\r', 'echo\n']) {
      expect([row(1, prefix + marker)]);
    }
  }
  for (const line of ['OutOfMemoryError', 'java.lang.OutOfMemoryError', 'Permission denied', 'session.lock',
    'Incompatible mods found!', 'java.lang.UnsupportedClassVersionError: mod', 'java.lang.Exception: ' + address,
    'Exception in thread "plugin" ' + heap, '[12:00:01] [main/WARN]: Failed to load eula.txt',
    'java.net.BindException: Cannot assign requested address', 'java.util.zip.ZipException: zip END header not found']) {
    expect([row(1, line)]);
  }
  expect([row(1, '[12:00:01 ERROR]: [Example] Cannot write plugin state'), row(2, access)]);
  expect([row(1, 'Exception in thread "main" example.PluginException: plugin failed'), row(2, 'Caused by: ' + access)]);
  expect([row(1, crash, 'stdout'), row(2, '[12:00:01 ERROR]: [Example] Plugin error', 'stdout'), row(3, heap, 'stdout')]);
  expect([row(1, crash, 'stdout'), row(2, 'unrelated message', 'stdout'), row(3, heap, 'stdout')]);
});

test('strong fatal evidence beats a weak exception, equal evidence favors the latest, ready clears old clues', () => {
  expect([row(61, crash, 'stdout'), row(62, heap, 'stdout'), row(63, storage)], 'heap', 62);
  expect([row(3, uncaught), row(4, 'Caused by: ' + storage)], 'storage-full', 4);
  expect([row(3, uncaught), row(4, '[12:00:01] [Server thread/INFO]: Done (2.345s)! For help, type "help"', 'stdout')]);
});

test('a truncated row never supplies evidence, seq gaps break associations and indicate partial data', () => {
  const ring = new LogBuffer();
  ring.append('stderr', access + '中'.repeat(MAX_LOG_LINE_BYTES));
  assert.equal(ring.lines[0].truncated, true);
  expect(ring.lines, 'unknown', null, true);
  ring.append('stderr', uncaught);
  expect(ring.lines, 'heap', 2, true);
  expect([row(1, crash, 'stdout'), row(3, heap, 'stdout')], 'unknown', null, true);
  expect([row(1, crash), row(3, heap)], 'unknown', null, true);
  expect([{ ...row(1, uncaught), truncated: true }], 'unknown', null, true);
  expect([row(1, '中'.repeat(MAX_LOG_LINE_BYTES)), row(2, uncaught)], 'heap', 2, true, 1);
  expect([row(1, 'a'.repeat(4 * 1024 * 1024))], 'unknown', null, true, 0);
});

test('tail counts both UTF-8 payload bytes and lines, including ignored streams', () => {
  const rows = Array.from({ length: 500 }, (_, i) => row(i + 1, i === 0 ? uncaught : '', i === 0 ? 'stderr' : 'system'));
  expect(rows, 'heap', 1);
  Object.defineProperty(rows, 0, { get() { assert.fail('inspected a line outside the 500-row window'); } });
  rows.push(row(501, ''));
  expect(rows, 'unknown', null, true, 500);
  const full = '服'.repeat(2730) + '!!';
  assert.equal(Buffer.byteLength(full), MAX_LOG_LINE_BYTES);
  const block = Array.from({ length: 64 }, (_, i) => row(i + 2, full, 'stdout'));
  expect(block);
  expect([row(1, uncaught), ...block], 'unknown', null, true, 64);
  block[0].line = 'x'.repeat(MAX_LOG_LINE_BYTES - Buffer.byteLength(uncaught));
  expect([row(1, uncaught), ...block], 'heap', 1);
  block[0].line += 'x';
  expect([row(1, uncaught), ...block], 'unknown', null, true, 64);
});
