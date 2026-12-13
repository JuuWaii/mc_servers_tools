import test from 'node:test';
import assert from 'node:assert/strict';
import { JavaProvisioner } from '../runtime/java-provisioner.js';

for (const [platform, architecture, expected, other] of [
  ['darwin', 'arm64', ['arm64'], 'x86_64'],
  ['darwin', 'x86_64', ['x86_64'], 'arm64'],
  ['darwin', 'unknown', [], 'arm64'],
  ['linux', 'arm64', [], 'arm64'],
]) {
  test('Java library rejects a foreign plan before lookup or task creation on ' + platform + '/' + architecture, async () => {
    let accesses = 0;
    const unexpected = () => { accesses++; assert.fail('unexpected access'); };
    const service = new JavaProvisioner({
      platform, architecture, javaInstaller: { root: 'unused' },
      transport: { resolver: unexpected, requestImpl: unexpected }, operations: { create: unexpected },
    });
    assert.deepEqual(service.libraryOptions().architectures, expected);
    const input = { major: 25, architecture: other };
    const error = { code: expected.length ? 'JAVA_LIBRARY_ARCH_NOT_RUNNABLE' : 'JAVA_PROVISION_UNSUPPORTED', message: /本机版/ };
    await assert.rejects(service.libraryPlan(input), error);
    assert.throws(() => service.startLibrary({ ...input, confirm: true, expectedSha256: 'a'.repeat(64) }), error);
    assert.equal(accesses, 0);
    assert.equal(service.libraryOptions().operationId, null);
  });
}
