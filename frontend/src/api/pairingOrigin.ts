export type PairLocation = { protocol: string; hostname: string; username?: string; password?: string };

/** 配对码模式只允许同源 HTTPS，或字面 loopback HTTP；拒绝 userinfo。 */
export function pairingAllowed(loc: PairLocation): { ok: boolean; reason: string } {
  if (loc.username || loc.password) return { ok: false, reason: "URL 含 userinfo，拒绝配对" };
  if (loc.protocol === "https:") return { ok: true, reason: "" };
  const loopback = new Set(["127.0.0.1", "localhost", "[::1]", "::1"]);
  if (loc.protocol === "http:" && loopback.has(loc.hostname)) return { ok: true, reason: "" };
  return { ok: false, reason: "配对码仅允许同源 HTTPS 或本机回环地址的 HTTP 连接" };
}
