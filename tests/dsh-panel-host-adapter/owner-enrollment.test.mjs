// Round23 isolated owner enrollment handshake tests (in-memory fixture only).
// No DSH profile/service/plugin, no chat/agent tool, no secrets, no network.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createOwnerEnrollmentFixture, OWNER_ENROLLMENT_KEY, EnrollmentError } from './owner-enrollment.mjs';

const ID_A = '018f1d2a-0000-7000-8000-000000000001';
const ID_B = '018f1d2a-0000-7000-8000-000000000002';
const OWNER = Object.freeze({ kind: 'owner' });
const AGENT = Object.freeze({ kind: 'agent' });
const PIN = 'a'.repeat(64);
const PIN2 = 'b'.repeat(64);
const ORIGIN = 'https://127.0.0.1:31000';

function fixture() {
  let now = 1_700_000_000_000;
  const f = createOwnerEnrollmentFixture({ clock: () => now, random: () => Buffer.alloc(16, 7) });
  return { ...f, advance: (ms) => { now += ms; } };
}
async function enrollOwner(f, { pin = PIN, origin = ORIGIN, ids = [ID_A], code } = {}) {
  const issued = code ?? f.daemon.issuePairCode({ principal: OWNER });
  return f.host.enroll({ principal: OWNER, pairCode: issued.pairCode, expectedPin: issued.leafSpkiSha256 ?? pin, backendOrigin: issued.backendOrigin ?? origin, allowedInstanceIds: issued.allowedInstanceIds ?? ids });
}

test('owner provisions pin+allowlist; user-entered pair code commits only a non-secret binding', async () => {
  const f = fixture();
  assert.throws(() => f.daemon.provision({ principal: AGENT, leafSpkiSha256: PIN, backendOrigin: ORIGIN, allowedInstanceIds: [ID_A] }), (e) => e.code === 'OWNER_REQUIRED');
  const provisioned = f.daemon.provision({ principal: OWNER, leafSpkiSha256: PIN, backendOrigin: ORIGIN, allowedInstanceIds: [ID_A] });
  assert.equal(provisioned.leafSpkiSha256, PIN);
  const issued = f.daemon.issuePairCode({ principal: OWNER });
  assert.match(issued.pairCode, /^[0-9a-f]{32}$/);
  assert.equal(issued.leafSpkiSha256, PIN);
  const result = await f.host.enroll({ principal: OWNER, pairCode: issued.pairCode, expectedPin: issued.leafSpkiSha256, backendOrigin: issued.backendOrigin, allowedInstanceIds: issued.allowedInstanceIds });
  assert.equal(result.enrolled, true);
  assert.deepEqual(result.allowedInstanceIds, [ID_A]);
  const record = f.host.record({ principal: OWNER });
  assert.equal(record.leafSpkiSha256, PIN);
  assert.deepEqual(record.allowedInstanceIds, [ID_A]);
  assert.equal(JSON.stringify(record).includes(issued.pairCode), false, 'pair code is not stored');
  assert.equal(JSON.stringify(record).includes('token'), false, 'no token is stored');
  assert.equal(f.host.authorizeRead({ principal: OWNER, instanceId: ID_A }), true);
  assert.equal(f.host.authorizeRead({ principal: OWNER, instanceId: ID_B }), false);
  assert.throws(() => f.host.record({ principal: AGENT }), (e) => e.code === 'OWNER_REQUIRED');
});

test('pair code is one-time; wrong pin/allowlist consume it and do not commit', async () => {
  const f = fixture();
  f.daemon.provision({ principal: OWNER, leafSpkiSha256: PIN, backendOrigin: ORIGIN, allowedInstanceIds: [ID_A] });
  const first = f.daemon.issuePairCode({ principal: OWNER });
  await assert.rejects(() => f.host.enroll({ principal: OWNER, pairCode: first.pairCode, expectedPin: PIN2, backendOrigin: ORIGIN, allowedInstanceIds: [ID_A] }), (e) => e.code === 'PIN_MISMATCH');
  assert.equal(f.host.record({ principal: OWNER }), null);
  await assert.rejects(() => f.host.enroll({ principal: OWNER, pairCode: first.pairCode, expectedPin: PIN, backendOrigin: ORIGIN, allowedInstanceIds: [ID_A] }), (e) => e.code === 'PAIR_CODE_INVALID');

  const second = f.daemon.issuePairCode({ principal: OWNER });
  await assert.rejects(() => f.host.enroll({ principal: OWNER, pairCode: second.pairCode, expectedPin: PIN, backendOrigin: ORIGIN, allowedInstanceIds: [ID_A, ID_B] }), (e) => e.code === 'ALLOWLIST_MISMATCH');
  assert.equal(f.host.record({ principal: OWNER }), null);

  const third = f.daemon.issuePairCode({ principal: OWNER });
  await assert.rejects(() => f.host.enroll({ principal: AGENT, pairCode: third.pairCode, expectedPin: PIN, backendOrigin: ORIGIN, allowedInstanceIds: [ID_A] }), (e) => e.code === 'OWNER_REQUIRED');
  assert.equal(f.host.record({ principal: OWNER }), null);
});

test('expired pair code is rejected without a binding', async () => {
  const f = fixture();
  f.daemon.provision({ principal: OWNER, leafSpkiSha256: PIN, backendOrigin: ORIGIN, allowedInstanceIds: [ID_A] });
  const issued = f.daemon.issuePairCode({ principal: OWNER, ttlMs: 1000 });
  f.advance(1001);
  await assert.rejects(() => f.host.enroll({ principal: OWNER, pairCode: issued.pairCode, expectedPin: PIN, backendOrigin: ORIGIN, allowedInstanceIds: [ID_A] }), (e) => e.code === 'PAIR_CODE_EXPIRED');
  assert.equal(f.host.record({ principal: OWNER }), null);
});

test('key rollout invalidates old pin/record/code; owner re-enrolls new pin', async () => {
  const f = fixture();
  f.daemon.provision({ principal: OWNER, leafSpkiSha256: PIN, backendOrigin: ORIGIN, allowedInstanceIds: [ID_A] });
  await enrollOwner(f, { pin: PIN });
  assert.equal(f.host.authorizeRead({ principal: OWNER, instanceId: ID_A }), true);
  const oldCode = f.daemon.issuePairCode({ principal: OWNER });
  const rotated = f.daemon.rotateKey({ principal: OWNER, leafSpkiSha256: PIN2 });
  assert.equal(rotated.leafSpkiSha256, PIN2);
  assert.equal(f.host.authorizeRead({ principal: OWNER, instanceId: ID_A }), false, 'old pin invalidates read');
  await assert.rejects(() => f.host.enroll({ principal: OWNER, pairCode: oldCode.pairCode, expectedPin: PIN2, backendOrigin: ORIGIN, allowedInstanceIds: [ID_A] }), (e) => e.code === 'PAIR_CODE_INVALID');
  const newCode = f.daemon.issuePairCode({ principal: OWNER });
  await f.host.enroll({ principal: OWNER, pairCode: newCode.pairCode, expectedPin: PIN2, backendOrigin: ORIGIN, allowedInstanceIds: [ID_A] });
  assert.equal(f.host.authorizeRead({ principal: OWNER, instanceId: ID_A }), true);
  assert.equal(f.host.record({ principal: OWNER }).leafSpkiSha256, PIN2);
});

test('owner revoke clears host grant/codes; no read; no agent/chat surface', async () => {
  const f = fixture();
  f.daemon.provision({ principal: OWNER, leafSpkiSha256: PIN, backendOrigin: ORIGIN, allowedInstanceIds: [ID_A] });
  await enrollOwner(f);
  f.daemon.revoke({ principal: OWNER });
  assert.equal(f.host.authorizeRead({ principal: OWNER, instanceId: ID_A }), false);
  assert.equal(f.host.record({ principal: OWNER }), null);
  assert.throws(() => f.daemon.issuePairCode({ principal: OWNER }), (e) => e.code === 'ENROLLMENT_REVOKED');
  assert.equal(f.agent, undefined);
  assert.equal(f.chat, undefined);
  assert.equal(f.tool, undefined);
  assert.throws(() => f.host.revoke({ principal: AGENT }), (e) => e.code === 'OWNER_REQUIRED');
  assert.equal(OWNER_ENROLLMENT_KEY, 'mc-tools/panel-grant');
});
