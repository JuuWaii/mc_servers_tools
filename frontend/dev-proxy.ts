// Used by Vite only. These requests either carry a guest credential or
// must have no Authorization header. Never replace it with a dev token.
export function acceptsDevToken(path: string): boolean {
  return !/^\/api\/v1\/(?:watch\/(?:redeem|status)|pack-shares\/redeem)(?:[/?#]|$)/.test(path);
}
