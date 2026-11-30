// Round31 benign policy only. No game bootstrap builders or live start code.
export const DENY_ALL_PROFILE = `(version 1)
(allow default)
(deny network*)
`;
export const EXPECTED_BIND_DENIAL_PATTERNS = [
  /failed to bind to port/i,
  /bindException/i,
  /cannot assign requested address/i,
];
export const STRICT_DENY_CODES = ['EPERM', 'EACCES'];
export const MINECRAFT_READY_PATTERNS = [/(^READY\b)/m, /\bDone\s*\(/];
export const UNIVERSAL_EXECUTE_ALLOWED = false;

export function validateDenyAllPolicy(profile = DENY_ALL_PROFILE) {
  const text = String(profile);
  if (!/\(deny network\*\)/.test(text)) throw new Error('ROUND31_POLICY_NO_DENY_ALL');
  if (/\(allow network-(bind|inbound|outbound)/.test(text)) throw new Error('ROUND31_POLICY_ALLOWS_NETWORK');
  if (!/\(allow default\)/.test(text)) throw new Error('ROUND31_POLICY_NO_DEFAULT');
  return { profile: text, allNetworkDenied: true, allowsSocket: false };
}
export function assertBindDenialCode(code) {
  if (!STRICT_DENY_CODES.includes(String(code))) throw new Error('ROUND31_BIND_DENIAL_NOT_EPERM_EACCES');
  return true;
}
export function assertNoMinecraftReady(log) {
  const text = String(log ?? '');
  if (MINECRAFT_READY_PATTERNS.some((re) => re.test(text))) throw new Error('ROUND31_UNEXPECTED_MINECRAFT_READY');
  return true;
}
