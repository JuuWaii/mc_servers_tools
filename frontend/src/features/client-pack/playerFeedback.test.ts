import { createElement, createRef } from "react";
import { render } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import type { ClientPlan } from "../../api/client-pack";
import { CheckResult } from "../player-check/CheckResult";
import { readPlayerFeedback } from "./playerFeedback";

const digest = "0123456789abcdef".repeat(4);
const header = "方屿模组核对 · Minecraft 1.21.4 · 清单 " + digest;
const short = header.slice(0, -52);
const mod = (n: number, client: "required" | "optional" = "required") => ({
  project: "P" + String(n).padStart(7, "0"), version: "v" + String(n).padStart(7, "0"),
  client, title: "Mod " + n, sha512: n.toString(16).padStart(128, "0"), size: 10,
});
function plan(...mods: ClientPlan["mods"]): ClientPlan {
  return { ready: true, versionId: digest, dependencies: { minecraft: "1.21.4", "fabric-loader": "0.16.14" },
    configuredOnly: false, imported: false, mods, excluded: 0, downloadBytes: mods.length * 10 };
}
const matched = "必需模组已匹配 1 / 1";
const allOptional = "只有可选模组";
const oneMissing = "未匹配 必需 · P0000001 · v0000001";
const oneDuplicate = "重复 必需 · P0000001 · v0000001";
const optionalDuplicate = "重复 可选 · P0000002 · v0000002";
const owner = plan(mod(1), mod(2, "optional"));
const clean = [header, matched].join("\n");
const mixed = [header, "必需模组已匹配 0 / 1", "必需未匹配 1 · 重复副本 1", oneMissing, optionalDuplicate].join("\n");

afterEach(() => vi.unstubAllGlobals());

it("reads the actual player summary including all five groups and returns only owner references", () => {
  const fetch = vi.fn();
  vi.stubGlobal("fetch", fetch);
  const mods = [mod(5, "optional"), mod(4), mod(3), mod(2, "optional"), mod(1), mod(6)];
  const files = [["secret-a", "secret-b", "secret-c"], [], ["secret-d", "secret-e"], [], [], ["secret-f"]];
  const player = { dependencies: { minecraft: "1.21.4" }, versionId: digest,
    mods: mods.map(item => ({ ...item, title: "private.jar" })) };
  const result = { matches: player.mods.map((item, index) => ({ mod: item, files: files[index]! })),
    extras: ["extra.jar"], unreadable: ["unreadable-a.jar", "unreadable-b.jar"] };
  const view = render(createElement(CheckResult, { result, plan: player, heading: createRef<HTMLHeadingElement>() }));
  const text = (view.getByLabelText("核对摘要") as HTMLTextAreaElement).value;
  const feedback = readPlayerFeedback(text, plan(...mods));
  expect(feedback).toEqual({ kind: text.startsWith(header) ? "full" : "prefix",
    found: 2, required: 4, missing: [mods[1], mods[4]], duplicates: [mods[0], mods[2]],
    extras: 1, unreadable: 2, optionalMissing: 1 });
  if (feedback.kind === "different") throw new Error();
  expect(feedback.missing[1]).toBe(mods[4]);
  expect(feedback.duplicates[0]).toBe(mods[0]);
  expect(JSON.stringify(feedback)).not.toMatch(/private|secret|\.jar|Minecraft/);
  expect(fetch).not.toHaveBeenCalled();
});

it("distinguishes full digests from legacy prefixes, accepts CRLF and only trims boundary newlines", () => {
  const expected = { found: 0, required: 1, missing: [owner.mods[0]], duplicates: [owner.mods[1]],
    extras: 0, unreadable: 0, optionalMissing: 0 };
  expect(readPlayerFeedback(mixed, owner)).toEqual({ kind: "full", ...expected });
  const legacy = mixed.replace(header, short).replaceAll("\n", "\r\n");
  expect(readPlayerFeedback("\r\n\n" + legacy + "\r\n\r\n", owner)).toEqual({ kind: "prefix", ...expected });
  expect(readPlayerFeedback(clean, owner)).toEqual({ kind: "full", found: 1, required: 1, missing: [],
    duplicates: [], extras: 0, unreadable: 0, optionalMissing: 0 });
});

it("handles optional-only plans and an intentionally empty mods folder", () => {
  const optional = plan(mod(1, "optional"), mod(2, "optional"));
  const good = header + "\n" + allOptional;
  expect(readPlayerFeedback(good, optional)).toEqual({ kind: "full", found: 0, required: 0, missing: [],
    duplicates: [], extras: 0, unreadable: 0, optionalMissing: 0 });
  expect(readPlayerFeedback(good + "\n可选未匹配 2", optional)).toMatchObject({ optionalMissing: 2 });
  expect(readPlayerFeedback(good + "\n重复副本 1 · 可选未匹配 1\n" + optionalDuplicate, optional))
    .toMatchObject({ duplicates: [optional.mods[1]], optionalMissing: 1 });
  expect(readPlayerFeedback([short, "必需模组已匹配 0 / 1", "必需未匹配 1 · 可选未匹配 1", oneMissing].join("\n"), owner))
    .toMatchObject({ kind: "prefix", found: 0, missing: [owner.mods[0]], optionalMissing: 1 });
});

it("returns only different for a well-formed foreign report and never maps its IDs", () => {
  const other = { ...owner, get mods(): never { throw new Error("unexpected mapping"); } };
  for (const foreign of [
    mixed.replace(/f\n/, "e\n"), mixed.replace(header, short.replace("012", "112")),
    mixed.replace("1.21.4", "1.21.5").replace("P0000001", "OldOther"),
    [header.replace("1.21.4", "26.3"), allOptional, "可选未匹配 512"].join("\n"),
  ]) expect(readPlayerFeedback(foreign, other)).toEqual({ kind: "different" });
});

it("rejects unsafe or noncanonical text even for a different digest, with a fixed safe error", () => {
  const invalid = [
    "", "\n\r\n", " " + clean, clean + " ", clean + "\r", clean + "\n\n清单外 1", clean + "\n" + matched,
    clean + "\nsecret-token=/Users/private/foo.jar", clean + "\u2028", clean.replace("\n", "\r"),
    clean.replace("1.21.4", "https://private"), clean.replace("1.21.4", "1..4"), clean.replace(" · ", " • "),
    clean.replace(digest, digest.toUpperCase()), clean.replace(digest, digest.slice(0, 63)),
    clean.replace(digest, digest.slice(0, 13)), clean.replace(digest, digest.slice(0, 11)),
    clean.replace(matched, "必需模组已匹配 0 / 0"), clean.replace("1 / 1", "01 / 1"), clean.replace("1 / 1", "2 / 1"),
    clean.replace("1 / 1", "0 / 1"), clean + "\n清单外 1 · 清单外 2", clean + "\n清单外 1 · 无法读取 1",
    clean + "\n可选未匹配 0", clean + "\n无法读取 -1", clean + "\n清单外 1.0", clean + "\n单份匹配 1",
    clean + "\n清单外 1 · ", clean + "\n无法读取 1\n" + oneDuplicate, clean + "\n清单外 1024",
    clean.replace("1 / 1", "513 / 513"), clean + "\n可选未匹配 512",
    mixed.slice(0, -1), mixed.slice(0, mixed.lastIndexOf("\n")), mixed + "\n" + oneMissing,
    mixed.replace("P0000002", "P0000001"), mixed.replace("v0000002", "v0000001"),
    mixed.replace("未匹配 必需", "未匹配 可选"), mixed.replace("重复 可选", "重复 必需"),
    mixed.replace("P0000001", "p123_456"), mixed.replace("v0000001", "v000000１"),
    mixed.replace(oneMissing + "\n" + optionalDuplicate, optionalDuplicate + "\n" + oneMissing),
    mixed.replace("重复副本 1", "重复副本 2"), mixed.replace("必需未匹配 1 · ", ""),
    mixed.replace("0 / 1", "1 / 1"), "\n".repeat(32769 - clean.length) + clean,
  ];
  for (const text of invalid) {
    for (const input of [text, text.replace(digest, "f".repeat(64))]) {
      expect(() => readPlayerFeedback(input, owner)).toThrow(/^无法核对摘要，请检查当前清单并粘贴完整的方屿模组核对摘要。$/);
    }
  }
});

it("checks case-sensitive identities, versions, requirements and optional capacity against the current plan", () => {
  for (const text of [
    mixed.replace("P0000001", "p0000001"), mixed.replace("v0000001", "V0000001"),
    mixed.replace("P0000001", "P0000003"), mixed.replace("v0000002", "v0000003"),
    mixed.replace("重复副本 1", "重复副本 1 · 可选未匹配 1"),
    clean + "\n可选未匹配 2", clean.replace(matched, allOptional), clean.replace("1 / 1", "2 / 2"),
    [header, matched, "重复副本 1", oneDuplicate.replace("必需", "可选")].join("\n"),
  ]) expect(() => readPlayerFeedback(text, owner)).toThrow();
  for (const malformed of [
    { ...owner, ready: false }, { ...owner, versionId: digest.slice(0, 12) }, { ...owner, dependencies: {} },
    { ...owner, mods: null }, { ...owner, mods: [mod(1), null] },
    ...[{ project: undefined }, { project: "P0000001" }, { version: "v0000001" }, { version: "1.2.0" },
      { client: "server" }, { title: "" }].map(change => ({ ...owner, mods: [mod(1), { ...mod(2, "optional"), ...change }] })),
  ]) expect(() => readPlayerFeedback(clean, malformed as ClientPlan)).toThrow();
});

it("checks order within each group against the export, without sorting the plan", () => {
  const current = plan(mod(4), mod(1), mod(3), mod(2));
  const details = [4, 3, 1, 2].map((n, i) => (i < 2 ? oneMissing : oneDuplicate).replaceAll("0000001", "000000" + n));
  const report = (rows: string[]) => [header, "必需模组已匹配 2 / 4", "必需未匹配 2 · 重复副本 2", ...rows].join("\n");
  expect(readPlayerFeedback(report(details), current)).toMatchObject({ missing: [mod(4), mod(3)], duplicates: [mod(1), mod(2)] });
  for (const index of [0, 2]) {
    const reversed = details.slice();
    reversed.splice(index, 2, ...details.slice(index, index + 2).reverse());
    expect(() => readPlayerFeedback(report(reversed), current)).toThrow();
  }
});

it("bounds the manifest, detail rows, and minimum JAR count including single optional matches", () => {
  const mods = Array.from({ length: 512 }, (_, n) => mod(n));
  const report = [header, "必需模组已匹配 512 / 512", "重复副本 512",
    ...mods.map(item => "重复 必需 · " + item.project + " · " + item.version)].join("\n");
  expect(readPlayerFeedback("\n" + report + "\n", plan(...mods))).toMatchObject({ duplicates: mods });
  expect(() => readPlayerFeedback(report + "\n" + oneDuplicate, owner)).toThrow();
  expect(() => readPlayerFeedback(report.replace("副本 512", "副本 512 · 清单外 1"), plan(...mods))).toThrow();
  expect(() => readPlayerFeedback(report, plan(...mods, mod(512, "optional")))).toThrow();
  expect(readPlayerFeedback(clean + "\n无法读取 1 · 清单外 1021", owner)).toMatchObject({ extras: 1021, unreadable: 1 });
  expect(() => readPlayerFeedback(clean + "\n无法读取 1 · 清单外 1022", owner)).toThrow();
});
