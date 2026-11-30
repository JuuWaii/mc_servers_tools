import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { buildImportSetupEnvelope } from "../../../backend/imports/setup-envelope.mjs";
import { handle as importsHandle } from "../../../backend/imports/routes.mjs";

function fakeReq(body) {
  return { method: "POST", async *[Symbol.asyncIterator]() { yield Buffer.from(JSON.stringify(body)); } };
}
function fakeRes() {
  const out = { status: 0, body: "" };
  return { out, writeHead(status) { out.status = status; }, end(text) { out.body = text ?? ""; } };
}
async function inspect(config, pathOrBody, session = { scopes: ["operate"] }) {
  const res = fakeRes();
  const handled = await importsHandle({ req: fakeReq(typeof pathOrBody === 'string' ? {path:pathOrBody} : pathOrBody), res, url: new URL("http://127.0.0.1/api/v1/imports/inspect"),
    session, parts: ["api", "v1", "imports", "inspect"], config, services: {} });
  return { handled, status: res.out.status, json: JSON.parse(res.out.body) };
}

test("R80 Fabric pre-commit envelope marks selection only, never installed/ready", () => {
  const setup = buildImportSetupEnvelope({ plan: { loader: { kind: "fabric-loader", version: "0.16.10" }, game: { minecraft: "1.21.4" } }, phase: "pre-commit" });
  assert.equal(setup.selection.core, "fabric");
  assert.equal(setup.selection.mcVersion, "1.21.4");
  assert.equal(setup.selection.loader, "fabric-loader");
  assert.equal(setup.installation.status, "receipt-state-unobserved");
  assert.equal(setup.installation.receiptPresent, null);
  assert.equal(setup.installation.receiptStateObserved, false);
  assert.equal(setup.installation.lastKnownReceiptPresent, null);
  assert.equal(setup.installation.noReceiptIssuedByImport, true);
  assert.equal(setup.fabricOfflineSetup.applicable, true);
  assert.equal(setup.fabricOfflineSetup.state, "unobserved");
  assert.equal(setup.fabricOfflineSetup.action, null);
  assert.equal(setup.inventory.status, "plan-only");
  assert.equal(setup.inventory.persisted, false);
  assert.equal(setup.claims.receiptInstalled, null);
  assert.equal(setup.claims.receiptStateObserved, false);
  assert.equal(setup.claims.ready, false);
  assert.equal(setup.claims.started, false);
  assert.ok(setup.required.includes("CORE_RECEIPT_REQUIRED"));
  assert.ok(!setup.required.includes("FABRIC_OFFLINE_SETUP_REQUIRED"));
  assert.equal(setup.confirmations.find((c) => c.code === "IMPORT_COMMIT").status, "pending");
  assert.equal(setup.confirmations.find((c) => c.code === "EULA_CONSENT").status, "not-observed");
});

test("R80 accepted commit envelope uses requested selection but remains accepted-not-completed", () => {
  const setup = buildImportSetupEnvelope({ plan: { loader: { kind: "fabric-loader", version: "0.16.10" }, game: { minecraft: "1.21.4" } },
    core: "fabric", mcVersion: "1.21.4", loader: "fabric-loader", loaderVersion: "0.16.10", phase: "accepted-not-completed" });
  assert.equal(setup.phase, "accepted-not-completed");
  assert.equal(setup.selection.core, "fabric");
  assert.equal(setup.installation.receiptPresent, null);
  assert.equal(setup.installation.targetKind, "fresh-instance");
  assert.equal(setup.claims.ready, false);
  assert.equal(setup.fabricOfflineSetup.requiresExplicitAuthorization, true);
  assert.equal(setup.confirmations.find((c) => c.code === "IMPORT_COMMIT").status, "accepted");
});

test("R80 non-Fabric plan envelope does not claim Fabric setup and still claims no receipt/ready", () => {
  const setup = buildImportSetupEnvelope({ plan: { loader: {}, game: { minecraft: "26.3" } }, core: "vanilla" });
  assert.equal(setup.selection.core, "vanilla");
  assert.equal(setup.fabricOfflineSetup.applicable, false);
  assert.equal(setup.fabricOfflineSetup.state, "not-applicable");
  assert.equal(setup.claims.receiptInstalled, null);
  assert.equal(setup.claims.ready, false);
});

test("R80 inspect HTTP response adds read-only setup envelope without changing planId/meta", async () => {
  const base = await mkdtemp(join(await (await import("node:fs/promises")).realpath(tmpdir()), "mc-r80-"));
  try {
    await mkdir(join(base, "imports", "pack"), { recursive: true });
    await writeFile(join(base, "imports", "pack", "server.properties"), "server-ip=127.0.0.1\n");
    const result = await inspect({ dataDir: base }, join(base, "imports", "pack"));
    assert.equal(result.status, 200);
    assert.equal(result.json.setup.schema, "mc001.import-setup-envelope/v1");
    assert.equal(result.json.setup.phase, "pre-commit");
    assert.equal(result.json.setup.readOnly, true);
    assert.equal(result.json.setup.installation.receiptPresent, null);
    assert.equal(result.json.setup.installation.receiptStateObserved, false);
    assert.equal(result.json.setup.claims.ready, false);
    assert.equal(result.json.setup.claims.receiptStateObserved, false);
    assert.equal(result.json.setup.inventory.status, "plan-only");
    assert.equal(result.json.setup.inventory.persisted, false);
    assert.ok(result.json.planId);
    assert.equal(result.json.meta.readOnly, true);
    assert.equal(result.json.plan.loader?.kind ?? null, null);
  } finally { await rm(base, { recursive: true, force: true }); }
});

test('R81 inboxName accepts only a single literal existing inbox name, not paths or aliases', async()=>{
  const base=await mkdtemp(join(await (await import('node:fs/promises')).realpath(tmpdir()),'mc-r81-'));
  try {
    const inbox=join(base,'imports');await mkdir(inbox);await mkdir(join(inbox,'本地 pack'));
    await writeFile(join(inbox,'本地 pack','server.properties'),'server-ip=127.0.0.1\n');
    await symlink(join(inbox,'本地 pack'),join(inbox,'alias'));
    const config={dataDir:base};
    assert.equal((await inspect(config,{inboxName:'本地 pack'})).status,200);
    assert.equal((await inspect(config,{inboxName:'alias'})).status,403);
    assert.equal((await inspect(config,{inboxName:'missing'})).status,404);
    for(const body of [{inboxName:'../pack'},{inboxName:'/tmp/a'},{inboxName:'nested\\a'},{inboxName:'本地 pack',path:join(inbox,'本地 pack')}]) assert.equal((await inspect(config,body)).status,400);
  } finally {await rm(base,{recursive:true,force:true});}
});

test("R80 existing target leaves receipt state unobserved rather than false", () => {
  const setup = buildImportSetupEnvelope({ plan: { loader: { kind: "fabric-loader", version: "0.16.10" }, game: { minecraft: "1.21.4" } },
    phase: "accepted-not-completed", instanceId: "existing-id" });
  assert.equal(setup.installation.targetKind, "existing-instance");
  assert.equal(setup.installation.receiptPresent, null);
  assert.equal(setup.installation.receiptStateObserved, false);
  assert.equal(setup.claims.receiptInstalled, null);
  assert.equal(setup.confirmations.find((c) => c.code === "CORE_RECEIPT_OR_OFFLINE_SETUP").status, "unobserved");
  assert.equal(setup.confirmations.find((c) => c.code === "FABRIC_OFFLINE_SETUP").status, "unobserved");
  assert.equal(setup.confirmations.find((c) => c.code === "FABRIC_OFFLINE_SETUP").requiredBeforeStart, null);
});

test("R80 commit 202 adds accepted-not-completed envelope with null receipt state", async () => {
  const base = await mkdtemp(join(await (await import("node:fs/promises")).realpath(tmpdir()), "mc-r80-commit-"));
  try {
    await mkdir(join(base, "imports", "pack"), { recursive: true });
    await writeFile(join(base, "imports", "pack", "server.properties"), "server-ip=127.0.0.1\n");
    const inspected = await inspect({ dataDir: base }, join(base, "imports", "pack"));
    assert.equal(inspected.status, 200);
    const operations = {
      create() { return { id: "op-r80", kind: "import.commit", state: "queued" }; },
      start() { return undefined; },
      view(op) { return { ...op, state: "queued" }; },
    };
    const res = fakeRes();
    await importsHandle({ req: fakeReq({ planId: inspected.json.planId, confirm: true, mcVersion: "1.21.4", core: "fabric" }),
      res, url: new URL("http://127.0.0.1/api/v1/imports"), session: { scopes: ["operate"] }, parts: ["api", "v1", "imports"],
      config: { dataDir: base }, services: { operations } });
    assert.equal(res.out.status, 202);
    const body = JSON.parse(res.out.body);
    assert.equal(body.meta, true);
    assert.equal(body.commitNewInstance, undefined);
    assert.equal(body.setup.phase, "accepted-not-completed");
    assert.equal(body.setup.selection.core, "fabric");
    assert.equal(body.setup.installation.targetKind, "fresh-instance");
    assert.equal(body.setup.installation.receiptPresent, null);
    assert.equal(body.setup.inventory.status, "pending-operation");
    assert.equal(body.setup.claims.ready, false);
    assert.equal(body.setup.confirmations.find((c) => c.code === "IMPORT_COMMIT").status, "accepted");
  } finally { await rm(base, { recursive: true, force: true }); }
});

test("R83 inspect commitNewInstance is an explicit object and only enabled for global admin+operate", async () => {
  const base = await mkdtemp(join(await (await import("node:fs/promises")).realpath(tmpdir()), "mc-r83-meta-"));
  try {
    await mkdir(join(base, "imports", "pack"), { recursive: true });
    await writeFile(join(base, "imports", "pack", "server.properties"), "server-ip=127.0.0.1\n");
    const enabled = await inspect({ dataDir: base }, join(base, "imports", "pack"), { scopes: ["admin", "operate"] });
    assert.equal(enabled.status, 200);
    assert.deepEqual(enabled.json.meta.commitNewInstance, {
      contract: "mc001.import-commit-new-instance/v1", version: 1, enabled: true,
      requiredScopes: ["admin", "operate"], target: "new-instance-only",
      instanceIdAccepted: false, scopedSessionAllowed: false, reason: null,
    });
    const operateOnly = await inspect({ dataDir: base }, join(base, "imports", "pack"), { scopes: ["operate"] });
    assert.equal(operateOnly.json.meta.commitNewInstance.enabled, false);
    assert.equal(operateOnly.json.meta.commitNewInstance.reason, "SCOPES_REQUIRED");
    const scoped = await inspect({ dataDir: base }, join(base, "imports", "pack"), { scopes: ["admin", "operate"], instanceIds: ["a"] });
    assert.equal(scoped.json.meta.commitNewInstance.enabled, false);
    assert.equal(scoped.json.meta.commitNewInstance.reason, "SCOPED_SESSION_NOT_ALLOWED");
  } finally { await rm(base, { recursive: true, force: true }); }
});
