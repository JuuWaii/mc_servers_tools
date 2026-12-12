import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import fs from "node:fs";
import net from "node:net";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { openDatabase } from "../../backend/db/database.js";
import { removeCached, storeArtifact } from "../../backend/sources/cache.mjs";

const [toolsPath, evidencePath, packagedApp] = process.argv.slice(2);
assert.ok(toolsPath && evidencePath, "usage: node tests/ui/download-file-management.mjs PLAYWRIGHT_PROJECT EVIDENCE_DIR [PACKAGED_APP]");
const evidence = path.resolve(evidencePath);
fs.mkdirSync(evidence, { recursive: true });
const data = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "mc001-download-actions-")));
const coreBytes = Buffer.from("synthetic core fixture");
const sha = content => createHash("sha256").update(content).digest("hex");
const key = sha("reviewed cache declaration");
const cacheRoot = path.join(data, "cache/artifacts");
const coreSha = sha(coreBytes);
const incoming = path.join(data, "core.tmp");
fs.writeFileSync(incoming, coreBytes);
await storeArtifact({ root: cacheRoot, tmpPath: incoming, sha256: coreSha, size: coreBytes.length });
const cacheIndex = path.join(data, "cache/core-library");
fs.mkdirSync(cacheIndex, { recursive: true });
fs.writeFileSync(path.join(cacheIndex, key + ".json"), JSON.stringify({
  key, source: "mojang", gameVersion: "1.20.4", build: "1.20.4", fileName: "synthetic.jar",
  sha256: coreSha, size: coreBytes.length, downloadedAtMs: Date.now(),
}));

const main = fileURLToPath(new URL("../../backend/server/main.js", import.meta.url));
const migrations = fileURLToPath(new URL("../../backend/db/migrations/", import.meta.url));
const token = randomBytes(32).toString("hex");
const sourceEnv = { HOME: data, PATH: process.env.PATH, MC001_DATA_DIR: data, MC001_TOKEN: token, MC001_SHELL_NONCE: randomUUID(), MC001_PORT: "0" };
const child = packagedApp
  ? spawn(path.join(path.resolve(packagedApp), "Contents/MacOS/mc001-shell"), [], {
    cwd: data, env: { HOME: data, PATH: "/usr/bin:/bin", MC001_DATA_DIR: data,
      MC001_SHELL_SMOKE: "1", MC001_SHELL_SMOKE_DOWNLOAD_KEY: key }, stdio: ["ignore", "pipe", "pipe"],
  })
  : spawn(process.execPath, [main], { cwd: data, env: sourceEnv, stdio: ["ignore", "pipe", "pipe"] });
let out = "";
let err = "";
child.stdout.on("data", chunk => { out += chunk; });
child.stderr.on("data", chunk => { err += chunk; });
const exited = once(child, "exit");
const note = (stage, fields) => fs.appendFileSync(path.join(evidence, "checks.ndjson"),
  JSON.stringify({ stage, ...fields }) + "\n");
async function awaitValue(get, label, timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const result = await get();
    if (result) return result;
    await delay(100);
  }
  throw new Error("timed out: " + label);
}
let browser;
let db;
let page;
try {
  if (packagedApp) {
    const [exitCode] = await Promise.race([exited, delay(90000, [], { ref: false })]);
    fs.writeFileSync(path.join(evidence, "native-shell.log"), out + err);
    assert.equal(exitCode, 0, out + err);
    assert.ok(out.split("\n").some(line => {
      try { const stage = JSON.parse(line); return stage.stage === "download-resource-finder" && stage.ok; }
      catch { return false; }
    }));
    note("packaged-finder", { bundle: path.resolve(packagedApp), safeBridge: true });
  } else {
    const port = await awaitValue(() => {
      assert.equal(child.exitCode, null, err);
      try { return JSON.parse(fs.readFileSync(path.join(data, "daemon.json"))).port; }
      catch { return null; }
    }, "source daemon start");
    const base = `http://127.0.0.1:${port}`;
    const request = async (route, method = "GET", body, status = 200, credential = token) => {
      const res = await fetch(base + "/api/v1" + route, {
        method, headers: { authorization: "Bearer " + credential, "content-type": "application/json" },
        ...(body && { body: JSON.stringify(body) }),
      });
      const result = await res.json();
      assert.equal(res.status, status, JSON.stringify(result));
      return result;
    };
    const resource = ref => "/download-resources?" + new URLSearchParams(ref);
    const cacheRef = { kind: "core-cache", id: key };
    const a = (await request("/instances", "POST", { name: "Resource Fixture A", mcVersion: "1.20.4", core: "vanilla" }, 201)).instance;
    const b = (await request("/instances", "POST", { name: "Resource Fixture B", mcVersion: "1.20.4", core: "vanilla" }, 201)).instance;
    const root = a.isolation.rootDir;
    const peer = b.isolation.rootDir;
    const deployed = path.join(root, "server/server.jar");
    fs.writeFileSync(deployed, coreBytes);
    db = openDatabase(path.join(data, "data/mc001.sqlite"), migrations);
    db.prepare(`INSERT INTO instance_core_receipt
      (id,instance_id,receipt_version,provider,instance_core,game_version,artifact_sha256,artifact_size,artifact_path_relative,artifact_source_url,installer_version,status,created_at_ms)
      VALUES (?,?,1,'mojang','vanilla','1.20.4',?,?,'server/server.jar','https://piston-data.mojang.com/test','test','active',?)`)
      .run(randomUUID(), a.id, coreSha, coreBytes.length, Date.now());
    const componentBytes = Buffer.from("synthetic plugin fixture");
    const componentId = "modrinth:fixture";
    const componentName = "fixture-plugin.jar";
    const componentPath = "plugins/" + componentName;
    for (const target of [root, peer]) {
      fs.mkdirSync(path.join(target, "plugins"), { recursive: true });
      fs.mkdirSync(path.join(target, ".mc-components"), { recursive: true });
      fs.writeFileSync(path.join(target, componentPath), componentBytes);
      fs.writeFileSync(path.join(target, ".mc-components/index.json"), JSON.stringify({ schemaVersion: 1, components: {
        [componentId]: { id: componentId, kind: "plugin", file: componentName, path: componentPath,
          source: "modrinth", version: "fixture", enabled: true, sha256: sha(componentBytes), size: componentBytes.length },
      } }));
    }
    const component = { kind: "component", id: componentId, instanceId: a.id };
    const core = { kind: "core", id: a.id };
    const javaId = "managed-fixture-java-17-arm64";
    const javaFile = path.join(data, "runtimes", javaId, "bin/java");
    fs.mkdirSync(path.dirname(javaFile), { recursive: true });
    fs.writeFileSync(javaFile, "synthetic Java fixture");
    db.prepare(`INSERT INTO runtime_java(id,kind,vendor,version_text,major,arch,abs_path,real_path,state,created_at_ms,updated_at_ms)
      VALUES (?,'managed','Fixture Java','17.0.1',17,'arm64',?,?,'active',?,?)`)
      .run(javaId, javaFile, javaFile, Date.now(), Date.now());
    db.prepare(`INSERT INTO instance_java_binding(id,instance_id,runtime_id,resolved_abs_path,resolved_vendor,resolved_version,resolved_arch,resolved_at_ms)
      VALUES (?,?,?,?,'Fixture Java','17.0.1','arm64',?)`).run(randomUUID(), a.id, javaId, javaFile, Date.now());
    const javaRef = { kind: "runtime", id: javaId };
    const archiveBytes = Buffer.from("synthetic modpack");
    const archiveSha = sha(archiveBytes);
    const stagedArchive = path.join(data, "archive.tmp");
    fs.writeFileSync(stagedArchive, archiveBytes);
    await storeArtifact({ root: cacheRoot, tmpPath: stagedArchive, sha256: archiveSha, size: archiveBytes.length,
      metadata: { source: "modrinth", upstreamHashes: { sha512: createHash("sha512").update(archiveBytes).digest("hex") } } });
    const fixtureMod = "fixture-mod.jar";
    fs.mkdirSync(path.join(root, "mods"), { recursive: true });
    fs.writeFileSync(path.join(root, "mods", fixtureMod), componentBytes);
    fs.writeFileSync(path.join(root, ".mc-import.json"), JSON.stringify({ schemaVersion: 2, importedAt: new Date().toISOString(), source: {
      kind: "mrpack", sha256: archiveSha, size: archiveBytes.length,
    }, files: [{ path: "mods/" + fixtureMod, sha256: sha(componentBytes), size: componentBytes.length }] }));
    const archive = { kind: "archive", instanceId: a.id, id: archiveSha };
    const installerBytes = Buffer.from("synthetic loader installer");
    const installerSha = sha(installerBytes);
    const installerSha1 = createHash("sha1").update(installerBytes).digest("hex");
    const stagedInstaller = path.join(data, "installer.tmp");
    fs.writeFileSync(stagedInstaller, installerBytes);
    await storeArtifact({ root: cacheRoot, tmpPath: stagedInstaller, sha256: installerSha, size: installerBytes.length,
      metadata: { source: "forge", upstreamHashes: { sha1: installerSha1 } } });
    fs.writeFileSync(path.join(root, ".mc-installer.json"), JSON.stringify({
      schemaVersion: 1, status: "staged-not-executed", source: "forge", stagedAt: new Date().toISOString(),
      installer: { url: "https://maven.minecraftforge.net/test", fileName: "fixture-installer.jar", cachePath: "/etc/passwd",
        sha256: installerSha, size: installerBytes.length, upstreamHashes: { sha1: installerSha1 } },
    }));
    const installer = { kind: "installer", instanceId: a.id, id: installerSha };
    const importedMod = { kind: "imported-mod", instanceId: a.id, id: fixtureMod };
    const inbox = { kind: "inbox-file", id: "Fixture.zip" };
    fs.mkdirSync(path.join(data, "imports"), { recursive: true });
    fs.writeFileSync(path.join(data, "imports", inbox.id), archiveBytes);
    assert.equal((await request(resource(core))).cacheRemoval, null);
    assert.ok((await request(resource(component))).componentRemoval?.revision);
    assert.ok((await request(resource(archive))).cacheRemoval?.revision);
    assert.ok((await request(resource(installer))).cacheRemoval?.revision);
    const importView = await request(resource(importedMod));
    assert.equal(importView.componentRemoval, null);
    assert.equal(importView.canReveal, true);
    assert.equal((await request(resource(inbox))).canEdit, false);
    const limited = randomBytes(32).toString("hex");
    db.prepare(`INSERT INTO auth_session(id,token_hash,actor,client_name,scopes_json,instance_ids_json,created_at_ms,expires_at_ms)
      VALUES (?,?,?,'static-local',?,?,?,?)`).run(randomUUID(), sha(limited), "remote fixture",
        JSON.stringify(["read", "operate", "admin"]), JSON.stringify([b.id]), Date.now(), Date.now() + 60_000);
    await request(resource(component), "GET", null, 404, limited);
    await request(resource(cacheRef), "GET", null, 403, limited);
    const track = await request(resource(cacheRef));
    assert.equal(path.isAbsolute(track.location), false);
    await request(resource({ kind: "runtime", id: "/etc/passwd" }), "GET", null, 400);
    await request(resource(cacheRef) + "&action=reveal" + "&path=/etc/passwd", "POST", { confirm: true }, 405);
    db.prepare(`INSERT INTO instance_migration_txn(migration_id,phase,artifact_sha256,created_at_ms,updated_at_ms)
      VALUES (?,'candidate_ready',?,?,?)`).run(a.id, coreSha, Date.now(), Date.now());
    assert.match((await request(resource(cacheRef))).cacheRemoval.blocked, /迁移/);
    await request(resource(cacheRef), "DELETE", { expectedRevision: track.cacheRemoval.revision, confirm: true }, 409);
    db.prepare("DELETE FROM instance_migration_txn WHERE migration_id=?").run(a.id);
    assert.equal((await request("/runtimes/" + javaId + "/delete-preflight")).allowed, false);
    await request("/runtimes/" + javaId, "DELETE", null, 409);
    note("protection", { activeCore: true, referencedCache: true, referencedJava: true, remoteScopedIsolation: true });

    const { endpoint, token: ipcToken } = JSON.parse(fs.readFileSync(path.join(data, "runtime/desktop-control.json")));
    const native = async (ref, credential = ipcToken, session = token) => {
      const socket = net.createConnection(endpoint);
      let lines = "";
      socket.on("data", chunk => { lines += chunk; });
      socket.end(JSON.stringify({ action: "downloads.reveal", token: credential, sessionToken: session, resource: ref }) + "\n");
      await once(socket, "close");
      return JSON.parse(lines);
    };
    assert.equal((await native(component)).file, path.join(root, componentPath));
    assert.equal((await native(javaRef)).file, javaFile);
    assert.equal((await native(importedMod)).file, path.join(root, "mods", fixtureMod));
    assert.equal((await native(installer)).file, path.join(cacheRoot, installerSha, "blob"));
    assert.equal((await native(inbox)).file, path.join(data, "imports", inbox.id));
    assert.equal((await native(component, ipcToken, limited)).ok, false);
    assert.equal((await native({ ...core, path: "/etc/passwd" })).ok, false);
    assert.equal((await native(component, "0".repeat(64))).ok, false);
    note("private-channel", { exactFile: true, managedJava: true, importedMod: true, verifiedInstaller: true, userInbox: true,
      pathPayloadRejected: true, wrongCredentialRejected: true, remoteSessionRejected: true });

    const { chromium } = createRequire(path.join(path.resolve(toolsPath), "package.json"))("playwright-core");
    browser = await chromium.launch({ executablePath: "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome", headless: true });
    page = await browser.newPage();
    await page.goto(base + "/app/#/library/cores");
    await page.getByRole("button", { name: "会话令牌", exact: true }).click();
    await page.getByLabel("会话令牌", { exact: true }).fill(token);
    await page.getByRole("button", { name: "使用此令牌", exact: true }).click();
    const dialog = page.getByRole("dialog");
    const cached = page.getByRole("region", { name: "已下载核心", exact: true });
    const hash = cached.getByText(coreSha, { exact: true });
    await hash.waitFor({ state: "attached" });
    assert.equal(await hash.isVisible(), false);
    await cached.getByText("文件校验", { exact: true }).click();
    await hash.waitFor({ state: "visible" });
    await cached.getByRole("button", { name: "重新校验", exact: true }).click();
    await cached.getByText("校验通过", { exact: true }).waitFor();
    await cached.screenshot({ path: path.join(evidence, "cached-core-verification.png") });
    await page.getByRole("button", { name: "文件管理", exact: true }).click();
    await dialog.getByText("可在本机桌面应用中用 Finder 显示文件。").waitFor();
    assert.equal(await dialog.getByRole("button", { name: "在 Finder 显示" }).count(), 0);
    await dialog.getByLabel("显示名称").fill("合成共享核心");
    await dialog.getByLabel("备注").fill("浏览器保存的备注");
    await dialog.getByRole("button", { name: "保存管理信息" }).click();
    await dialog.getByText("管理信息已保存").waitFor();
    await request(resource(cacheRef), "PATCH", { annotation: { title: "stale", note: "" },
      expectedRevision: track.annotation.revision }, 412);
    await dialog.getByRole("button", { name: "移除缓存文件…" }).click();
    await dialog.getByRole("button", { name: "取消移除" }).click();
    assert.equal((await request(resource(cacheRef))).annotation.title, "合成共享核心");
    assert.equal(fs.existsSync(path.join(cacheRoot, coreSha, "blob")), true);
    await dialog.screenshot({ path: path.join(evidence, "cache-management.png") });
    await dialog.getByRole("button", { name: "移除缓存文件…" }).click();
    await dialog.getByRole("button", { name: "确认移除文件" }).click();
    await page.getByText("暂无已下载核心").waitFor();
    assert.equal(fs.existsSync(path.join(cacheRoot, coreSha, "blob")), false);
    assert.equal(sha(fs.readFileSync(deployed)), coreSha);
    note("browser-cache", { checksumDisclosure: true, reverified: true, annotation: true, cancel: true, remove: true, independentCorePreserved: true });

    await page.goto(base + "/app/#/library/sources/" + a.id);
    const row = page.getByText(componentName, { exact: true });
    await row.click();
    const details = page.locator("details").filter({ has: row });
    await details.getByRole("button", { name: "文件管理" }).click();
    await dialog.getByLabel("显示名称").fill("合成插件");
    await dialog.getByRole("button", { name: "保存管理信息" }).click();
    await dialog.getByText("管理信息已保存").waitFor();
    await dialog.getByRole("button", { name: "关闭", exact: true }).click();
    await page.goto(base + "/app/#/instance/" + a.id + "/components");
    const componentRow = page.getByRole("row").filter({ hasText: componentName });
    await componentRow.getByRole("button", { name: "文件管理", exact: true }).click();
    await dialog.getByText("合成插件", { exact: true }).waitFor();
    await dialog.getByRole("button", { name: "移除实例组件…" }).click();
    await dialog.getByRole("button", { name: "取消移除" }).click();
    assert.equal(fs.existsSync(path.join(root, componentPath)), true);
    await dialog.getByRole("button", { name: "移除实例组件…" }).click();
    await dialog.getByRole("button", { name: "确认移除文件" }).click();
    await componentRow.waitFor({ state: "hidden" });
    assert.equal(fs.existsSync(path.join(root, componentPath)), false);
    assert.equal(sha(fs.readFileSync(path.join(peer, componentPath))), sha(componentBytes));
    note("browser-component", { recordLink: true, annotation: true, cancel: true, remove: true, peerPreserved: true });
  }
} catch (error) {
  if (page) fs.writeFileSync(path.join(evidence, "failure.txt"), await page.locator("body").innerText().catch(() => ""));
  thenReportFailure(error);
} finally {
  await browser?.close();
  db?.close();
  if (child.exitCode === null && child.signalCode === null) child.kill("SIGTERM");
  const [exitCode] = await Promise.race([exited, delay(20000, [], { ref: false })]);
  if (exitCode === 0) {
    for (const key of fs.readdirSync(cacheRoot)) {
      if (/^[a-f0-9]{64}$/.test(key)) await removeCached(cacheRoot, key);
    }
    fs.rmSync(data, { recursive: true, force: true });
    note("cleanup", { fixtureRemoved: true });
  } else {
    thenReportFailure(new Error("cleanup not proven: " + data));
    child.unref();
    child.stdout.destroy();
    child.stderr.destroy();
  }
}

function thenReportFailure(error) {
  process.exitCode = 1;
  console.error(error);
}
