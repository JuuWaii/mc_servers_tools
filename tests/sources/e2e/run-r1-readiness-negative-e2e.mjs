#!/usr/bin/env node
// Round28: R1 production HTTP readiness negative evidence. Real HTTP import,
// real HTTP managed-JDK import/binding, trusted existing Vanilla cache, real
// core-write/receipt service (POST /core has no cache path), HTTP eligibility.
// Loopback HTTP only; no external download, standalone daemon, EULA, or game.
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { copyFile, lstat, mkdir, readFile, readdir, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { openDatabase } from "../../../backend/db/database.js";
import { AuditRepository, InstanceRepository, JavaBindingRepository, RuntimeRepository } from "../../../backend/db/repositories.js";
import { EventBus } from "../../../backend/server/events.js";
import { createApp } from "../../../backend/server/app.js";
import { SessionStore } from "../../../backend/auth/sessions.js";
import { InstanceService } from "../../../backend/runtime/instance-service.js";
import { InstanceLocks } from "../../../backend/runtime/instance-locks.js";
import { CoreReceiptStore } from "../../../backend/runtime/core-receipts.js";
import { OperationService } from "../../../backend/runtime/operations.js";
import { JavaService } from "../../../backend/runtime/java-service.js";
import { writeCoreArtifact } from "../../../backend/sources/core-write.mjs";
import { makeDataDir, removeDataDir } from "./lib.mjs";

const ROOT = fileURLToPath(new URL("../../../", import.meta.url));
const CACHE = join(ROOT, ".local", "acceptance", "artifacts", "vanilla-1.20.4", "server.jar");
const CACHE_SHA256 = "c03fa6f39daa69ddf413c965a3a83084db746a7a138ce535a693293b5472d363";
const CACHE_SHA1 = "8dd1a28015f51b1803213892b50b7b4fc76e594d";
const CACHE_SIZE = 49150256;
const JDK_HOME = join(ROOT, ".local", "managed-jdks", "temurin-17", "Contents", "Home");
const JDK_BIN = join(JDK_HOME, "bin", "java");
const TOKEN = randomUUID().replace(/-/g, "") + randomUUID().replace(/-/g, "");
const EVIDENCE = join(ROOT, "tests", "sources", "e2e", "evidence", "r1-readiness-negative.json");

function digest(buf, algo = "sha256") { return createHash(algo).update(buf).digest("hex"); }
async function treeHash(root) {
  const out = [];
  async function walk(dir, rel = "") {
    for (const ent of (await readdir(dir, { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name))) {
      const p = join(dir, ent.name); const r = rel ? `${rel}/${ent.name}` : ent.name;
      const st = await lstat(p);
      if (st.isSymbolicLink()) throw new Error(`symlink ${r}`);
      if (st.isDirectory()) await walk(p, r);
      else if (st.isFile()) out.push(`${r}\0${digest(await readFile(p))}`);
    }
  }
  await walk(root);
  return digest(Buffer.from(out.join("\n")));
}
async function main() {
  const dataDir = await makeDataDir();
  const db = openDatabase(join(dataDir, "data", "mc001.sqlite"), join(ROOT, "backend", "db", "migrations"));
  const bus = new EventBus({ bufferSize: 300 });
  const instances = new InstanceRepository(db);
  const audit = new AuditRepository(db);
  const runtimes = new RuntimeRepository(db);
  const bindings = new JavaBindingRepository(db);
  const config = { dataDir, port: 0, host: "127.0.0.1", token: TOKEN, limits: { maxBodyBytes: 1024 * 1024, eventBufferSize: 300 } };
  const instanceLocks = new InstanceLocks({ db, ownerPid: process.pid, bootId: String(Date.now()) });
  const coreReceipts = new CoreReceiptStore({ db, locks: instanceLocks, installerVersion: "r1-readiness-negative" });
  const operations = new OperationService({ db, bus, audit });
  const instanceService = new InstanceService({ instances, audit, bus, dataDir, bindings });
  const javaService = new JavaService({ runtimes, bindings, instances, audit, bus, dataDir, javaRoots: [join(ROOT, ".local", "managed-jdks")] });
  const services = { instances, audit, runtimes, bindings, instanceService, instanceLocks, coreReceipts, operations, javaService };
  const app = createApp({ config, bus, services, tokenStore: new SessionStore({ db, staticToken: TOKEN }), logger: { error() {}, log() {} } });
  await new Promise((r) => app.server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${app.server.address().port}`;
  const headers = { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" };
  const request = async (path, { method = "GET", body, expect = 200 } = {}) => {
    const res = await fetch(base + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
    const text = await res.text(); let json = null; try { json = text ? JSON.parse(text) : null; } catch {}
    assert.equal(res.status, expect, `${method} ${path}: ${res.status} ${text}`);
    return json;
  };
  const poll = async (id) => {
    for (let i = 0; i < 300; i++) {
      const { operation } = await request(`/api/v1/operations/${id}`);
      if (operation.state === "succeeded") return operation;
      if (["failed", "cancelled"].includes(operation.state)) throw new Error(`operation ${operation.state}: ${JSON.stringify(operation.error)}`);
      await new Promise((r) => setTimeout(r, 50));
    }
    throw new Error("operation timeout");
  };
  try {
    const evidence = { at: new Date().toISOString(), network: false, externalNetworkUsed: false, loopbackHttpUsed: true, standaloneDaemonStarted: false, eulaTouched: false, installerExecuted: false,
      launcherExecuted: false, gameStarted: false, activePreviewTouched: false, productRoutesModified: false };
    // Trusted existing cache verification.
    const cacheStat = await stat(CACHE);
    assert.equal(cacheStat.size, CACHE_SIZE);
    assert.equal(await digest(await readFile(CACHE)), CACHE_SHA256);
    assert.equal(await digest(await readFile(CACHE), "sha1"), CACHE_SHA1);
    assert.equal((await lstat(CACHE)).isSymbolicLink(), false);
    evidence.cache = { sha256: CACHE_SHA256, sha1: CACHE_SHA1, size: CACHE_SIZE, network: false, trustedExisting: true };
    // Legal locally generated directory fixture.
    const pack = join(dataDir, "imports", "legal-pack");
    await mkdir(join(pack, "mods"), { recursive: true });
    await writeFile(join(pack, "server.properties"), "motd=round28-legal\n");
    await writeFile(join(pack, "mods", "fixture.jar"), "benign-fixture");
    const inspected = await request("/api/v1/imports/inspect", { method: "POST", body: { path: pack } });
    const committed = await request("/api/v1/imports", { method: "POST", body: {
      planId: inspected.planId, confirm: true, name: "R1 NEG A", mcVersion: "1.20.4", core: "vanilla",
    }, expect: 202 });
    await poll(committed.operation.id);
    const committedB = await request("/api/v1/imports", { method: "POST", body: {
      planId: (await request("/api/v1/imports/inspect", { method: "POST", body: { path: pack } })).planId,
      confirm: true, name: "R1 NEG B", mcVersion: "1.20.4", core: "vanilla",
    }, expect: 202 });
    await poll(committedB.operation.id);
    const list = await request("/api/v1/instances");
    const a = list.items.find((i) => i.name === "R1 NEG A");
    const b = list.items.find((i) => i.name === "R1 NEG B");
    assert.ok(a && b);
    evidence.import = { a: a.id, b: b.id, legalLocalPack: true };
    const aRoot = join(dataDir, "instances", a.id);
    const bRoot = join(dataDir, "instances", b.id);
    const eulaPaths = [aRoot, bRoot].map(root => join(root, "eula.txt"));
    const initialEula = await Promise.all(eulaPaths.map(file => readFile(file, "utf8")));
    for (const contents of initialEula) assert.equal(contents, "eula=false\n");
    const bBefore = await treeHash(bRoot);
    // Real HTTP managed JDK import + binding on A only.
    const jdk = await request("/api/v1/runtimes/import", { method: "POST", body: { absPath: JDK_BIN, consentToProbeJava: true }, expect: 201 });
    const runtimeId = jdk.runtime.id;
    const bound = await request(`/api/v1/instances/${a.id}/java-binding`, { method: "PUT", body: { runtimeId, confirm: true }, expect: 200 });
    assert.equal(jdk.runtime.major, 17);
    assert.match(jdk.runtime.version, /^17\./);
    assert.equal(bound.binding.version, jdk.runtime.version);
    evidence.jdk = { managed: "temurin-17", runtimeId, boundToA: true, probe: "java -version", major: jdk.runtime.major, version: bound.binding.version };
    // Actual POST /core has no cache-path/offline parameter (negative, documented).
    evidence.coreApi = {
      attemptedActualHttpCore: false,
      reason: "POST /api/v1/instances/{id}/core resolves provider/network and has no cachePath/offline parameter; using trusted cached artifact would silently bypass provider provenance. Recorded as unsupported for offline cache.",
      documentedRoute: "backend/sources/routes.mjs handleCore",
    };
    // Genuine core-write/receipt service with the trusted cache (not direct DB/manual write).
    const cacheCopy = join(dataDir, "trusted-vanilla-cache.jar");
    await copyFile(CACHE, cacheCopy);
    assert.equal(await digest(await readFile(cacheCopy)), CACHE_SHA256);
    const op = operations.create({ kind: "r1.negative.core.install", instanceId: a.id });
    operations.start(op, async (ctx) => writeCoreArtifact({
      instanceId: a.id, root: aRoot, services, source: "mojang",
      resolved: { gameVersion: "1.20.4", loader: null, javaMajor: 17, capabilities: null },
      artifact: { fileName: "server.jar", hashes: { sha1: CACHE_SHA1 } },
      downloaded: { cachePath: cacheCopy, sha256: CACHE_SHA256, sha1: CACHE_SHA1, size: CACHE_SIZE,
        finalUrl: `https://piston-data.mojang.com/v1/objects/${CACHE_SHA1}/server.jar` },
      operationId: op.id, signal: ctx.signal, beginCommit: ctx.beginCommit, commitWarning: ctx.commitWarning,
    }));
    await op.done;
    assert.equal(op.state, "succeeded", JSON.stringify(op.error));
    const receipt = coreReceipts.getActive(a.id);
    assert.ok(receipt);
    assert.equal(receipt.artifactSha256, CACHE_SHA256);
    assert.equal(await digest(await readFile(join(aRoot, "server", "server.jar"))), CACHE_SHA256);
    evidence.core = { receiptId: receipt.id, provider: receipt.provider, sha256: receipt.artifactSha256,
      actualHttpCoreUnsupportedForCache: true, viaGenuineCoreWriteService: true };
    const eligA = await request(`/api/v1/instances/${a.id}/startup-eligibility`);
    const check = (x, code) => x.checks.find((c) => c.code === code);
    assert.equal(check(eligA, "CORE_RECEIPT_PRESENT").ok, true);
    assert.equal(check(eligA, "JAVA_BINDING_READY").ok, true);
    assert.equal(check(eligA, "EULA_CONSENT_PRESENT").ok, false);
    assert.equal(eligA.eligibility, "blocked");
    assert.equal(eligA.artifactBytesVerified, false);
    evidence.eligibilityA = { receipt: true, javaBinding: true, eula: false, eligibility: eligA.eligibility, artifactBytesVerified: false };
    const bAfter = await treeHash(bRoot);
    assert.equal(bAfter, bBefore);
    const eligB = await request(`/api/v1/instances/${b.id}/startup-eligibility`);
    assert.equal(check(eligB, "CORE_RECEIPT_PRESENT").ok, false);
    assert.equal(check(eligB, "JAVA_BINDING_READY").ok, false);
    assert.equal(check(eligB, "EULA_CONSENT_PRESENT").ok, false);
    evidence.eligibilityB = { receipt: false, javaBinding: false, eula: false, eligibility: eligB.eligibility, unchanged: true };
    evidence.otherInstance = { id: b.id, treeHashBefore: bBefore, treeHashAfter: bAfter, unchanged: true };
    assert.deepEqual(await Promise.all(eulaPaths.map(file => readFile(file, "utf8"))), initialEula);
    evidence.eula = { aUnaccepted: true, bUnaccepted: true, blocked: true };
    evidence.result = "PASS (real HTTP import/JDK/binding/eligibility; trusted cached core via genuine service; EULA blocks; other instance unchanged; no network/MC/EULA)";
    const evidenceOut = process.env.MC_EVIDENCE_OUT;
    if (evidenceOut) await writeFile(evidenceOut, JSON.stringify(evidence, null, 2) + "\n", { flag: "wx" });
    else console.error("evidence not written (set MC_EVIDENCE_OUT to a new path)");
    console.log(evidence.result);
  } finally {
    await new Promise((r) => app.server.close(r));
    db.close();
    await removeDataDir(dataDir);
  }
}
main().catch((e) => { console.error("R1 READINESS NEGATIVE FAIL:", e.stack || e.message); process.exitCode = 1; });
