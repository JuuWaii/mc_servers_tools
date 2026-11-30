import assert from "node:assert/strict";
import test from "node:test";

import { componentRecord, preflightComponent } from "../../../backend/components/preflight.mjs";

const base = {
  kind: "plugin",
  instance: { core: "paper", mcVersion: "1.21.4", loader: null },
  project: {
    id: "abc", slug: "demo", loaders: ["paper"], gameVersions: ["1.21.4"],
    license: { id: "MIT" },
  },
  file: { sha256: "a".repeat(64), size: 123, fileName: "demo.jar" },
  env: { client: "unsupported", server: "required" },
};

test("Bukkit plugin is refused on Vanilla but allowed on Paper", () => {
  const vanilla = preflightComponent({ ...base, instance: { core: "vanilla", mcVersion: "1.21.4" } });
  assert.equal(vanilla.ok, false);
  assert.ok(vanilla.blockers.some((b) => b.code === "BUKKIT_ON_VANILLA"));
  const paper = preflightComponent(base);
  assert.equal(paper.ok, true, JSON.stringify(paper.blockers));
});

test("Fabric/Forge mod is refused on Paper, allowed on Fabric", () => {
  const mod = {
    ...base,
    kind: "mod",
    project: { ...base.project, loaders: ["fabric"], license: { id: "MIT" } },
  };
  const paper = preflightComponent(mod);
  assert.ok(paper.blockers.some((b) => b.code === "MOD_ON_BUKKIT"));
  const fabric = preflightComponent({
    ...mod,
    instance: { core: "fabric", mcVersion: "1.21.4", loader: "fabric" },
  });
  assert.equal(fabric.ok, true, JSON.stringify(fabric.blockers));
});

test("Folia plugins require explicit compatibility verification", () => {
  const folia = {
    ...base,
    instance: { core: "folia", mcVersion: "1.21.4", loader: null },
    project: { ...base.project, loaders: ["folia"] },
  };
  const blocked = preflightComponent(folia);
  assert.equal(blocked.ok, false);
  assert.ok(blocked.blockers.some((b) => b.code === "FOLIA_PLUGIN_COMPAT_UNVERIFIED"));

  const declared = preflightComponent({
    ...folia,
    project: { ...folia.project, foliaCompatible: true },
  });
  assert.equal(declared.ok, true, JSON.stringify(declared.blockers));
  assert.ok(declared.warnings.some((w) => w.code === "FOLIA_PLUGIN_COMPAT_DECLARED"));

  const confirmed = preflightComponent({ ...folia, foliaCompatConfirmed: true });
  assert.equal(confirmed.ok, true);
  assert.ok(confirmed.warnings.some((w) => w.code === "FOLIA_PLUGIN_COMPAT_USER_CONFIRMED"));
});

test("loader/game version/client-only/hash checks", () => {
  const mismatch = preflightComponent({
    ...base,
    instance: { core: "fabric", mcVersion: "1.20.4", loader: "fabric" },
    project: { ...base.project, loaders: ["forge"], gameVersions: ["1.21.4"] },
  });
  assert.ok(mismatch.blockers.some((b) => b.code === "GAME_VERSION_MISMATCH"));
  assert.ok(mismatch.blockers.some((b) => b.code === "LOADER_MISMATCH"));

  const clientOnly = preflightComponent({ ...base, env: { client: "required", server: "unsupported" } });
  assert.ok(clientOnly.blockers.some((b) => b.code === "SERVER_UNSUPPORTED"));

  const noHash = preflightComponent({ ...base, file: { fileName: "x.jar" } });
  assert.ok(noHash.blockers.some((b) => b.code === "HASH_MISSING"));
});

test("component record requires sha256 and records license/source", () => {
  assert.throws(() => componentRecord({ source: "modrinth", project: {}, file: {} }), /sha256/);
  const rec = componentRecord({
    source: "modrinth",
    project: { id: "abc", slug: "demo", license: { id: "MIT" } },
    version: "1.0.0",
    file: { sha256: "a".repeat(64), sha1: "b".repeat(40), size: 1, fileName: "demo.jar" },
    side: { client: "required", server: "required" },
  });
  assert.equal(rec.file.sha256, "a".repeat(64));
  assert.equal(rec.license.id, "MIT");
  assert.equal(rec.source, "modrinth");
});
