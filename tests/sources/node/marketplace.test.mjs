import assert from "node:assert/strict";
import { Readable } from "node:stream";
import test from "node:test";

import { findMarketplaceProjects, importMarketplacePack, reviewMarketplacePack } from "../../../backend/sources/marketplace.mjs";

const ID = "00000000-0000-4000-8000-000000000001";
const PROJECT = "Ab123CdE";
const VERSION = "aB12CD3e";
const sha1 = "ab".repeat(20);
const sha512 = "cd".repeat(64);
const archive = `https://cdn.modrinth.com/data/${PROJECT}/versions/${VERSION}/server.mrpack`;
const admin = { scopes: ["read", "operate", "admin"], instanceIds: null };
const scoped = { scopes: ["read", "operate", "admin"], instanceIds: [ID] };
const resolver = async () => [{ address: "93.184.216.34", family: 4 }];

function jsonResponse(payload) {
  return { status: 200, headers: {}, stream: Readable.from([Buffer.from(JSON.stringify(payload))]) };
}

function target(core = "fabric", state = "stopped") {
  return { instanceService: { getOrThrow(id) {
    assert.equal(id, ID);
    return { id, state, name: "Fixture", mcVersion: "1.21.4", core: { type: core, loader: core === "fabric" ? "fabric-loader" : null } };
  } } };
}

function upstream({ url = archive, projectType = "modpack", serverSide = "required" } = {}) {
  return { resolver, requestImpl: async path => {
    if (new URL(path).pathname === `/v2/project/${PROJECT}`) {
      return jsonResponse({ id: PROJECT, slug: "server", title: "Fixture pack", project_type: projectType, server_side: serverSide, license: { id: "MIT" } });
    }
    return jsonResponse([{
      id: VERSION, game_versions: ["1.21.4"], loaders: ["fabric"], version_number: "1.0.0",
      files: [
        { filename: "primary.zip", url, size: 10, hashes: { sha1, sha512 }, primary: true },
        { filename: "server.mrpack", url, size: 11, hashes: { sha1, sha512 } },
      ],
    }]);
  } };
}

test("market plugin filters use the server's instance, Modrinth server support and Bukkit aliases", async () => {
  const url = new URL(`http://127.0.0.1/?kind=plugin&q=luckperms&instanceId=${ID}`);
  const result = await findMarketplaceProjects({
    url, session: scoped, services: target("paper"),
    opts: { resolver, requestImpl: async raw => {
      const search = new URL(raw);
      assert.equal(search.origin, "https://api.modrinth.com");
      assert.equal(search.searchParams.get("query"), "luckperms");
      assert.deepEqual(JSON.parse(search.searchParams.get("facets")), [
        ["project_type:plugin", "project_type:mod"], ["server_side:required", "server_side:optional"],
        ["versions:1.21.4"], ["categories:paper", "categories:spigot", "categories:bukkit"],
      ]);
      return jsonResponse({ hits: [{ project_id: PROJECT, server_side: "required" }], total_hits: 1 });
    } },
  });
  assert.equal(result.canInstall, true);
  assert.equal(result.target.core, "paper");
  assert.equal(result.results[0].serverSide, "required");
});

test("incompatible and forbidden targets stop before contacting Modrinth", async () => {
  const url = new URL(`http://127.0.0.1/?kind=plugin&instanceId=${ID}`);
  const opts = { requestImpl: async () => assert.fail("upstream must not be contacted") };
  const invalid = await findMarketplaceProjects({ url, session: scoped, services: target("fabric"), opts });
  assert.equal(invalid.canInstall, false);
  assert.ok(invalid.incompatibility);
  await assert.rejects(findMarketplaceProjects({ url, session: { ...scoped, instanceIds: [] }, services: target(), opts }), { code: "INSTANCE_FORBIDDEN" });
});

test("instance Folia search requires a server JAR for the exact game version and Folia in the same release", async () => {
  const incompatible = "Xy123ZyX";
  const url = new URL(`http://127.0.0.1/?kind=plugin&q=fixture&instanceId=${ID}&verifyRelease=1`);
  const release = { id: VERSION, game_versions: ["1.21.4"], loaders: ["folia"],
    files: [{ filename: "fixture.jar", hashes: { sha1, sha512 } }] };
  const checked = [];
  const result = await findMarketplaceProjects({ url, session: scoped, services: target("folia"), opts: {
    resolver, requestImpl: async raw => {
      const request = new URL(raw);
      if (request.pathname.endsWith("/search")) {
        assert.deepEqual(JSON.parse(request.searchParams.get("facets")).at(-1), ["categories:folia"]);
        return jsonResponse({ hits: [PROJECT, incompatible].map(project_id => ({ project_id, server_side: "required" })), total_hits: 24 });
      }
      checked.push(request.pathname);
      assert.deepEqual(JSON.parse(request.searchParams.get("loaders")), ["folia"]);
      assert.deepEqual(JSON.parse(request.searchParams.get("game_versions")), ["1.21.4"]);
      return jsonResponse(request.pathname.includes(PROJECT) ? [release] : [
        { ...release, game_versions: ["1.20.4"] },
        { ...release, loaders: ["paper"] },
        { ...release, files: [{ filename: "fixture.zip", hashes: { sha1, sha512 } }] },
      ]);
    },
  } });
  assert.deepEqual(checked.sort(), [`/v2/project/${PROJECT}/version`, `/v2/project/${incompatible}/version`].sort());
  assert.deepEqual(result.results.map(hit => [hit.id, hit.compatibleVersionId]), [[PROJECT, VERSION]]);
  assert.equal(result.nextOffset, 20);
});

test("pack review selects the official mrpack and confirms on a new instance only", async () => {
  const context = { services: target(), opts: upstream() };
  const plan = await reviewMarketplacePack({ ...context, body: { projectId: PROJECT, instanceId: ID }, session: scoped });
  assert.equal(plan.target, "new-instance");
  assert.equal(plan.canImport, false);
  assert.equal(plan.loader, "fabric");
  assert.equal(plan.artifact.fileName, "server.mrpack");
  assert.deepEqual(plan.artifact.hashes, { sha1, sha512 });
  const body = { projectId: PROJECT, versionId: VERSION, gameVersion: "1.21.4", expectedSha512: sha512, name: "New Fixture", loader: "fabric", confirm: true };
  await assert.rejects(importMarketplacePack({ ...context, body, session: scoped }), { code: "MARKETPLACE_PACK_IMPORT_FORBIDDEN" });
  await assert.rejects(importMarketplacePack({ ...context, body: { ...body, instanceId: ID }, session: admin }), { code: "MARKETPLACE_PACK_NEW_INSTANCE" });
  await assert.rejects(importMarketplacePack({ ...context, body: { ...body, expectedSha512: "a".repeat(128) }, session: admin }), { code: "MARKETPLACE_PLAN_STALE" });
});

test("pack review refuses client-only metadata and non-Modrinth download targets", async () => {
  const context = { services: target(), session: admin, body: { projectId: PROJECT, instanceId: ID } };
  await assert.rejects(reviewMarketplacePack({ ...context, opts: upstream({ serverSide: "unsupported" }) }), { code: "MARKETPLACE_SERVER_UNSUPPORTED" });
  await assert.rejects(reviewMarketplacePack({ ...context, opts: upstream({ url: "https://downloads.example/server.mrpack" }) }), { code: "MARKETPLACE_ARTIFACT_INVALID" });
});

test("untargeted packs apply explicit compatibility filters in search and review", async () => {
  const url = new URL("http://127.0.0.1/?kind=modpack&gameVersion=1.21.4&loader=fabric");
  const result = await findMarketplaceProjects({
    url, session: admin, services: target(),
    opts: { resolver, requestImpl: async raw => {
      assert.deepEqual(JSON.parse(new URL(raw).searchParams.get("facets")), [
        ["project_type:modpack"], ["server_side:required", "server_side:optional"],
        ["versions:1.21.4"], ["categories:fabric"],
      ]);
      return jsonResponse({ hits: [], total_hits: 0 });
    } },
  });
  assert.equal(result.target, null);
  const plan = await reviewMarketplacePack({
    services: target(), session: admin, opts: upstream(),
    body: { projectId: PROJECT, gameVersion: "1.21.4", loader: "fabric" },
  });
  assert.equal(plan.gameVersion, "1.21.4");
  assert.equal(plan.loader, "fabric");
  url.searchParams.set("instanceId", ID);
  await assert.rejects(findMarketplaceProjects({ url, session: admin, services: target() }), { code: "MARKETPLACE_FILTERS_INVALID" });
});
