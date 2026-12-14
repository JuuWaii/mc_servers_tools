import type { CoreDetail } from "../../api/types";

// This is a grammar for text on a card. Never resolve or connect to the address.
function gameHost(host: string) {
  if (host.startsWith("[")) {
    if (!/^\[[a-f0-9:]+\]$/i.test(host)) return null;
    // The URL parser canonicalizes all-zero, loopback and embedded IPv4 forms.
    try {
      const value = new URL("http://" + host).hostname;
      if (/^\[(?:::|ff|fe[89ab])/i.test(value)) return null;
      return value;
    } catch { return null; }
  }
  if (/^[\d.]+$/.test(host)) {
    const parts = host.split(".");
    if (parts.length !== 4 || parts.some(s => !/^(0|[1-9]\d{0,2})$/.test(s) || Number(s) > 255)) return null;
    const [a, b] = parts.map(Number);
    if (!a || a === 127 || a >= 224 || (a === 169 && b === 254)) return null;
    return host;
  }
  // Require ordinary DNS labels. Avoid accepting credentials, local shorthand or a URL.
  const names = host.toLowerCase().split(".");
  if (host.length > 253 || names.length < 2 || names.some(s => !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(s))) return null;
  const top = names.at(-1)!;
  return /^(?:[a-z]{2,63}|xn--[a-z0-9-]+)$/.test(top) && top !== "localhost" ? names.join(".") : null;
}

export function gameAddress(input: string): string | null {
  if (input.length > 259 || /[^\x20-\x7e]/.test(input)) return null;
  const match = /^(\[[0-9a-f:]+\]|[^:]+)(?::([1-9]\d{0,4}))?$/i.exec(input.trim());
  if (!match || Number(match[2]) > 65535) return null;
  const host = gameHost(match[1]!);
  return host ? host + (match[2] ? ":" + match[2] : "") : null;
}

// Never use an instance name, MOTD, admin origin or raw third-party text here.
export function gameEdition(version: string | null, core: Pick<CoreDetail, "type" | "loaderVersion">): string | null {
  if (!version || !/^\d{1,2}\.\d{1,2}(?:\.\d{1,2})?$/.test(version)) return null;
  const name = core.type === "fabric" ? "Fabric" : core.type === "neoforge" ? "NeoForge" : core.type === "forge" ? "Forge" : "";
  const build = name && core.loaderVersion && /^\d+(?:\.\d+){1,4}(?:-beta)?$/.test(core.loaderVersion) && core.loaderVersion.length <= 25
    ? " " + core.loaderVersion : "";
  return "Java 版 " + version + (name ? " · " + name + build : "");
}

export function invitation(edition: string, address: string) {
  return ["Minecraft " + edition, "游戏地址  " + address,
    "打开「多人游戏 → 添加服务器」，填入上面的游戏地址。",
    "如果收到了玩家套件，先在启动器导入其中的 .mrpack 再启动。"].join("\n");
}
