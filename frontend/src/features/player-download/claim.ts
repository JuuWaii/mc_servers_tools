import { readPlayerManifest } from "../client-pack/verify";

export const playerPath = "/app/player-mods.html";
export const requestPack = "blockisle.player.request.v1";

export function isClaimView(host: Window) {
  const url = new URL(host.location.href);
  return host !== host.parent && host.origin === "null" &&
    (url.protocol === "https:" || url.protocol === "http:") && url.href === url.origin + playerPath;
}

export async function openClaim(value: unknown, signal: AbortSignal) {
  const { name, bytes } = (value ?? {}) as Record<string, unknown>;
  if (typeof name !== "string" || !/^BlockIsle-client-[0-9a-f]{12}\.mrpack$/.test(name) ||
      !(bytes instanceof ArrayBuffer) || bytes.byteLength < 30 || bytes.byteLength > 4 * 1024 * 1024) {
    throw new Error();
  }
  const manifest = await readPlayerManifest(new File([bytes], name, { type: "application/zip" }), signal);
  if (name !== "BlockIsle-client-" + manifest.versionId.slice(0, 12) + ".mrpack") throw new Error();
  return manifest;
}
