import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import { chmod, mkdir, mkdtemp, readFile, readdir, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { fileURLToPath } from "node:url";

import { SessionStore } from "../../../backend/auth/sessions.js";
import { openDatabase } from "../../../backend/db/database.js";
import { AuditRepository, InstanceRepository } from "../../../backend/db/repositories.js";
import { CoreReceiptStore } from "../../../backend/runtime/core-receipts.js";
import { InstanceLocks } from "../../../backend/runtime/instance-locks.js";
import { InstanceService } from "../../../backend/runtime/instance-service.js";
import { OperationService } from "../../../backend/runtime/operations.js";
import { createApp } from "../../../backend/server/app.js";
import { EventBus } from "../../../backend/server/events.js";
import { MarketplaceAttempts } from "../../../backend/sources/marketplace-attempts.mjs";

const migrations = fileURLToPath(new URL("../../../backend/db/migrations/", import.meta.url));
const HOST = "downloads.custom.example";
const ADMIN = "1".repeat(64);
const A = "2".repeat(64);
const B = "3".repeat(64);
const OTHER_A = "4".repeat(64);
const VIEWER = "5".repeat(64);
const DATA = "SYNTHETIC fixture; no class files execute";
const INITIAL = { name: "Synthetic source", manifestUrl: `https://${HOST}/index.json`, kinds: ["plugin", "mod", "modpack", "core"], trustConfirmed: true };
const sha256 = buffer => createHash("sha256").update(buffer).digest("hex");
const json = value => response(Buffer.from(JSON.stringify(value)));

function response(buffer) {
  return { status: 200, headers: { "content-length": String(buffer.length) }, stream: Readable.from([buffer]) };
}

export async function fixture(t) {
  const dir = await mkdtemp(join(tmpdir(), "mc001-custom-source-"));
  const cache = join(dir, "cache", "artifacts");
  let db, server;
  t.after(async () => {
    if (server?.listening) await new Promise(resolve => server.close(resolve));
    db?.close();
    for (const id of await readdir(cache).catch(() => [])) await chmod(join(cache, id), 0o700);
    await rm(dir, { recursive: true, force: true });
  });
  await mkdir(join(dir, "instances"), { recursive: true });
  db = openDatabase(join(dir, "db.sqlite"), migrations);
  const bus = new EventBus({ bufferSize: 100 });
  const audit = new AuditRepository(db);
  const instances = new InstanceRepository(db);
  const instanceService = new InstanceService({ instances, audit, bus, dataDir: dir });
  const instanceLocks = new InstanceLocks({ db, ownerPid: process.pid, bootId: "custom-source-test" });
  const coreReceipts = new CoreReceiptStore({ db, locks: instanceLocks });
  const operations = new OperationService({ db, audit, bus });
  const marketplaceAttempts = new MarketplaceAttempts({ db, operations, instances });
  const paper = instanceService.create({ name: "Synthetic Paper A", core: "paper", mcVersion: "1.21.4" });
  const fabric = instanceService.create({ name: "Synthetic Fabric B", core: "fabric", mcVersion: "1.21.4", loader: "fabric" });
  const archive = (filename, files) => {
    const dest = join(dir, filename);
    execFileSync("python3", ["-c", "import sys,json,zipfile\nwith zipfile.ZipFile(sys.argv[1],'w') as z:\n for name,text in json.loads(sys.argv[2]).items(): z.writestr(name,text)\n", dest, JSON.stringify(files)]);
    return readFile(dest);
  };
  const jar = await archive("test-plugin.jar", { "plugin.yml": "name: Fixture\nmain: fixture.Plugin\nversion: 1\n", "fixture.txt": DATA });
  const mod = await archive("test-mod.jar", { "fabric.mod.json": JSON.stringify({ id: "test", version: "1", environment: "server" }) });
  const clientMod = await archive("client-mod.jar", { "fabric.mod.json": JSON.stringify({ id: "test-client", version: "1", environment: "client" }) });
  const pack = await archive("test.mrpack", { "modrinth.index.json": JSON.stringify({
    formatVersion: 1, game: "minecraft", name: "Fixture Pack", versionId: "1.0.0",
    dependencies: { minecraft: "1.21.4", "fabric-loader": "0.16.14" }, files: [],
  }), "overrides/server.properties": "motd=Fixture pack\nserver-ip=0.0.0.0\nenable-rcon=true\nenable-query=true\nenable-jmx-monitoring=true\n",
  "overrides/script.sh": "DO NOT RUN FIXTURE\n" });
  const files = new Map([["/plugin.jar", jar], ["/mod.jar", mod], ["/client.jar", clientMod], ["/pack.mrpack", pack], ["/paper.jar", jar]]);
  const entry = (id, kind, path, extra = {}) => ({
    id, kind, name: "Fixture " + id, version: "1.0.0", gameVersion: "1.21.4", url: `https://${HOST}${path}`,
    fileName: path.slice(1), size: files.get(path).length, sha256: sha256(files.get(path)), license: "MIT", ...extra,
  });
  const manifest = { schemaVersion: 1, entries: [
    entry("plugin", "plugin", "/plugin.jar"),
    entry("newer", "plugin", "/plugin.jar", { gameVersion: "1.21.5" }),
    entry("mod", "mod", "/mod.jar", { loader: "fabric" }),
    entry("client-mod", "mod", "/client.jar", { loader: "fabric" }),
    entry("pack", "modpack", "/pack.mrpack", { loader: "fabric" }),
    entry("paper", "core", "/paper.jar", { provider: "paper", build: "42" }),
  ] };
  const requests = [];
  const options = { redirect: null, manifestResponse: null, addresses: null, paperSha256: sha256(jar) };
  const resolver = async () => options.addresses ?? [{ address: "93.184.216.34", family: 4 }];
  const customSourceTransport = {
    resolver,
    requestImpl: async (raw, opts) => {
      assert.equal(opts.headers.authorization, undefined);
      const url = new URL(raw);
      assert.equal(url.hostname, HOST);
      requests.push(url.pathname);
      if (url.pathname === "/index.json") return options.manifestResponse ?? json(manifest);
      if (options.redirect && url.pathname === "/plugin.jar") return {
        status: 302, headers: { location: options.redirect }, stream: Readable.from([]),
      };
      return response(files.get(url.pathname));
    },
  };
  const customSourceOfficialOptions = {
    resolver,
    requestImpl: async raw => {
      const url = new URL(raw);
      if (url.pathname.endsWith("/paper")) return json({ versions: { "1.21": ["1.21.4"] } });
      if (url.pathname.endsWith("/builds")) return json([{ id: 42, channel: "STABLE", downloads: { "server:default": {
        name: "official.jar", url: "https://fill-data.papermc.io/official.jar", checksums: { sha256: options.paperSha256 }, size: jar.length,
      } } }]);
      return json({ versions: [] });
    },
  };
  const tokenStore = new SessionStore({ db, staticToken: [
    { token: ADMIN },
    { token: A, scopes: ["read", "operate"], instanceIds: [paper.id] },
    { token: B, scopes: ["read", "operate", "admin"], instanceIds: [fabric.id] },
    { token: OTHER_A, scopes: ["read", "operate"], instanceIds: [paper.id] },
    { token: VIEWER, scopes: ["read"], instanceIds: [paper.id] },
  ] });
  const services = { instances, instanceService, instanceLocks, coreReceipts, operations, marketplaceAttempts, audit,
    customSourceTransport, customSourceOfficialOptions };
  ({ server } = createApp({ config: {
    dataDir: dir, host: "127.0.0.1", port: 0, limits: { maxBodyBytes: 128 * 1024, eventBufferSize: 100 },
  }, bus, services, tokenStore, logger: { error() {}, log() {} } }));
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const url = `http://127.0.0.1:${server.address().port}`;
  const base = url + "/api/v1";
  async function call(path, { token = ADMIN, method = "GET", body, key } = {}) {
    const res = await fetch(base + path, {
      method,
      headers: { authorization: `Bearer ${token}`, ...(body ? { "content-type": "application/json" } : {}),
        ...(key ? { "idempotency-key": key } : {}) },
      body: body && JSON.stringify(body),
    });
    return { status: res.status, ...(await res.json()) };
  }
  const source = async () => {
    const response = await call("/sources/custom", { method: "POST", body: INITIAL });
    assert.equal(response.status, 201, JSON.stringify(response));
    return `/sources/custom/${response.source.id}`;
  };
  const review = async (path, selection, token = ADMIN) => {
    const response = await call(path + "/plan", { method: "POST", token, body: selection });
    assert.equal(response.status, 200, JSON.stringify(response));
    assert.equal(response.plan.installable, true, JSON.stringify(response.plan));
    return { ...selection, confirm: true, trustConfirmed: true, expectedSha256: response.plan.file.sha256,
      reviewId: response.plan.reviewId };
  };
  async function install(path, body, token = ADMIN, key = randomUUID()) {
    const accepted = await call(path + "/install", { method: "POST", token, body, key });
    assert.equal(accepted.status, 202, JSON.stringify(accepted));
    await operations.whenSettled(accepted.operation.id);
    const polled = await call(`/sources/marketplace/install-attempts/${key}`, { token });
    assert.equal(polled.status, 200);
    return { key, ...polled };
  }
  return { url, call, source, review, install, paper, fabric, dir, manifest, files, options, requests, coreReceipts };
}


export { A, ADMIN, B, HOST, INITIAL, OTHER_A, VIEWER, response, sha256 };
