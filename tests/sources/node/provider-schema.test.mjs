import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { Readable } from "node:stream";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

import { resolveComponent } from "../../../backend/sources/providers/modrinth.mjs";
import { resolveServer } from "../../../backend/sources/providers/paper.mjs";
import { resolveServer as resolvePurpur } from "../../../backend/sources/providers/purpur.mjs";

const ROOT = fileURLToPath(new URL("../../../", import.meta.url));
const PROJECT = JSON.parse(await readFile(
  join(ROOT, "tests", "sources", "fixtures", "official-folia-project.json"), "utf8"
));
const BUILD_1214 = JSON.parse(await readFile(
  join(ROOT, "tests", "sources", "fixtures", "official-folia-1.21.4-builds.json"), "utf8"
))[0];

function response(status, body) {
  return { status, headers: { "content-type": "application/json" }, stream: Readable.from([Buffer.from(JSON.stringify(body))]) };
}
const resolver = async () => [{ address: "93.184.216.34", family: 4 }];

test("official group schema flattens exact 1.21.4 and warns ALPHA build", async () => {
  const calls = [];
  const requestImpl = async (url) => {
    calls.push(url);
    if (url.endsWith("/projects/folia")) return response(200, PROJECT);
    if (url.includes("/versions/1.21.4/builds")) return response(200, [BUILD_1214]);
    return response(404, { error: "version_not_found" });
  };
  const resolved = await resolveServer({
    project: "folia", gameVersion: "1.21.4", opts: { requestImpl, resolver },
  });
  assert.equal(resolved.gameVersion, "1.21.4");
  assert.ok(resolved.availableVersions.includes("1.21.4"));
  assert.equal(resolved.artifact.fileName, BUILD_1214.downloads["server:default"].name);
  assert.equal(resolved.artifact.hashes.sha256, BUILD_1214.downloads["server:default"].checksums.sha256);
  assert.equal(resolved.artifact.size, BUILD_1214.downloads["server:default"].size);
  const exp = resolved.warnings.find((w) => w.code === "EXPERIMENTAL_BUILD");
  assert.ok(exp, `expected ALPHA warning, got ${JSON.stringify(resolved.warnings)}`);
  assert.match(exp.message, /ALPHA/);
});

test("unknown exact version is VERSION_NOT_FOUND with exact supported list", async () => {
  const calls = [];
  const requestImpl = async (url) => {
    calls.push(url);
    if (url.endsWith("/projects/folia")) return response(200, PROJECT);
    return response(404, { error: "version_not_found" });
  };
  await assert.rejects(
    resolveServer({ project: "folia", gameVersion: "1.99.9", opts: { requestImpl, resolver } }),
    (e) => {
      assert.equal(e.code, "VERSION_NOT_FOUND");
      assert.ok(e.detail.supportedVersions.includes("1.21.4"));
      assert.ok(!e.detail.supportedVersions.includes("1.99.9"));
      return true;
    }
  );
  assert.equal(calls.length, 1, "must not query builds for unknown version");
});

test("Modrinth v2 project side metadata survives resolution of a file with no environment", async () => {
  const requestImpl = async url => url.endsWith("/project/demo")
    ? response(200, {id: "demo", project_type: "mod", client_side: "required", server_side: "unsupported"})
    : response(200, [{id: "v1", files: [{hashes: {sha1: "a".repeat(40), sha512: "b".repeat(128)}}]}]);
  const result = await resolveComponent({projectIdOrSlug: "demo", opts: {requestImpl, resolver}});
  assert.equal(result.fileEnv.server, "unsupported");
});

test("Modrinth selected version distinguishes Paper plugins from mods and rejects unsupported or mixed kinds", async () => {
  for (const [projectType, loaders, kind] of [
    ["mod", ["paper", "spigot"], "plugin"],
    ["mod", ["fabric", "quilt"], "mod"],
    ["mod", ["datapack"], "datapack"],
    ["mod", ["paper", "fabric"], null],
    ["modpack", ["fabric"], null],
  ]) {
    const requestImpl = async url => url.endsWith("/project/demo")
      ? response(200, { id: "demo", project_type: projectType })
      : response(200, [{ id: "v1", loaders, files: [{ hashes: { sha1: "a".repeat(40), sha512: "b".repeat(128) } }] }]);
    const result = await resolveComponent({ projectIdOrSlug: "demo", opts: { requestImpl, resolver } });
    assert.equal(result.project.projectType, projectType);
    assert.equal(result.kind, kind, `${projectType}, ${loaders.join(",")}`);
  }
});

test("Purpur downloads the exact build whose checksum was resolved", async () => {
  const base = "https://api.purpurmc.org/v2/purpur";
  const md5ByBuild = { 2415: "a".repeat(32), 2416: "b".repeat(32) };
  const requestImpl = async url => {
    if (url === base) return response(200, { versions: ["1.21.4"] });
    if (url === `${base}/1.21.4`) return response(200, { builds: { latest: "2416" } });
    const md5 = md5ByBuild[url.split("/").at(-1)];
    return md5 ? response(200, { md5 }) : response(404, {});
  };
  const opts = { requestImpl, resolver };
  const pinned = await resolvePurpur({ gameVersion: "1.21.4", build: "2415", opts });
  assert.equal(pinned.artifact.url, `${base}/1.21.4/2415/download`);
  assert.equal(pinned.artifact.hashes.md5, md5ByBuild[2415]);

  const latest = await resolvePurpur({ gameVersion: "1.21.4", opts });
  assert.equal(latest.artifact.url, `${base}/1.21.4/2416/download`);
  assert.equal(latest.artifact.hashes.md5, md5ByBuild[2416]);
});
