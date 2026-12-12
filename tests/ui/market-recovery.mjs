// Real Chromium and backend persistence, with synthetic Modrinth artifacts.
// Usage: node tests/ui/market-recovery.mjs [--source=/built/repo | --app=/bundle.app]
//        [--baseline] [--report=/path/to/result.json] [--screenshot=/path.png]
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import fs from "node:fs";
import { createServer } from "node:net";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { createMarketOrigin } from "./fixtures/market-recovery-origin.mjs";

const argumentsMap = new Map(process.argv.slice(2).map(value => [value.split("=")[0], value.slice(value.indexOf("=") + 1)]));
const root = argumentsMap.has("--source")
  ? fs.realpathSync(argumentsMap.get("--source"))
  : fileURLToPath(new URL("../../", import.meta.url));
const baseline = argumentsMap.has("--baseline");
const bundle = argumentsMap.has("--app") ? fs.realpathSync(argumentsMap.get("--app")) : null;
const reportFile = argumentsMap.get("--report");
const screenshot = argumentsMap.get("--screenshot");
const backend = bundle ? path.join(bundle, "Contents/Resources/backend/server/main.js") : path.join(root, "backend/server/main.js");
const node = bundle ? path.join(bundle, "Contents/Resources/runtime/node") : process.execPath;
const source = bundle ? JSON.parse(fs.readFileSync(bundle + ".manifest.release.json")) : null;
if (!bundle) assert.ok(fs.existsSync(path.join(root, "frontend/dist/index.html")), "build frontend first");
const chromeBinary = process.env.MC001_TEST_CHROME ?? "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
assert.ok(fs.existsSync(chromeBinary));
const scratch = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "mc001-market-recovery-ui-")));
const data = path.join(scratch, "data");
const profile = path.join(scratch, "chrome");
const token = randomBytes(32).toString("hex");
const report = {
  revision: source?.sourceIdentity.commit ?? execFileSync("git", ["rev-parse", "HEAD"], { cwd: root, encoding: "utf8" }).trim(),
  scope: "local Chromium, isolated production daemon and SQLite, synthetic Modrinth archives",
  appTreeHash: source?.artifact.treeHash, checks: {}, cleanup: {},
};
let origin, daemon, chrome, socket, port, chromePort, database;
const stopped = child => !child || child.exitCode !== null || child.signalCode !== null;

function unlockFixtureTree(directory) {
  fs.chmodSync(directory, 0o700);
  for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
    if (entry.isDirectory()) unlockFixtureTree(path.join(directory, entry.name));
  }
}

async function wait(name, check, timeout = 12000) {
  const deadline = Date.now() + timeout;
  do {
    const result = await check();
    if (result) return result;
    await delay(80);
  } while (Date.now() < deadline);
  throw new Error(`Timed out: ${name}`);
}

async function stop(child) {
  if (stopped(child)) return;
  child.kill("SIGTERM");
  try { await wait("owned child exit", () => stopped(child), 5000); }
  catch {
    if (!stopped(child)) child.kill("SIGKILL");
    await wait("forced owned child exit", () => stopped(child), 3000);
  }
}

async function listenerReleased(portNumber) {
  if (!portNumber) return true;
  return new Promise(resolve => {
    const probe = createServer();
    probe.once("error", () => resolve(false));
    probe.listen(portNumber, "127.0.0.1", () => probe.close(error => resolve(!error)));
  });
}

const q = JSON.stringify;
async function api(route, { method = "GET", body, auth = token, status = 200, headers = {} } = {}) {
  const response = await fetch(`http://127.0.0.1:${port}/api/v1${route}`, {
    method, headers: { authorization: `Bearer ${auth}`, "content-type": "application/json", ...headers },
    body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(10000),
  });
  const value = await response.json();
  assert.equal(response.status, status, `${method} ${route.split("?")[0]}: ${value.error?.code ?? response.status}`);
  return value;
}

try {
  origin = await createMarketOrigin(scratch);
  const env = {
    PATH: "/usr/bin:/bin:/usr/sbin:/sbin", LANG: "en_US.UTF-8", HOME: scratch, TMPDIR: scratch,
    MC001_DATA_DIR: data, MC001_PORT: "0", MC001_TOKEN: token, MC001_BACKUPS_ENABLED: "0",
    MC001_TEST_MARKET_ORIGIN: String(origin.port),
  };
  let log = "";
  daemon = spawn(node, ["--import", origin.preloadPath, backend], { cwd: scratch, env, stdio: ["ignore", "pipe", "pipe"] });
  for (const stream of [daemon.stdout, daemon.stderr]) stream.on("data", chunk => { log = (log + chunk).slice(-3000); });
  port = await wait("isolated daemon", () => {
    if (stopped(daemon)) throw new Error("isolated daemon exited: " + log);
    try {
      const marker = JSON.parse(fs.readFileSync(path.join(data, "daemon.json")));
      assert.equal(marker.pid, daemon.pid);
      return marker.port;
    } catch (error) { if (error.code !== "ENOENT" && !(error instanceof SyntaxError)) throw error; }
  });
  database = new DatabaseSync(path.join(data, "data", "mc001.sqlite"));
  const target = (await api("/instances", { method: "POST", status: 201, body: {
    name: "Owned component fixture", core: "fabric", mcVersion: "1.21.4", loaderVersion: "0.16.9",
  } })).instance;
  const peer = (await api("/instances", { method: "POST", status: 201, body: {
    name: "Unrelated instance fixture", core: "fabric", mcVersion: "1.21.4", loaderVersion: "0.16.9",
  } })).instance;

  function session(scopes, instanceIds) {
    const value = randomBytes(32).toString("hex");
    const now = Date.now();
    database.prepare(`INSERT INTO auth_session
      (id,token_hash,actor,client_name,scopes_json,instance_ids_json,created_at_ms,expires_at_ms)
      VALUES (?,?,?,?,?,?,?,?)`).run(
      randomUUID(), createHash("sha256").update(value).digest("hex"), "synthetic-session", "test",
      JSON.stringify(scopes), instanceIds ? JSON.stringify(instanceIds) : null, now, now + 120000,
    );
    return value;
  }

  chrome = spawn(chromeBinary, [
    "--headless=new", "--remote-debugging-port=0", `--user-data-dir=${profile}`, "--no-first-run",
    "--disable-background-networking", "--disable-component-update", "--disable-sync",
    "--no-proxy-server", "--host-resolver-rules=MAP * 127.0.0.1, EXCLUDE localhost", "about:blank",
  ], { stdio: "ignore" });
  let browserError;
  chrome.on("error", error => { browserError = error; });
  chromePort = await wait("private Chrome", () => {
    if (browserError || stopped(chrome)) throw browserError ?? new Error("private Chrome exited");
    try { return Number(fs.readFileSync(path.join(profile, "DevToolsActivePort"), "utf8").split("\n")[0]); }
    catch (error) { if (error.code !== "ENOENT") throw error; }
  });
  const debugOrigin = `http://127.0.0.1:${chromePort}`;
  report.browser = (await (await fetch(debugOrigin + "/json/version")).json()).Browser;
  const pages = await (await fetch(debugOrigin + "/json/list")).json();
  socket = new WebSocket(pages.find(page => page.type === "page").webSocketDebuggerUrl);
  await once(socket, "open");
  let nextId = 0;
  const pending = new Map();
  const writes = [];
  const recoveryReads = [];
  let interrupt = null;
  let interceptionError = null;
  const apiOrigin = `http://127.0.0.1:${port}`;
  const packWrite = "/api/v1/sources/marketplace/pack-import";
  const componentWrite = `/api/v1/instances/${target.id}/components`;
  function send(method, params = {}) {
    const id = ++nextId;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { pending.delete(id); reject(new Error(`Chrome timed out: ${method}`)); }, 8000);
      pending.set(id, message => {
        clearTimeout(timer);
        if (message.error) reject(new Error(message.error.message)); else resolve(message.result);
      });
      socket.send(JSON.stringify({ id, method, params }));
    });
  }
  socket.addEventListener("message", event => {
    const message = JSON.parse(event.data);
    const callback = pending.get(message.id);
    if (callback) { pending.delete(message.id); callback(message); }
    if (message.method === "Network.requestWillBeSent") {
      const { url, method } = message.params.request;
      if (method === "GET" && url.startsWith(apiOrigin + "/api/v1/sources/marketplace/install-attempts/")) recoveryReads.push(url);
    }
    if (message.method !== "Fetch.requestPaused") return;
    const { request, requestId, responseStatusCode } = message.params;
    void (async () => {
      const pathname = new URL(request.url).pathname;
      if (request.method !== "POST" || ![packWrite, componentWrite].includes(pathname)) {
        await send("Fetch.continueRequest", { requestId });
        return;
      }
      const response = await send("Fetch.getResponseBody", { requestId });
      const content = JSON.parse(response.base64Encoded ? Buffer.from(response.body, "base64").toString() : response.body);
      const key = Object.entries(request.headers).find(([name]) => name.toLowerCase() === "idempotency-key")?.[1];
      const item = { path: pathname, status: responseStatusCode, operationId: content.operation?.id ?? null, key };
      writes.push(item);
      if (interrupt === pathname && responseStatusCode === 202) {
        interrupt = null;
        assert.ok(item.operationId, "202 must include a real operation");
        await send("Fetch.failRequest", { requestId, errorReason: "ConnectionReset" });
        item.interrupted = true;
      } else {
        // getResponseBody read the bytes into CDP; fulfill to return the original
        // status and body to the page unchanged for attempts without a fault.
        await send("Fetch.fulfillRequest", { requestId, responseCode: responseStatusCode,
          responseHeaders: [{ name: "Content-Type", value: "application/json; charset=utf-8" }],
          body: Buffer.from(JSON.stringify(content)).toString("base64") });
      }
    })().catch(error => { interceptionError = error; });
  });
  await send("Network.enable");
  await send("Fetch.enable", { patterns: [packWrite, componentWrite].map(route => ({
    urlPattern: `${apiOrigin}${route}`, requestStage: "Response",
  })) });
  async function evaluate(expression) {
    const response = await send("Runtime.evaluate", { expression, returnByValue: true, userGesture: true });
    if (response.exceptionDetails) throw new Error(response.exceptionDetails.text);
    return response.result.value;
  }
  const bodyHas = label => evaluate(`document.body.innerText.includes(${q(label)})`);
  const dialogHas = label => evaluate(`document.querySelector('[role=dialog]')?.innerText.includes(${q(label)}) === true`);
  const click = (label, scope = "body") => evaluate(`(() => {
    const button = [...(document.querySelector(${q(scope)})?.querySelectorAll("button") ?? [])].find(el =>
      !el.disabled && el.textContent.trim() === ${q(label)});
    button?.click(); return !!button;
  })()`);
  async function fill(selector, value) {
    return evaluate(`(() => {
      const el = document.querySelector(${q(selector)});
      if (!el) return false;
      const select = el.tagName === "SELECT";
      Object.getOwnPropertyDescriptor(select ? HTMLSelectElement.prototype : HTMLInputElement.prototype, "value").set.call(el, ${q(value)});
      el.dispatchEvent(new Event(select ? "change" : "input", { bubbles: true })); return true;
    })()`);
  }
  const dialog = "[role=dialog]";
  async function login(credential = token) {
    await wait("disposable token dialog", async () => await fill('input[placeholder="粘贴 runtime/session-token 文件内容"]', credential) ||
      (await click("会话令牌"), false));
    await wait("use the same disposable session", () => click("使用此令牌"));
    await wait("marketplace ready", () => bodyHas("搜索 Modrinth"));
  }
  async function reloadAs(credential = token) {
    const previousDocument = await evaluate("performance.timeOrigin");
    await send("Page.reload");
    await wait("new document after refresh", async () => {
      try { return await evaluate("performance.timeOrigin") !== previousDocument; } catch { return false; }
    });
    await login(credential);
  }
  async function openReview(item, kind, chooseTarget) {
    await wait("select marketplace type", () => fill(".marketplace-filters select:first-of-type", kind));
    if (chooseTarget) {
      await wait("select stopped target", () => evaluate(`(() => {
        const el = document.querySelectorAll(".marketplace-filters select")[1];
        if (!el || ![...el.options].some(option => option.value === ${q(target.id)})) return false;
        el.value = ${q(target.id)}; el.dispatchEvent(new Event("change", { bubbles: true })); return true;
      })()`));
    }
    await wait("enter marketplace query", () => fill('input[placeholder="输入资源名称，或留空浏览"]', item.title));
    await wait("search Modrinth fixture", () => click("搜索 Modrinth"));
    await wait("open reviewed item", () => evaluate(`(() => {
      const button = [...document.querySelectorAll("button")].find(el => el.getAttribute("aria-label") === ${q("查看安装计划 " + item.title)});
      button?.click(); return !!button;
    })()`));
    await wait("reviewed hashes", () => dialogHas("SHA-512"));
  }
  async function confirm(label, name) {
    if (name) assert.ok(await fill(dialog + ' input[maxlength="80"]', name));
    assert.ok(await evaluate(`(() => {
      const control = document.querySelector('[role=dialog] input[type=checkbox]');
      if (!control || control.disabled) return false;
      if (!control.checked) control.click(); return true;
    })()`));
    await wait("confirmed marketplace write", () => click(label, dialog));
  }
  function observed(index) {
    if (interceptionError) throw interceptionError;
    return writes[index] ?? null;
  }
  async function operationDone(id, state) {
    return wait("durable operation " + state, async () => {
      const { operation } = await api(`/operations/${id}`);
      if (operation.state === state) return operation;
      assert.ok(!["succeeded", "failed", "cancelled"].includes(operation.state), JSON.stringify(operation.error));
      return null;
    });
  }
  const recoveryRegion = '[aria-labelledby="marketplace-attempts-title"]';
  async function recovered(message, operationId) {
    await wait("marketplace shows the recovered result", async () => {
      const visible = await evaluate(`(() => {
        const attempts = document.querySelector(${q(recoveryRegion)});
        return [...(attempts?.querySelectorAll("li") ?? [])].some(task =>
          task.innerText.includes(${q(message)}) && task.innerText.includes(${q(operationId)}));
      })()`);
      if (visible) return true;
      await click("查询安装状态", recoveryRegion);
      return false;
    });
  }
  const attemptRoute = key => `/sources/marketplace/install-attempts/${encodeURIComponent(key)}`;
  const componentRows = () => database.prepare("SELECT id,state FROM operation WHERE kind='components.install' AND instance_id=? ORDER BY created_at_ms,id").all(target.id);
  const componentsOf = async (instance, auth = token) => (await api(`/instances/${instance.id}/components`, { auth })).components;
  const market = apiOrigin + "/app/#/marketplace";
  await send("Page.navigate", { url: market });
  await login();

  const pack = origin.items.pack;
  const packName = "Exactly one recovered pack";
  const packMessage = "新实例已创建。";
  await openReview(pack, "modpack", false);
  const releasePack = origin.hold(pack);
  interrupt = packWrite;
  await confirm("确认下载并创建实例", packName);
  const first = await wait("Chrome cuts first 202", () => observed(0)?.interrupted && writes[0]);
  if (baseline) await wait("baseline warns about the lost submission", () => bodyHas("提交状态未知"));
  assert.equal(database.prepare("SELECT count(*) AS n FROM operation WHERE kind='import.commit'").get().n, 1);
  report.checks.packAcceptedBeforeResponseLoss = true;
  await reloadAs();
  releasePack();
  const packDone = await operationDone(first.operationId, "succeeded");
  const collection = (await api("/instances")).items;
  assert.equal(collection.filter(instance => instance.name === packName).length, 1);
  assert.equal(collection.length, 3);
  assert.equal(database.prepare("SELECT count(*) AS n FROM operation WHERE kind='import.commit'").get().n, 1);
  assert.equal(origin.count(pack), 1);
  report.checks.packResult = { operationId: first.operationId, instanceId: packDone.result.instanceId, unique: true };
  if (baseline) {
    const found = await bodyHas("安装任务") && await bodyHas("新实例已创建，当前已停止。");
    assert.ok(found, "MARKET_RECOVERY_MISSING: browser reload lost the accepted operation despite exactly one successful instance");
  } else {
    assert.ok(first.key, "confirmed request must carry an idempotency key");
    await recovered(packMessage, first.operationId);
    if (screenshot) {
      await send("Emulation.setDeviceMetricsOverride", { width: 390, height: 844, mobile: true, deviceScaleFactor: 1 });
      await wait("390 CSS-pixel marketplace", () => evaluate("document.documentElement.clientWidth === 390"));
      const layout = await evaluate(`(() => {
        const tasks = document.querySelector(${q(recoveryRegion)});
        const { left, right } = tasks.getBoundingClientRect();
        return { left, right, scroll: tasks.scrollWidth, client: tasks.clientWidth };
      })()`);
      assert.ok(layout.left >= 0 && layout.right <= 391 && layout.scroll <= layout.client + 1, JSON.stringify(layout));
      const { data: png } = await send("Page.captureScreenshot", { format: "png" });
      fs.writeFileSync(screenshot, Buffer.from(png, "base64"));
      report.checks.packNarrow = { cssWidth: 390, taskRegionFits: true, screenshot: path.basename(screenshot) };
      await send("Emulation.clearDeviceMetricsOverride");
    }
    const packAttempt = await api(attemptRoute(first.key));
    assert.equal(packAttempt.operation.id, first.operationId);
    assert.equal(packAttempt.operation.result.instanceId, packDone.result.instanceId);
    assert.equal(packAttempt.retryable, false);
    assert.equal(writes.length, 1, "recover the original pack without a second POST");

    const altOwner = session(["read", "operate", "admin"], null);
    const peerOnly = session(["read", "operate"], [peer.id]);
    const sameInstanceDifferentSession = session(["read", "operate"], [target.id]);
    await api(attemptRoute(first.key), { auth: altOwner, status: 404 });
    const readsBeforeSwitch = recoveryReads.length;
    await reloadAs(altOwner);
    assert.equal(await bodyHas(packMessage), false);
    assert.equal(recoveryReads.length, readsBeforeSwitch, "existing attempt remains private after changing browser session");
    await reloadAs();
    await recovered(packMessage, first.operationId);
    await click("关闭", dialog);
    report.checks.originalSessionRestoresWithoutPost = true;

    const mod = origin.items.component;
    await openReview(mod, "mod", true);
    const releaseMod = origin.hold(mod);
    interrupt = componentWrite;
    await confirm("确认下载并安装组件");
    const modAccepted = await wait("Chrome cuts the component 202", () => observed(1)?.interrupted && writes[1]);
    assert.ok(modAccepted.key && modAccepted.key !== first.key);
    assert.deepEqual(componentRows().map(item => item.id), [modAccepted.operationId]);
    await wait("close the submitting review", () => click("关闭", dialog));
    await wait("component dialog closed", async () => !(await evaluate('Boolean(document.querySelector("[role=dialog]"))')));
    releaseMod();
    await operationDone(modAccepted.operationId, "succeeded");
    await recovered("组件已安装。", modAccepted.operationId);
    const modAttempt = await api(attemptRoute(modAccepted.key));
    assert.equal(modAttempt.operation.id, modAccepted.operationId);
    assert.equal(modAttempt.operation.instanceId, target.id);
    assert.equal(modAttempt.retryable, false);
    await api(attemptRoute(modAccepted.key), { auth: sameInstanceDifferentSession, status: 404 });
    await api(attemptRoute(modAccepted.key), { auth: peerOnly, status: 404 });
    await api(`/operations/${modAccepted.operationId}`, { auth: peerOnly, status: 404 });
    await api(`/instances/${target.id}/operations/${modAccepted.operationId}`, { auth: peerOnly, status: 403 });
    await api(`/instances/${target.id}/operations/${modAccepted.operationId}`, { auth: sameInstanceDifferentSession, status: 404 });
    const sameInstanceTasks = await api(`/instances/${target.id}/operations`, { auth: sameInstanceDifferentSession });
    assert.ok(sameInstanceTasks.items.every(item => item.id !== modAccepted.operationId));
    await api(`/instances/${peer.id}/operations/${modAccepted.operationId}`, { status: 404 });
    const current = await componentsOf(target);
    assert.equal(current.length, 1);
    assert.equal(current[0].sha256, origin.sha256(mod));
    assert.equal((await componentsOf(peer)).length, 0);
    assert.equal(origin.count(mod), 1);
    assert.equal(writes.length, 2);
    report.checks.componentResult = { operationId: modAccepted.operationId, instanceId: target.id, unique: true };

    const failing = origin.items.failing;
    await openReview(failing, "mod", true);
    const releaseFailure = origin.hold(failing);
    await confirm("确认下载并安装组件");
    const failed = await wait("accepted attempt to exercise real failure", () => observed(2));
    assert.equal(failed.status, 202);
    const pendingAttempt = await api(attemptRoute(failed.key));
    assert.equal(pendingAttempt.retryable, false);
    assert.equal(await bodyHas("重新发起安装"), false);
    releaseFailure();
    const failedOperation = await operationDone(failed.operationId, "failed");
    assert.equal(failedOperation.error.code, "HASH_MISMATCH");
    const failedAttempt = await wait("failed attempt is settled and retryable", async () => {
      const result = await api(attemptRoute(failed.key));
      return result.retryable ? result : null;
    });
    assert.equal(failedAttempt.operation.id, failed.operationId);
    assert.equal(failedAttempt.retryable, true);
    await wait("authoritative failure offers explicit retry", async () => {
      if (await bodyHas("重新发起安装")) return true;
      await click("查询安装状态");
      return false;
    });
    assert.equal(writes.length, 3);
    assert.equal((await componentsOf(target)).length, 1);
    await wait("user explicitly retries", () => click("重新发起安装"));
    const retried = await wait("record explicit retry", () => observed(3));
    assert.equal(retried.status, 202);
    assert.ok(retried.operationId && retried.operationId !== failed.operationId);
    assert.ok(retried.key && retried.key !== failed.key);
    await operationDone(retried.operationId, "succeeded");
    await wait("new operation's component success", async () => await dialogHas(retried.operationId) && await dialogHas("组件已安装。"));
    const final = await componentsOf(target);
    assert.equal(final.length, 2);
    assert.equal(final.filter(item => item.sha256 === origin.sha256(failing)).length, 1);
    assert.equal((await componentsOf(peer)).length, 0);
    assert.equal(origin.count(failing), 2);
    assert.equal(writes.length, 4);
    assert.deepEqual(componentRows().map(item => [item.id, item.state]), [
      [modAccepted.operationId, "succeeded"], [failed.operationId, "failed"], [retried.operationId, "succeeded"],
    ]);
    assert.equal(database.prepare("SELECT count(*) AS n FROM instance_process").get().n, 0);
    report.checks.retry = { failed: failed.operationId, retried: retried.operationId, outcome: "one verified component after explicit retry" };
  }

  report.checks.marketplaceRecovery = true;
  report.fixture = { target: target.id, peer: peer.id, postCount: writes.length };
} catch (error) {
  report.failure = error.message;
  throw error;
} finally {
  socket?.close();
  try {
    await stop(chrome);
    await stop(daemon);
    if (origin) await origin.close();
  } finally {
    database?.close();
    unlockFixtureTree(scratch);
    fs.rmSync(scratch, { recursive: true, force: true });
    const [chromePortReleased, daemonPortReleased, fixturePortReleased] = await Promise.all([
      listenerReleased(chromePort), listenerReleased(port), listenerReleased(origin?.port),
    ]);
    report.cleanup = { chromeExited: stopped(chrome), daemonExited: stopped(daemon), temporaryTreeRemoved: !fs.existsSync(scratch),
      chromePortReleased, daemonPortReleased, fixturePortReleased };
    if (reportFile) fs.writeFileSync(reportFile, JSON.stringify(report, null, 2) + "\n");
    console.log(JSON.stringify(report));
  }
}
