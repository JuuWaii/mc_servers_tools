import { describe, expect, it } from "vitest";
import { gameAddress, gameEdition, invitation } from "./gameInvite";

describe("game invitation card", () => {
  it.each([
    ["  PLAY.Example.org  ", "play.example.org"], ["game-2.example.org:65535", "game-2.example.org:65535"],
    ["192.168.9.134:1", "192.168.9.134:1"], ["[2001:0db8::7]:25565", "[2001:db8::7]:25565"],
    ["[fd11:ff::9]", "[fd11:ff::9]"], ["lab.local", "lab.local"],
  ])("accepts a player target without looking it up or rewriting its port (%s)", (raw, address) => {
    expect(gameAddress(raw)).toBe(address);
  });

  it.each([
    "", "localhost", "alias.localhost", "127.0.0.1", "127.88.0.1:8000", "0.0.0.0", "224.1.1.1", "169.254.4.5",
    "255.255.255.255", "127.1", "0177.0.0.1", "0x7f.1", "0x7f.0x1", "[::]", "[::1]", "[0::0:1]:77", "[fe80::2]",
    "[ff02::1]", "[::ffff:7f00:1]", "[::127.0.0.1]", "[::ffff:127.0.0.1]", "2001:db8::2",
    "mc.测试", ".example.com", "-test.net", "example-.org", "foo..bar", "a".repeat(64) + ".net",
    "https://play.example.org/app/", "play.example.net/pair", "mc.net:0", "game.host:65536", "game.host:-1",
    "game.host:005", "game.host:", "game.host:1:2", "123456", "user:secret@host.net", "friend.net?token=private",
    "a.example.com#secret", "play\n.example.org", "a\u202e.site", "foo.example\r", "foo.com\0", "\\play.net",
  ])("rejects %j", input => {
    expect(gameAddress(input)).toBeNull();
  });

  it("uses only known loader names and safe build numbers", () => {
    const edition = gameEdition("1.21.4", { type: "fabric", loaderVersion: "0.16.10" });
    expect(edition).toBe("Java 版 1.21.4 · Fabric 0.16.10");
    expect(invitation(edition!, "play.local:55555")).toContain("游戏地址  play.local:55555");
    expect(gameEdition("1.21.4", { type: "neoforge", loaderVersion: "21.4.3-beta" })).toContain("NeoForge 21.4.3-beta");
    expect(gameEdition("1.21.4", { type: "forge", loaderVersion: "secret\n1.2" })).toBe("Java 版 1.21.4 · Forge");
    expect(gameEdition("1.21.4", { type: "paper", loaderVersion: "secret" })).toBe("Java 版 1.21.4");
    expect(gameEdition("1.21.4\nprivate", { type: "fabric", loaderVersion: "1.0" })).toBeNull();
  });
});
