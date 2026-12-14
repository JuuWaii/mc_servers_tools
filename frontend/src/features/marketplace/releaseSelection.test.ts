import { expect, it } from "vitest";
import { checkSelection, releaseRequest, selectRelease } from "./releaseSelection";
import type { ComponentRelease, MarketplaceHit } from "./types";

const a = { id: "Release1", version: "5.3.0", channel: "release", publishedAt: "2026-05-07T15:22:55.025Z",
  size: 8240, sha512: "5".repeat(128) } satisfies ComponentRelease;
const b = { ...a, id: "Preview2", version: "5.4-rc", channel: "beta", sha512: "8".repeat(128) } satisfies ComponentRelease;
const hit = { id: "Project1", title: "Example", slug: "example", compatibleVersionId: a.id, compatibleVersions: [a,b] } as MarketplaceHit;
const plan = { source: "modrinth", kind: "plugin", installable: true, project: { id: hit.id },
  version: { id: b.id, versionNumber: b.version, channel: b.channel }, file: { size: b.size, sha512: b.sha512 },
  blockers: [], warnings: [] };

it("only pins upstream IDs, never version strings or the first channel by name", () => {
  expect(selectRelease(hit, "plugin").selected).toBe(a);
  expect(releaseRequest(selectRelease(hit, "plugin", b.id))).toEqual({
    source: "modrinth", kind: "plugin", projectIdOrSlug: hit.id, versionId: b.id,
  });
  expect(() => selectRelease(hit,"plugin",b.version)).toThrow();
  expect(selectRelease({ ...hit, compatibleVersions: undefined }, "plugin").versionId).toBe(a.id);
  expect(() => checkSelection(plan, selectRelease(hit, "plugin", b.id))).not.toThrow();
});

it.each([
  [a,a], [b,a], [a,{ ...b, version: "X\u202e" }], [{ ...a, sha512: "abc" }], [{ ...a, size: -1 }],
  [{ ...a, publishedAt: "unknown" }], [b], [{ ...a, channel: "custom" }], [],
])("rejects unsupported or ambiguous release metadata %#", (...options) => {
  expect(() => selectRelease({ ...hit, compatibleVersions: options as ComponentRelease[] }, "plugin")).toThrow();
});

it.each([
  { kind: "mod" }, { source: "local" }, { project: {id: "Project2"} },
  { version: { ...plan.version, id: a.id } }, { version: { ...plan.version, versionNumber: a.version } },
  { version: { ...plan.version, channel: "release" } }, { file: { size: b.size, sha512: a.sha512 } },
  { file: { size: 12000, sha512: b.sha512 } }, { blockers: [{ code: "x", message: "blocked" }] },
])("does not submit a different artifact even if the new plan looks installable %#", patch => {
  expect(() => checkSelection({ ...plan, ...patch }, selectRelease(hit, "plugin", b.id))).toThrow();
});
