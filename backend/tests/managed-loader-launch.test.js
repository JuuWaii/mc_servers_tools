import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { collectGenerationTreeBaseline } from '../runtime/generation-tree-baseline.js';
import { requiredJavaMajor } from '../runtime/java-service.js';
import { MANAGED_LOADER_MANIFEST, managedLoaderSpec, validCoreReceiptPath } from '../runtime/managed-loader-spec.js';
import { assertManagedLoaderJava, recheckManagedLoaderLaunch, verifyManagedLoaderLaunch } from '../runtime/managed-loader-launch.js';

const SHA = value => createHash('sha256').update(value).digest('hex');
const code = (error, reason) => error?.details?.code === 'CORE_LOADER_UNVERIFIED' && error.details.reason === reason;

function fixture(t) {
  const base = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'mc001-loader-launch-'));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  return base;
}

test('managed loader receipts use an exact version and a dedicated manifest path', () => {
  const forge = managedLoaderSpec('forge', '26.3');
  assert.equal(forge.build, '66.1.8');
  assert.equal(forge.javaMajor, 25);
  assert.equal(requiredJavaMajor('26.3'), forge.javaMajor);
  assert.equal(managedLoaderSpec('forge', '26.3', '66.1.7'), null);
  assert.equal(managedLoaderSpec('neoforge', '1.21.4'), null);
  assert.equal(managedLoaderSpec('toString', undefined, 'test'), null);
  assert.equal(validCoreReceiptPath('neoforge', MANAGED_LOADER_MANIFEST), true);
  assert.equal(validCoreReceiptPath('forge', 'server/server.jar'), false);
  assert.equal(validCoreReceiptPath('paper', MANAGED_LOADER_MANIFEST), false);
});

test('receipt-bound launch manifest rejects path escape, duplicates, and incomplete upstream proof', async t => {
  const root = fixture(t);
  const spec = managedLoaderSpec('forge', '26.3');
  const instance = { rootDir: root, loader: 'forge', loaderVersion: spec.build };
  const manifestPath = path.join(root, MANAGED_LOADER_MANIFEST);
  fs.mkdirSync(path.dirname(manifestPath), { recursive: true });
  const doc = {
    schemaVersion: 1, source: spec.source, gameVersion: spec.gameVersion, loaderVersion: spec.build,
    javaMajor: spec.javaMajor, argsFile: spec.argsFile, files: [],
  };
  async function verify(files, reason) {
    const bytes = Buffer.from(JSON.stringify({ ...doc, files }));
    fs.writeFileSync(manifestPath, bytes);
    const receipt = { provider: 'forge', gameVersion: '26.3', artifactPathRelative: MANAGED_LOADER_MANIFEST,
      artifactSize: bytes.length, artifactSha256: SHA(bytes) };
    await assert.rejects(verifyManagedLoaderLaunch(instance, receipt), error => code(error, reason));
  }
  const input = { path: spec.argsFile, size: 123, sha256: spec.argsSha256 };
  await verify([{ ...input, path: 'libraries/net/../escaped.jar' }], 'MANIFEST_FILES');
  await verify([input, input], 'MANIFEST_FILES');
  await verify([input], 'UPSTREAM_LAUNCHER_MISMATCH');
});

test('a verified loader tree changes when a hashed dependency is replaced', async t => {
  const root = fixture(t);
  const library = path.join(root, 'library.jar');
  fs.writeFileSync(library, 'verified file');
  const baseline = await collectGenerationTreeBaseline({ root });
  const proof = { trees: [{ root, rootIdentity: fs.lstatSync(root), entries: baseline.entries }] };
  assert.doesNotThrow(() => recheckManagedLoaderLaunch(proof));
  fs.writeFileSync(library, 'different file');
  assert.throws(() => recheckManagedLoaderLaunch(proof), error => code(error, 'INVENTORY_CHANGED'));
});

test('managed loader Java requires an active verified canonical executable and exact major', t => {
  const root = fixture(t);
  const java = path.join(root, 'java');
  fs.writeFileSync(java, 'fixture', { mode: 0o700 });
  const binding = { runtimeId: 'java-id', resolvedAbsPath: java, resolvedVersion: '25.0.5',
    resolvedVendor: 'Fixture', resolvedArch: 'arm64' };
  const facts = { major: 25, state: 'active', real_path: java, version_text: binding.resolvedVersion,
    vendor: binding.resolvedVendor, arch: binding.resolvedArch, verified_at_ms: 1 };
  const db = { prepare: () => ({ get: () => facts }) };
  assert.doesNotThrow(() => assertManagedLoaderJava(db, binding, 25));
  assert.throws(() => assertManagedLoaderJava(db, binding, 21), error => error.details?.code === 'JAVA_VERSION_MAJOR_MISMATCH');
  fs.renameSync(java, java + '.actual');
  fs.symlinkSync(java + '.actual', java);
  assert.throws(() => assertManagedLoaderJava(db, binding, 25), error => error.details?.code === 'JAVA_VERSION_MAJOR_MISMATCH');
});
