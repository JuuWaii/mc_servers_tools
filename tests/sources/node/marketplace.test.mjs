import assert from "node:assert/strict";
import { Readable } from "node:stream";
import test from "node:test";

import { catalogDetails } from "../../../backend/sources/catalog-feedback.mjs";
import { findMarketplaceProjects, importMarketplacePack, reviewMarketplacePack } from "../../../backend/sources/marketplace.mjs";
import { resolveComponent } from "../../../backend/sources/providers/modrinth.mjs";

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
  assert.equal(result.results[0].compatibleVersions, undefined);
  assert.equal(result.nextOffset, 20);
});

function release(n, patch = {}, project = PROJECT) {
  const id = "v" + String(n).padStart(7, "0");
  const filename = "example-" + n + "+mc.jar";
  return {
    id, project_id: project, status: "listed", version_number: "1." + n,
    version_type: "release", date_published: new Date(Date.UTC(2025, 0, n)).toISOString(),
    game_versions: ["1.21.4"], loaders: ["fabric"], dependencies: [],
    files: [{ primary: true, filename, size: 1024 + n,
      url: "https://cdn.modrinth.com/data/" + project + "/versions/" + id + "/" + encodeURIComponent(filename),
      hashes: { sha1, sha512: n.toString(16).padStart(128, "0") } }],
    ...patch,
  };
}

async function verifiedSearch(versions, { core = "fabric", hit = {}, verify = true } = {}) {
  const kind = core === "fabric" ? "mod" : "plugin";
  const url = new URL("http://127.0.0.1/?kind=" + kind + "&instanceId=" + ID);
  if (verify) url.searchParams.set("verifyRelease", "1");
  const calls = [];
  const opts = { resolver, requestImpl: async raw => {
    const address = new URL(raw);
    calls.push(address.pathname);
    assert.equal(address.origin, "https://api.modrinth.com");
    const project = { project_id: PROJECT, project_type: "mod", server_side: "required", ...hit };
    if (address.pathname === "/v2/search") return jsonResponse({ hits: [project], total_hits: 1 });
    if (address.pathname === "/v2/project/" + PROJECT) return jsonResponse({ ...project, id: PROJECT, status: "approved" });
    assert.equal(address.pathname, "/v2/project/" + PROJECT + "/version");
    return jsonResponse(versions);
  } };
  const result = await findMarketplaceProjects({ url, session: scoped, services: target(core), opts });
  assert.deepEqual(calls, verify ? ["/v2/search", "/v2/project/" + PROJECT + "/version"] : ["/v2/search"]);
  const resolve = versionId => resolveComponent({ projectIdOrSlug: PROJECT, kind, gameVersion: "1.21.4",
    loader: core, versionId, fileExtension: ".jar", opts });
  return { hit: result.results[0], resolve };
}

test("verified hits list stable releases first and previews by instant, using the exact plan JAR", async () => {
  const newest = release(2, { date_published: "2025-01-03T00:20:00+02:00" });
  newest.files.unshift({ ...newest.files[0], filename: "other.jar", primary: false,
    url: newest.files[0].url.replace(/[^/]+$/, "other.jar"), size: 888, hashes: { sha1, sha512 } });
  const previous = release(1, { date_published: "2025-01-02T20:30:00Z", version_number: "99.0" });
  const beta = release(5, { version_type: "beta" });
  const snapshot = release(9, { version_type: "alpha", version_number: "SNAPSHOT" });
  const rows = [beta, previous, snapshot, newest];
  const { hit, resolve } = await verifiedSearch(rows);
  assert.equal(hit.compatibleVersionId, newest.id);
  assert.equal(hit.versionsTruncated, false);
  assert.deepEqual(hit.compatibleVersions, [newest, previous, snapshot, beta].map(row => {
    const file = row.files.find(f => f.primary);
    return { id: row.id, version: row.version_number, channel: row.version_type,
      publishedAt: new Date(row.date_published).toISOString(), size: file.size, sha512: file.hashes.sha512 };
  }));
  assert.doesNotMatch(JSON.stringify(hit.compatibleVersions), /https|\.jar|project_id|dependency|sha1/);
  assert.equal((await resolve()).version.id, newest.id);
  for (const row of hit.compatibleVersions) {
    const selected = await resolve(row.id);
    assert.deepEqual([selected.version.id, selected.version.channel, selected.artifact.size, selected.artifact.hashes.sha512],
      [row.id, row.channel, row.size, row.sha512]);
  }
  rows.reverse();
  assert.equal((await resolve()).version.id, newest.id);
  const previews = await verifiedSearch([beta, snapshot]);
  assert.equal(previews.hit.compatibleVersionId, snapshot.id);
  assert.equal((await previews.resolve()).version.channel, "alpha");
  const ordinary = await verifiedSearch(rows, { verify: false });
  for (const key of ["compatibleVersionId", "compatibleVersions", "versionsTruncated", "projectType", "projectStatus"]) {
    assert.equal(Object.hasOwn(ordinary.hit, key), false);
  }
});

test("only verified unique identities count toward truncation; explicit selection can reach an older release", async () => {
  const versions = Array.from({ length: 32 }, (_, i) => release(i + 1));
  versions.push(release(34, { status: "unlisted" }), release(35, { game_versions: ["1.20.4"] }));
  assert.equal((await verifiedSearch(versions)).hit.versionsTruncated, false);
  versions.push(release(33));
  const { hit, resolve } = await verifiedSearch(versions);
  assert.equal(hit.versionsTruncated, true);
  assert.equal(hit.compatibleVersionId, release(33).id);
  assert.deepEqual(hit.compatibleVersions.map(v => v.id), Array.from({ length: 32 }, (_, i) => release(33 - i).id));
  assert.equal((await resolve(versions[0].id)).version.id, versions[0].id);
  await assert.rejects(resolve(release(34).id), { code: "VERSION_NOT_FOUND" });
  await assert.rejects(resolve("NotFound"), { code: "VERSION_NOT_FOUND" });
});

test("sub-millisecond publication order and equal instants remain deterministic across repeated queries", async () => {
  const versions = [release(1, { date_published: "2025-01-01T00:00:00.123100Z" }),
    release(3, { date_published: "2025-01-01T01:00:00.123200+01:00" }),
    release(2, { date_published: "2025-01-01T00:00:00.123200Z" })];
  const { hit, resolve } = await verifiedSearch(versions);
  assert.deepEqual(hit.compatibleVersions.map(v => v.id), [release(2).id, release(3).id, release(1).id]);
  versions.reverse();
  assert.equal((await resolve()).version.id, hit.compatibleVersionId);
});

test("version verification remains four-wide, isolates individual failures and stops admitting requests on abort", async () => {
  const hits = Array.from({ length: 9 }, (_, n) => ({ project_id: "Project" + n, project_type: "mod", server_side: "required" }));
  const url = new URL("http://127.0.0.1/?kind=mod&instanceId=" + ID + "&verifyRelease=1");
  for (const interrupt of [false, true]) {
    const controller = new AbortController();
    let active = 0, peak = 0;
    const seen = [];
    const request = findMarketplaceProjects({ url, session: scoped, services: target(), opts: {
      resolver, signal: controller.signal, requestImpl: async (raw, { signal }) => {
        const { pathname } = new URL(raw);
        if (pathname.endsWith("/search")) return jsonResponse({ hits, total_hits: hits.length });
        const project = pathname.split("/")[3];
        seen.push(project);
        peak = Math.max(peak, ++active);
        try {
          if (interrupt) {
            const stopped = new Promise(resolve => signal.addEventListener("abort", resolve, { once: true }));
            if (active === 4) controller.abort();
            await stopped;
          } else await new Promise(resolve => setImmediate(resolve));
          signal.throwIfAborted();
          return jsonResponse(project === "Project3" ? { private: "bad metadata" } : [release(1, {}, project)]);
        } finally { active--; }
      },
    } });
    if (interrupt) {
      await assert.rejects(request, error => {
        assert.equal(error.code, "MARKETPLACE_RELEASES_UNAVAILABLE");
        assert.equal(catalogDetails(error), undefined);
        return true;
      });
      assert.equal(seen.length, 4);
    } else {
      const result = await request;
      assert.equal(result.incomplete, true);
      assert.deepEqual(result.verificationIssue, { source: "modrinth", step: "versions", reason: "invalid" });
      assert.equal(seen.length, hits.length);
      assert.deepEqual(result.results.map(hit => hit.id), hits.map(hit => hit.project_id).filter(id => id !== "Project3"));
      assert.doesNotMatch(JSON.stringify(result), /private|bad metadata/);
    }
    assert.equal(peak, 4);
    assert.equal(active, 0);
    assert.equal(new Set(seen).size, seen.length);
  }
});

function waves(reply, signal) {
  const hits = Array.from({ length: 9 }, (_, n) => ({ project_id: "Project" + n, project_type: "mod", server_side: "required" }));
  const url = new URL("http://127.0.0.1/?kind=mod&instanceId=" + ID + "&verifyRelease=1");
  const seen = [];
  const result = findMarketplaceProjects({ url, session: scoped, services: target(), opts: {
    resolver, signal, requestImpl: async raw => {
      const { pathname } = new URL(raw);
      if (pathname.endsWith("/search")) return jsonResponse({ hits, total_hits: 27 });
      const project = pathname.split("/")[3];
      seen.push(project);
      return reply(Number(project.at(-1))) ?? jsonResponse([release(1, {}, project)]);
    },
  } });
  return { result, seen };
}

function refusal(status, wait) {
  return { status, headers: wait === undefined ? {} : { "retry-after": wait },
    stream: Readable.from(["private-ticket https://private.example/"]) };
}

test("the second wave stops admission, drains slow peers and keeps verified rows in search order", async () => {
  const slow = Promise.withResolvers();
  const wave = Promise.withResolvers();
  const { result, seen } = waves(n => {
    if (n === 4) return slow.promise;
    if (n === 5) return refusal(429, "12");
    if (n === 6) return refusal(503, "77");
    if (n === 7) wave.resolve();
  });
  await wave.promise;
  await new Promise(resolve => setImmediate(resolve));
  slow.resolve(jsonResponse([release(1, {}, "Project4")]));
  const page = await result;
  assert.equal(seen.length, 8);
  assert.equal(page.totalHits, 27);
  assert.equal(page.nextOffset, 20);
  assert.equal(page.incomplete, true);
  assert.deepEqual(page.results.map(row => row.id), ["Project0", "Project1", "Project2", "Project3", "Project4", "Project7"]);
  assert.deepEqual(page.verificationIssue, { source: "modrinth", step: "versions", reason: "http",
    upstreamStatus: 503, retryAfterMs: 77000 });
  assert.doesNotMatch(JSON.stringify(page), /private|https|Project5|Project6|Project8/);
});

test("a 429 without a wait keeps the default over shorter hints without inventing a header", async () => {
  for (const waits of [[refusal(429), refusal(503, "9")], [refusal(429, "42"), refusal(429, "invalid")]]) {
    const { result, seen } = waves(n => waits[n] ?? jsonResponse([]));
    const page = await result;
    assert.equal(seen.length, 4);
    assert.deepEqual(page.results, []);
    assert.equal(page.incomplete, true);
    assert.deepEqual(page.verificationIssue, { source: "modrinth", step: "versions", reason: "http", upstreamStatus: 429 });
  }
});

test("only real 429 or 503 with a verified delay stops later batches; no match is a completed check", async () => {
  for (const [response, issue, count] of [
    [() => refusal(429, "5"), { reason: "http", upstreamStatus: 429, retryAfterMs: 5000 }, 4],
    [() => refusal(503, "8"), { reason: "http", upstreamStatus: 503, retryAfterMs: 8000 }, 4],
    [() => refusal(503, "0"), { reason: "http", upstreamStatus: 503 }, 4],
    [() => refusal(503), { reason: "http", upstreamStatus: 503 }, 9],
    [() => refusal(503, "1, 7"), { reason: "http", upstreamStatus: 503 }, 9],
    [() => refusal(500, "8"), { reason: "http", upstreamStatus: 500 }, 9],
    [() => { throw Object.assign(new Error("private-ticket"), { code: "HTTP_ERROR", detail: { status: 429 } }); },
      { reason: "network" }, 9],
    [() => jsonResponse([]), null, 9],
  ]) {
    const { result, seen } = waves(n => n === 0 ? response() : jsonResponse([]));
    const page = await result;
    assert.equal(seen.length, count);
    assert.deepEqual(page.results, []);
    assert.equal(page.incomplete, Boolean(issue));
    if (issue) assert.deepEqual(page.verificationIssue, { source: "modrinth", step: "versions", ...issue });
    else assert.ok(!("verificationIssue" in page));
    assert.doesNotMatch(JSON.stringify(page), /private|https/);
  }
});

test("unrequested rows do not mask total failure; a longer explicit wait beats the default", async () => {
  const { result, seen } = waves(n => n === 2 ? refusal(503, "95") : refusal(429));
  await assert.rejects(result, error => {
    assert.equal(error.status, 502);
    assert.equal(error.code, "MARKETPLACE_RELEASES_UNAVAILABLE");
    assert.deepEqual(catalogDetails(error), { source: "modrinth", step: "versions", reason: "http",
      upstreamStatus: 503, retryAfterMs: 95000 });
    assert.doesNotMatch(error.message, /private|https/);
    return true;
  });
  assert.equal(seen.length, 4);
});

test("an empty page is complete, but an invalid project ID is neither a verified non-match nor a request", async () => {
  const url = new URL("http://127.0.0.1/?kind=mod&instanceId=" + ID + "&verifyRelease=1");
  const hits = [], seen = [];
  const search = () => findMarketplaceProjects({ url, session: scoped, services: target(), opts: {
    resolver, requestImpl: async raw => {
      const { pathname } = new URL(raw);
      if (pathname.endsWith("/search")) return jsonResponse({ hits, total_hits: hits.length });
      seen.push(pathname);
      return jsonResponse([]);
    },
  } });
  const empty = await search();
  assert.deepEqual(empty.results, []);
  assert.equal(empty.incomplete, false);
  assert.ok(!("verificationIssue" in empty));
  hits.push({ project_id: "private-ticket/path" }, { project_id: PROJECT });
  const partial = await search();
  assert.deepEqual(seen, ["/v2/project/" + PROJECT + "/version"]);
  assert.deepEqual(partial.results, []);
  assert.equal(partial.incomplete, true);
  assert.deepEqual(partial.verificationIssue, { source: "modrinth", step: "search", reason: "invalid" });
  assert.doesNotMatch(JSON.stringify(partial), /private-ticket/);
});

test("cancelling a later wave preserves earlier results without reporting cancellation as a source failure", async () => {
  const abort = new AbortController();
  const { result, seen } = waves(n => {
    if (n === 7) abort.abort(new Error("private-ticket"));
    if (n >= 4) return new Promise(resolve => setImmediate(() => resolve(jsonResponse([]))));
  }, abort.signal);
  const page = await result;
  assert.equal(seen.length, 8);
  assert.equal(page.incomplete, true);
  assert.deepEqual(page.results.map(row => row.id), ["Project0", "Project1", "Project2", "Project3"]);
  assert.ok(!("verificationIssue" in page));
  assert.doesNotMatch(JSON.stringify(page), /private|https/);
});

test("damaged, ambiguous, mismatched or mixed replies never supply a fallback version", async () => {
  const bad = [
    { project_id: "Other001" }, { project_id: undefined }, { status: "draft" }, { status: undefined },
    { version_type: "nightly" }, { version_number: "bad\nlabel" }, { version_number: "https://private/" },
    { version_number: "x".repeat(129) }, { date_published: "2025-02-30T12:00:00Z" },
    { date_published: "2025-01-01T00:00:00" }, { game_versions: ["1.20.2"] }, { loaders: ["quilt"] },
    { loaders: ["fabric", "bukkit"] }, { dependencies: [null] },
  ].map((patch, i) => release(i + 2, patch));
  for (const mutate of [
    (file, row) => { file.url = file.url.replace(row.id, "other123"); },
    file => { file.url = file.url.replace(PROJECT, "other123"); },
    file => { file.url += "?private=token"; },
    file => { file.url = "https://example.invalid/mod.jar"; },
    file => { file.filename = "alias.jar"; },
    file => { file.env = { server: "unsupported" }; },
    file => { file.file_type = "required-resource-pack"; },
    file => { file.size = 0; }, file => { file.size = Number.MAX_SAFE_INTEGER; },
    file => { file.hashes.sha1 = "bad"; }, file => { file.hashes.sha512 = "0".repeat(127); },
    (file, row) => { row.files.push({ ...file }); },
    (file, row) => { file.primary = false; row.files.push({ ...file, filename: "other.jar" }); },
    (file, row) => { row.files.push({ ...file, primary: false }); file.hashes = {}; },
  ]) {
    const row = release(100 + bad.length);
    mutate(row.files[0], row);
    bad.push(row);
  }
  bad.push(release(70), release(70, { version_type: "alpha" }));
  bad.push({ id: VERSION, game_versions: ["1.21.4"], loaders: ["fabric"],
    files: [{ filename: "fixture.jar", hashes: { sha1, sha512 } }] });
  const unusable = await verifiedSearch(bad);
  assert.equal(unusable.hit, undefined);
  await assert.rejects(unusable.resolve(), { code: "VERSION_NOT_FOUND" });
  const good = release(1);
  const { hit, resolve } = await verifiedSearch([...bad, good]);
  assert.deepEqual(hit.compatibleVersions.map(v => v.id), [good.id]);
  assert.equal((await resolve()).version.id, good.id);
  await assert.rejects(resolve(release(70).id), { code: "VERSION_NOT_FOUND" });
  for (const patch of [{ server_side: "unsupported" }, { status: "rejected" }, { project_type: "modpack" }]) {
    assert.equal((await verifiedSearch([good], { hit: patch })).hit, undefined);
  }
});

test("Paper can select a shared proxy distribution, not a proxy-only, split or mixed mod release", async () => {
  const shared = release(1, { loaders: ["folia", "paper", "velocity"] });
  const split = release(3, { loaders: ["paper", "velocity"] });
  split.files.push({ ...split.files[0], primary: false, filename: "proxy.jar",
    url: split.files[0].url.replace(/[^/]+$/, "proxy.jar") });
  const { hit, resolve } = await verifiedSearch([release(5, { loaders: ["velocity"] }),
    release(4, { loaders: ["paper", "velocity", "fabric"] }), split, shared], { core: "paper" });
  assert.deepEqual(hit.compatibleVersions.map(v => v.id), [shared.id]);
  assert.equal((await resolve()).version.id, shared.id);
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
