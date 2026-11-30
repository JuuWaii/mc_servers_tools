import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DENY_ALL_PROFILE, validateDenyAllPolicy, EXPECTED_BIND_DENIAL_PATTERNS, UNIVERSAL_EXECUTE_ALLOWED, assertBindDenialCode, assertNoMinecraftReady } from './round31/offline-policy.mjs';

test('Round31 benign deny-all policy is static and universal execute remains held', () => {
  const p = validateDenyAllPolicy();
  assert.equal(p.allNetworkDenied, true);
  assert.equal(p.allowsSocket, false);
  assert.match(DENY_ALL_PROFILE, /\(deny network\*\)/);
  assert.doesNotMatch(DENY_ALL_PROFILE, /allow network/);
  assert.ok(EXPECTED_BIND_DENIAL_PATTERNS.length > 0);
  assert.equal(UNIVERSAL_EXECUTE_ALLOWED, false);
  assert.equal(assertBindDenialCode('EPERM'), true);
  assert.equal(assertBindDenialCode('EACCES'), true);
  assert.throws(() => assertBindDenialCode('EADDRINUSE'), /NOT_EPERM_EACCES/);
  assert.throws(() => assertBindDenialCode('TIMEOUT'), /NOT_EPERM_EACCES/);
  assert.throws(() => assertNoMinecraftReady('Done (1.234s)!'), /UNEXPECTED_MINECRAFT_READY/);
  assert.throws(() => assertNoMinecraftReady('READY'), /UNEXPECTED_MINECRAFT_READY/);
  assert.equal(assertNoMinecraftReady('Failed to bind to port'), true);
  console.log('ROUND31-OFFLINE-PLAN ' + JSON.stringify({ allNetworkDenied: true, universalExecuteAllowed: false, gameSpawned: false, bootstrapBuilders: false }));
});
