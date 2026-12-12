import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";

const gameVersion = "1.21.4";
const pack = { id: "Pack0001", version: "VerPack1", title: "Recovery Pack Fixture", type: "modpack", file: "recovery.mrpack" };
const component = { id: "Comp0001", version: "VerComp1", title: "Recovery Mod Fixture", type: "mod", file: "recovery-mod.jar" };
const failing = { id: "CompFail", version: "VerFail1", title: "Retry Mod Fixture", type: "mod", file: "retry-mod.jar" };
const projectList = [pack, component, failing];

function zip(root, item, contents) {
  const tree = join(root, item.id);
  mkdirSync(tree);
  for (const [name, value] of Object.entries(contents)) {
    writeFileSync(join(tree, name), JSON.stringify(value));
  }
  const artifact = join(root, item.file);
  execFileSync("/usr/bin/zip", ["-q", artifact, ...Object.keys(contents)], { cwd: tree });
  return readFileSync(artifact);
}

// The disposable daemon still uses production routes, source rules, content
// verification, staging and SQLite. Only Modrinth's transport is replaced.
const preload = `import dns from "node:dns/promises";
import http from "node:http";
import https from "node:https";
import { syncBuiltinESMExports } from "node:module";
const hosts = new Set(["api.modrinth.com", "cdn.modrinth.com"]);
const lookup = dns.lookup;
dns.lookup = (host, options, ...rest) => hosts.has(host) ?
  Promise.resolve(options?.all ? [{ address: "8.8.8.8", family: 4 }] : { address: "8.8.8.8", family: 4 }) :
  lookup.call(dns, host, options, ...rest);
https.request = (options, callback) => {
  if (!options || typeof options !== "object" || !hosts.has(options.hostname)) throw new Error("Unexpected fixture HTTPS origin");
  return http.request({
    host: "127.0.0.1", port: Number(process.env.MC001_TEST_MARKET_ORIGIN),
    method: options.method, path: options.path, headers: options.headers, timeout: options.timeout,
  }, callback);
};
syncBuiltinESMExports();`;

const digest = (algorithm, bytes) => createHash(algorithm).update(bytes).digest("hex");
const artifactPath = item => `/data/${item.id}/versions/${item.version}/${item.file}`;

export async function createMarketOrigin(root) {
  const assets = new Map(projectList.map(item => [
    item.id,
    item.type === "modpack" ? zip(root, item, { "modrinth.index.json": {
      formatVersion: 1, game: "minecraft", versionId: "1.0.0", name: item.title, files: [],
      dependencies: { minecraft: gameVersion, "fabric-loader": "0.16.9" },
    } }) : zip(root, item, { "fabric.mod.json": {
      schemaVersion: 1, id: item.id === failing.id ? "retry_fixture" : "recovery_fixture",
      version: "1.0.0", name: item.title, environment: "*",
    } }),
  ]));
  const downloads = new Map();
  const gates = new Map();
  let corrupt = failing.id;
  const server = createServer(async (req, res) => {
    const url = new URL(req.url, "http://127.0.0.1");
    const json = value => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(value));
    };
    if (req.headers.host === "api.modrinth.com") {
      if (url.pathname === "/v2/search") {
        const query = (url.searchParams.get("query") ?? "").toLowerCase();
        const facets = url.searchParams.get("facets") ?? "";
        const list = projectList.filter(item => item.title.toLowerCase().includes(query) && facets.includes(`project_type:${item.type}`));
        return json({ total_hits: list.length, hits: list.map(item => ({
          project_id: item.id, slug: item.id.toLowerCase(), title: item.title, server_side: "required",
          description: "Synthetic marketplace recovery fixture", categories: ["fabric"], versions: [gameVersion], downloads: 1, follows: 1,
        })) });
      }
      const [, , , id, action] = url.pathname.split("/");
      const item = projectList.find(candidate => candidate.id === id);
      if (item && !action) return json({ id, slug: id.toLowerCase(), title: item.title, project_type: item.type,
        license: { id: "MIT", name: "MIT" }, server_side: "required", client_side: "optional" });
      if (item && action === "version") {
        const bytes = assets.get(id);
        return json([{ id: item.version, name: "Fixture 1.0.0", version_number: "1.0.0", loaders: ["fabric"],
          game_versions: [gameVersion], dependencies: [], files: [{ primary: true, filename: item.file,
            url: `https://cdn.modrinth.com${artifactPath(item)}`, size: bytes.length,
            hashes: { sha1: digest("sha1", bytes), sha512: digest("sha512", bytes) },
          }] }]);
      }
    }
    if (req.headers.host === "cdn.modrinth.com") {
      const item = projectList.find(candidate => artifactPath(candidate) === url.pathname);
      if (item) {
        downloads.set(item.id, (downloads.get(item.id) ?? 0) + 1);
        await gates.get(item.id)?.promise;
        let bytes = assets.get(item.id);
        if (corrupt === item.id) {
          corrupt = null;
          bytes = Buffer.from(bytes);
          bytes[0] ^= 1;
        }
        res.writeHead(200, { "content-length": bytes.length, "content-type": "application/octet-stream" });
        res.end(bytes);
        return;
      }
    }
    res.writeHead(404);
    res.end();
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const preloadPath = join(root, "market-preload.mjs");
  writeFileSync(preloadPath, preload, { mode: 0o600 });
  return {
    items: { pack, component, failing },
    preloadPath,
    port: server.address().port,
    count(item) { return downloads.get(item.id) ?? 0; },
    hold(item) {
      let release;
      const promise = new Promise(resolve => { release = resolve; });
      gates.set(item.id, { promise, release });
      return release;
    },
    async close() {
      for (const gate of gates.values()) gate.release();
      await new Promise(resolve => { server.close(resolve); server.closeAllConnections(); });
    },
    sha256(item) { return digest("sha256", assets.get(item.id)); },
  };
}
