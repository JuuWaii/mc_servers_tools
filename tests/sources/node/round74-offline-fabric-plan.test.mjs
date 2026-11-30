import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import pins from "../fixtures/round74-offline-fabric-pins.json" with { type: "json" };
import { FIXED_PLAN, OfflinePlanError, validateOfflineFabricPlan } from "../lib/offline-fabric-plan.mjs";

const clone = () => structuredClone(FIXED_PLAN);
function throwsCode(fn, code) {
  assert.throws(fn, (e) => e instanceof OfflinePlanError && e.code === code);
}

test("R74 fixed coherent plan validates as prepared-not-installed", () => {
  const out = validateOfflineFabricPlan();
  assert.equal(out.ok, true);
  assert.equal(out.status, "prepared-not-installed");
  assert.deepEqual(out.blockers, ["CORE_RECEIPT_REQUIRED", "EULA_REQUIRED", "NO_RUNTIME_PROOF"]);
  assert.equal(out.relations.game, "1.21.4");
  assert.equal(out.relations.loader, "0.16.10");
  assert.equal(out.relations.classPathCount, 8);
  assert.equal(Object.isFrozen(FIXED_PLAN), true);
});

test("R74 launch pins and ordered classpath match the fixed fixture and reject a changed launcher", () => {
  assert.equal(FIXED_PLAN.cache["derived-launch"].sha256, pins.derivedLaunch.sha256);
  assert.equal(FIXED_PLAN.cache["derived-launch"].size, pins.derivedLaunch.size);
  assert.deepEqual(FIXED_PLAN.core.launchJar.classPath, pins.derivedLaunch.classPath);
  assert.equal(FIXED_PLAN.cache["generated-launcher"].sha256, pins.generatedLauncherSha256);

  const alternateLauncher = Buffer.from("synthetic prior Fabric launcher");
  const invalid = clone();
  invalid.cache["derived-launch"].sha256 = createHash("sha256").update(alternateLauncher).digest("hex");
  invalid.cache["derived-launch"].size = alternateLauncher.length;
  throwsCode(() => validateOfflineFabricPlan(invalid), "CACHE_RELATION_MISMATCH");
});

test("R74 caller filesystem authority is rejected", () => {
  const p = clone(); p.root = "/tmp/authority";
  throwsCode(() => validateOfflineFabricPlan(p), "CALLER_PATH_AUTHORITY_REJECTED");
  const q = clone(); q.cache.asm.path = "/tmp/asm.jar";
  throwsCode(() => validateOfflineFabricPlan(q), "CALLER_PATH_AUTHORITY_REJECTED");
});

test("R74 no copy/install/execute/receipt/eula/world caller fields", () => {
  for (const key of ["copy", "install", "executable", "receipt", "eula", "world"]) {
    const p = clone(); p[key] = true;
    throwsCode(() => validateOfflineFabricPlan(p), "CALLER_PATH_AUTHORITY_REJECTED");
  }
});

test("R74 generated launcher cannot be relabeled official/signed", () => {
  const p = clone(); p.cache["generated-launcher"].officialHash = true;
  throwsCode(() => validateOfflineFabricPlan(p), "CACHE_RELATION_MISMATCH");
  const q = clone(); q.cache["generated-launcher"].sha256 = "0".repeat(64);
  throwsCode(() => validateOfflineFabricPlan(q), "CACHE_RELATION_MISMATCH");
  assert.equal(FIXED_PLAN.cache["generated-launcher"].officialHash, false);
  assert.equal(FIXED_PLAN.cache["generated-launcher"].signed, false);
});

test("R74 derived launch jar cannot be relabeled official", () => {
  const p = clone(); p.cache["derived-launch"].officialHash = true;
  throwsCode(() => validateOfflineFabricPlan(p), "CACHE_RELATION_MISMATCH");
  const q = clone(); q.cache["derived-launch"].sha256 = "0".repeat(64);
  throwsCode(() => validateOfflineFabricPlan(q), "CACHE_RELATION_MISMATCH");
  assert.equal(FIXED_PLAN.cache["derived-launch"].officialHash, false);
});

test("R74 manifest/core/loader/installer exact relation", () => {
  const p = clone(); p.manifest.loader.version = "0.20.1";
  throwsCode(() => validateOfflineFabricPlan(p), "MANIFEST_MISMATCH");
  const q = clone(); q.manifest.installer.version = "1.1.2";
  throwsCode(() => validateOfflineFabricPlan(q), "MANIFEST_MISMATCH");
  const r = clone(); r.core.game.minecraft = "1.20.4";
  throwsCode(() => validateOfflineFabricPlan(r), "CORE_RELATION_MISMATCH");
});

test("R74 game jar official hash/size relation", () => {
  const p = clone(); p.cache["mojang-server"].sha1 = "0".repeat(40);
  throwsCode(() => validateOfflineFabricPlan(p), "CACHE_RELATION_MISMATCH");
  const q = clone(); q.cache["mojang-server"].size += 1;
  throwsCode(() => validateOfflineFabricPlan(q), "CACHE_RELATION_MISMATCH");
});

test("R74 Maven library hash/size pins are exact", () => {
  const p = clone(); p.cache.asm.sha256 = "0".repeat(64);
  throwsCode(() => validateOfflineFabricPlan(p), "CACHE_RELATION_MISMATCH");
  const q = clone(); q.cache.loader.sha1 = "0".repeat(40);
  throwsCode(() => validateOfflineFabricPlan(q), "CACHE_RELATION_MISMATCH");
  const r = clone(); r.cache.mixin.size += 1;
  throwsCode(() => validateOfflineFabricPlan(r), "CACHE_RELATION_MISMATCH");
});

test("R74 missing cache entry / classpath relation is rejected", () => {
  const p = clone(); delete p.cache.asmAnalysis;
  throwsCode(() => validateOfflineFabricPlan(p), "CACHE_RELATION_MISMATCH");
  const q = clone(); q.core.launchJar.classPath.pop();
  throwsCode(() => validateOfflineFabricPlan(q), "CORE_RELATION_MISMATCH");
  const r = clone(); r.loader.libraryOrder.pop();
  throwsCode(() => validateOfflineFabricPlan(r), "LOADER_MISMATCH");
});

test("R74 validator is pure/idempotent and does not mutate fixed plan", () => {
  const before = JSON.stringify(FIXED_PLAN);
  const a = validateOfflineFabricPlan(clone());
  const b = validateOfflineFabricPlan(clone());
  assert.deepEqual(a, b);
  assert.equal(JSON.stringify(FIXED_PLAN), before);
  assert.equal(Object.isFrozen(a), false);
});
