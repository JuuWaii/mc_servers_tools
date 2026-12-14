import test from "node:test";
import assert from "node:assert/strict";
import { describeComponent, pluginLoadersFor } from "../sources/providers/modrinth.mjs";

function resolve(loaders, names = ["shared.jar"], projectType = "mod") {
  const files = names.map((filename, i) => ({
    primary: i === 0, filename, size: 2000,
    hashes: { sha1: "a".repeat(40), sha512: "b".repeat(128) },
  }));
  return describeComponent({ id: "Project1", project_type: projectType }, {
    id: "Version1", loaders, files,
  }, { fileExtension: ".jar", side: "server", requireUnique: true });
}

test("a single Paper distribution can also support a proxy without being mistaken for a mod", () => {
  const result = resolve(["folia", "paper", "velocity"]);
  assert.equal(result.kind, "plugin");
  assert.deepEqual(result.loaders, ["folia", "paper", "velocity"]);
  assert.equal(result.artifact.fileName, "shared.jar");
  assert.equal(resolve(["spigot", "bungeecord", "waterfall"]).kind, "plugin");
  assert.equal(resolve(["paper", "velocity"], ["both.jar", "README.md"]).kind, "plugin");
  for (const core of ["paper", "folia", "purpur"]) {
    assert.equal(pluginLoadersFor(core).some(loader => ["velocity", "waterfall", "bungeecord"].includes(loader)), false);
  }
});

test("never guess a target for proxy-only, mixed-loader or separate platform JARs", () => {
  for (const kind of ["mod", "plugin"]) {
    assert.equal(resolve(["velocity"], undefined, kind).kind, null);
    assert.equal(resolve(["velocity", "paper", "fabric"], undefined, kind).kind, null);
    assert.equal(resolve(["velocity", "paper"], ["proxy.jar", "server.JAR"], kind).kind, null);
    assert.equal(resolve(["velocity", "paper", "unknown"], undefined, kind).kind, null);
  }
  assert.equal(resolve(["paper", "fabric"]).kind, null);
  assert.equal(resolve(["fabric", "quilt"]).kind, "mod");
  assert.equal(resolve(["datapack"]).kind, "datapack");
});
