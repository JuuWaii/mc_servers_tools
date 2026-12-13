import test from 'node:test';
import assert from 'node:assert/strict';
import child from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import os from 'node:os';
import fs from 'node:fs';
import path from 'node:path';

import { macArchitectures } from '../runtime/mac-binary.js';
import { assertNativeJava, assertNativeJavaBinding, javaRebindIssue, nativeJavaArch, probeJava } from '../runtime/java.js';

const arm = 0x0100000c;
const intel = 0x01000007;
const mac = { skip: process.platform !== 'darwin' };
const host = nativeJavaArch();
const opposite = host === 'arm64' ? 'x86_64' : 'arm64';

function fixture(t) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'blockisle-cpu-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return (bytes, rel = 'bin/java') => {
    const target = path.join(dir, rel);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, bytes, { mode: 0o700 });
    return target;
  };
}

function thin(cpu) {
  // Header only. These fixtures are never launched.
  const b = Buffer.alloc(32);
  b.writeUInt32LE(0xfeedfacf, 0);
  b.writeUInt32LE(cpu, 4);
  return b;
}

function fat(cpus, large) {
  const stride = large ? 32 : 20;
  const b = Buffer.alloc(256);
  b.writeUInt32BE(large ? 0xcafebabf : 0xcafebabe, 0);
  b.writeUInt32BE(cpus.length, 4);
  for (const [i, cpu] of cpus.entries()) {
    const pos = 8 + i * stride;
    const offset = 128 + i * 32;
    b.writeUInt32BE(cpu, pos);
    b.writeUInt32BE(offset, pos + (large ? 12 : 8));
    b.writeUInt32BE(32, pos + (large ? 20 : 12));
    thin(cpu).copy(b, offset);
  }
  return b;
}

test('recognizes both thin and universal Mach-O without relying on developer tools', t => {
  const file = fixture(t);
  assert.deepEqual(macArchitectures(file(thin(arm))), ['arm64']);
  assert.deepEqual(macArchitectures(file(thin(intel))), ['x86_64']);
  assert.deepEqual(macArchitectures(file(fat([intel, arm], true))), ['x86_64', 'arm64']);
  assert.deepEqual(macArchitectures(file(fat([arm, intel], false))), ['arm64', 'x86_64']);
  assert.equal(macArchitectures(file('#!/bin/sh\nexit 1')), null);
  assert.deepEqual(macArchitectures(file(thin(arm).subarray(0, 8))), []);
  const mismatched = fat([arm], false);
  thin(intel).copy(mismatched, 128);
  assert.deepEqual(macArchitectures(file(mismatched)), []);
  const tooMany = fat([arm], true);
  tooMany.writeUInt32BE(0xffffffff, 4);
  assert.deepEqual(macArchitectures(file(tooMany)), []);
  const beyondEOF = fat([arm], true);
  beyondEOF.writeUInt32BE(0xffffffff, 16);
  assert.deepEqual(macArchitectures(file(beyondEOF)), []);
});

test('rejects incompatible launchers and JVM libraries before the first child process', mac, t => {
  const file = fixture(t);
  const sentinel = t.mock.method(child, 'spawnSync', () => { throw new Error('unexpected execution'); });
  syncBuiltinESMExports();
  t.after(() => { sentinel.mock.restore(); syncBuiltinESMExports(); });
  const foreign = thin(host === 'arm64' ? intel : arm);
  const executable = file(foreign);
  const incompatible = e => e.code === 'JAVA_PROBE_FAILED' && e.message.includes(host) && e.message.includes(opposite);
  assert.throws(() => probeJava(executable), incompatible);
  assert.throws(() => assertNativeJavaBinding({ resolvedAbsPath: executable, resolvedArch: host }), incompatible);
  file(fat([intel, arm], true));
  assert.equal(assertNativeJava(executable), host);
  file(foreign, 'lib/server/libjvm.dylib');
  assert.throws(() => probeJava(executable), incompatible);
  assert.equal(sentinel.mock.callCount(), 0);
});

test('a legacy translated binding is still identifiable but not eligible to start or reinstall', mac, () => {
  assert.equal(javaRebindIssue({ resolvedAbsPath: '/usr/bin/java' }).code, 'JAVA_SYSTEM_BINDING_REQUIRES_REBIND');
  assert.equal(javaRebindIssue({ resolvedArch: opposite }).code, 'JAVA_NATIVE_ARCH_REQUIRED');
  assert.equal(javaRebindIssue({ binaryArch: opposite }).code, 'JAVA_NATIVE_ARCH_REQUIRED');
  assert.equal(javaRebindIssue({ arch: host, binaryArch: host }), null);
  assert.throws(() => assertNativeJavaBinding({ arch: opposite }), e => e.details.code === 'JAVA_NATIVE_ARCH_REQUIRED');
});

test('macOS dispatcher asks only for the host CPU and pins a concrete allowed launcher', mac, t => {
  const file = fixture(t);
  const executable = file(thin(host === 'arm64' ? arm : intel));
  const home = path.dirname(path.dirname(executable));
  const calls = [];
  let found = false;
  const sentinel = t.mock.method(child, 'spawnSync', (program, argv) => {
    calls.push(program);
    if (program === '/usr/libexec/java_home') {
      assert.deepEqual(argv, ['-F', '-a', host]);
      return { status: found ? 0 : 1, stdout: found ? home : '' };
    }
    assert.equal(program, executable);
    return { status: 0, stderr: [
      '    java.version = 21.0.7', '    java.home = ' + home,
      '    java.vendor = Example', '    os.arch = ' + host,
    ].join('\n') };
  });
  syncBuiltinESMExports();
  t.after(() => { sentinel.mock.restore(); syncBuiltinESMExports(); });
  const options = { resolveDispatchedJava(dir) { assert.equal(dir, home); return executable; } };
  assert.throws(() => probeJava('/usr/bin/java', options), e => e.code === 'JAVA_PROBE_FAILED' && e.message.includes(host));
  assert.deepEqual(calls, ['/usr/libexec/java_home']);
  found = true;
  const info = probeJava('/usr/bin/java', options);
  assert.equal(info.realPath, executable);
  assert.equal(info.absPath, executable);
  assert.equal(info.binaryArch, host);
  assert.equal(info.rosetta, false);
  assert.deepEqual(calls, ['/usr/libexec/java_home', '/usr/libexec/java_home', executable]);
});
