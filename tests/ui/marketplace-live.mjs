// Live Modrinth acceptance. Uses an isolated loopback daemon and a private
// Chrome profile. Creates stopped fixtures and never requests launch or EULA.
import { watchMarketplace } from "./marketplace-watch.mjs";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { chmod, mkdtemp, readFile, readdir, realpath, rm } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";

const root = fileURLToPath(new URL("../../", import.meta.url));
const app = process.env.MC001_MARKETPLACE_TEST_APP ? await realpath(process.env.MC001_MARKETPLACE_TEST_APP) : null;
const backendEntry = app ? join(app, "Contents/Resources/backend/server/main.js") : join(root, "backend/server/main.js");
const source = app ? JSON.parse(await readFile(app + ".manifest.release.json", "utf8")) : null;
if (app) assert.equal(process.execPath, join(app, "Contents/Resources/runtime/node"));
const chromeBinary = process.env.MC001_TEST_CHROME ?? "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const temp = await realpath(await mkdtemp(join(tmpdir(), "mc001-marketplace-live-")));
const dataDir = join(temp, "data");
const profile = join(temp, "chrome");
const token = randomBytes(32).toString("hex");
const report = { revision: source?.sourceIdentity.commit, appTreeHash: source?.artifact.treeHash, tests: [], cleanup: {} };
const stopped = child => !child || child.exitCode !== null || child.signalCode !== null;
let backend, chrome, socket;

async function until(fn, label, timeout = 30_000) {
  if (!("passed" in report)) report.stage = label;
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const value = await fn();
    if (value) return value;
    await delay(100);
  }
  throw new Error(`Timed out: ${label}`);
}

async function stop(child) {
  if (stopped(child)) return;
  child.kill("SIGTERM");
  try { await until(() => stopped(child), "child exit", 5_000); }
  catch {
    if (!stopped(child)) child.kill("SIGKILL");
    await until(() => stopped(child), "forced child exit", 3_000);
  }
}

async function unusedPort() {
  const server = createServer().listen(0, "127.0.0.1");
  await once(server, "listening");
  const { port } = server.address();
  await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  return port;
}

const digest = (algorithm, bytes) => createHash(algorithm).update(bytes).digest("hex");
const env = { PATH: "/usr/bin:/bin:/usr/sbin:/sbin", HOME: temp, TMPDIR: temp, LANG: "en_US.UTF-8" };
const auth = { Authorization: `Bearer ${token}`, "Content-Type": "application/json" };

try {
  let backendLog = "";
  backend = spawn(process.execPath, [backendEntry], {
    cwd: temp, env: { ...env, MC001_DATA_DIR: dataDir, MC001_PORT: "0", MC001_TOKEN: token, MC001_BACKUPS_ENABLED: "0" },
    stdio: ["ignore", "pipe", "pipe"],
  });
  for (const stream of [backend.stdout, backend.stderr]) stream.on("data", chunk => { backendLog = (backendLog + chunk).slice(-6000); });
  const port = await until(() => {
    if (stopped(backend)) throw Object.assign(new Error(), { code: "BACKEND_EXITED" });
    return backendLog.match(/listening on http:\/\/127\.0\.0\.1:(\d+)/)?.[1];
  }, "isolated backend");
  const base = `http://127.0.0.1:${port}`;
  async function api(path, body, expected = body ? 201 : 200) {
    const res = await fetch(`${base}/api/v1${path}`, {
      headers: auth, redirect: "error", signal: AbortSignal.timeout(10_000), ...(body ? { method: "POST", body: JSON.stringify(body) } : {}),
    });
    const payload = await res.json();
    if (res.status !== expected) throw Object.assign(new Error(), { code: "HTTP_" + res.status, status: res.status });
    return payload;
  }
  const paper = (await api("/instances", { name: "Marketplace Paper Fixture", core: "paper", mcVersion: "1.21.4", port: await unusedPort() })).instance;
  const fabric = (await api("/instances", { name: "Marketplace Fabric Fixture", core: "fabric", mcVersion: "1.21.4", port: await unusedPort() })).instance;
  assert.equal((await api("/instances")).items.length, 2);

  chrome = spawn(chromeBinary, [
    "--headless=new", "--remote-debugging-port=0", `--user-data-dir=${profile}`, "--no-first-run",
    "--disable-gpu", "--disable-background-networking", "--disable-component-update", "--disable-sync",
    "--no-proxy-server", "--host-resolver-rules=MAP * 127.0.0.1, EXCLUDE localhost",
    "--window-size=1380,1180", "about:blank",
  ], { env: { ...env, HOME: process.env.HOME ?? temp }, cwd: temp, stdio: "ignore" });
  let chromeError;
  chrome.on("error", error => { chromeError = error; });
  const debugPort = await until(async () => {
    if (chromeError) throw chromeError;
    if (stopped(chrome)) throw new Error("Chrome exited");
    try { return Number((await readFile(join(profile, "DevToolsActivePort"), "utf8")).split("\n")[0]); }
    catch (error) { if (error.code !== "ENOENT") throw error; }
  }, "private Chrome DevTools");
  const version = await (await fetch(`http://127.0.0.1:${debugPort}/json/version`)).json();
  report.browser = version.Browser;
  const targets = await (await fetch(`http://127.0.0.1:${debugPort}/json/list`)).json();
  socket = new WebSocket(targets.find(target => target.type === "page").webSocketDebuggerUrl);
  await once(socket, "open");
  let nextId = 1;
  const pending = new Map();
  const actionRequests = [];
  const installs = [];
  const externalBrowserRequests = [];
  function send(method, params = {}) {
    const id = nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { pending.delete(id); reject(new Error(`CDP timeout: ${method}`)); }, 8_000);
      pending.set(id, message => {
        clearTimeout(timer);
        if (message.error) reject(new Error(message.error.message));
        else resolve(message.result);
      });
      socket.send(JSON.stringify({ id, method, params }));
    });
  }
  socket.addEventListener("message", event => {
    const message = JSON.parse(event.data);
    if (pending.has(message.id)) {
      const resolve = pending.get(message.id);
      pending.delete(message.id);
      resolve(message);
    }
    if (message.method !== "Fetch.requestPaused") return;
    const { request, requestId } = message.params;
    if (request.url.startsWith(`${base}/`) || request.url === "about:blank") {
      const requestUrl = new URL(request.url);
      if (request.method === "POST" && requestUrl.pathname.startsWith("/api/")) {
        actionRequests.push(requestUrl.pathname);
        if (requestUrl.pathname.endsWith("/pack-import") || requestUrl.pathname.endsWith("/components")) {
          installs.push(Object.entries(request.headers).find(([name]) => name.toLowerCase() === "idempotency-key")?.[1]);
        }
      }
      void send("Fetch.continueRequest", { requestId }).catch(() => {});
    } else {
      externalBrowserRequests.push(new URL(request.url).origin);
      void send("Fetch.failRequest", { requestId, errorReason: "BlockedByClient" }).catch(() => {});
    }
  });
  await send("Page.enable");
  await send("Fetch.enable", { patterns: [{ urlPattern: "*" }] });
  await send("Runtime.evaluate", {
    expression: `setTimeout(() => location.assign(${JSON.stringify(`${base}/app/#/marketplace`)}), 0); true`,
    returnByValue: true,
  });
  async function runJs(expression) {
    const result = await send("Runtime.evaluate", { expression, returnByValue: true, userGesture: true });
    if (result.exceptionDetails) throw new Error(`Browser evaluation failed: ${result.exceptionDetails.text}`);
    return result.result?.value;
  }
  const encode = JSON.stringify;
  const text = label => runJs(`document.body.innerText.includes(${encode(label)})`);
  const click = (label, selector = "button") => runJs(`(() => {
    const item = [...document.querySelectorAll(${encode(selector)})].find(el => el.textContent.trim() === ${encode(label)});
    if (!item || item.disabled) return false;
    item.click();
    return true;
  })()`);
  const setInput = (selector, value) => runJs(`(() => {
    const el = document.querySelector(${encode(selector)});
    if (!el) return false;
    const prototype = el.tagName === "SELECT" ? HTMLSelectElement.prototype : HTMLInputElement.prototype;
    Object.getOwnPropertyDescriptor(prototype, "value").set.call(el, ${encode(value)});
    el.dispatchEvent(new Event(el.tagName === "SELECT" ? "change" : "input", { bubbles: true }));
    return true;
  })()`);
  await until(async () =>
    await setInput('input[placeholder="粘贴 runtime/session-token 文件内容"]', token) ||
    (await click("会话令牌"), false), "disposable token prompt");
  await until(() => click("使用此令牌"), "authenticate disposable session");
  await until(() => text("搜索 Modrinth"), "marketplace mounted");
  async function checkInstall(index, instanceId = null) {
    await until(() => installs.length > index, "observe installation submission", 10_000);
    const key = installs[index];
    assert.ok(typeof key === "string" && /^[a-zA-Z0-9_-]{16,128}$/.test(key));
    report.stage = instanceId ? "component installation" : "pack import";
    const op = await watchMarketplace({
      instanceId,
      read: async () => {
        assert.equal(installs.length, index + 1);
        try {
          return (await api("/sources/marketplace/install-attempts/" + key)).operation;
        } catch (error) {
          if (error.status === 404 && await text("提交请求返回错误。")) throw new Error("installation rejected");
          throw error;
        }
      },
      note: value => {
        report.lastTransfer = value;
        console.error(JSON.stringify(value));
      },
    });
    const message = instanceId ? "组件已安装。" : "新实例已创建。";
    await until(() => runJs(`(() => {
      const status = document.querySelector('[role="dialog"] .marketplace-install-status');
      return status?.querySelector(".mono")?.textContent === ${encode(op.id)} && status.innerText.includes(${encode(message)});
    })()`), "matching installation receipt in dialog");
    return op;
  }
  const formSelect = ".page form select";
  const searchBox = 'input[placeholder="输入资源名称，或留空浏览"]';
  const reviewCheck = '[role="dialog"] input[type="checkbox"]';
  async function openPlan(kind, instanceId, query, title) {
    await setInput(`${formSelect}:nth-child(2)`, kind);
    const selects = await runJs(`[...document.querySelectorAll(${encode(formSelect)})].map(x => x.value)`);
    assert.equal(selects[0], kind);
    assert.ok(await runJs(`(() => {
      const el = document.querySelectorAll(${encode(formSelect)})[1];
      Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value").set.call(el, ${encode(instanceId)});
      el.dispatchEvent(new Event("change", { bubbles: true }));
      return el.value === ${encode(instanceId)};
    })()`));
    assert.ok(await setInput(searchBox, query));
    await until(() => click("搜索 Modrinth"), "search live Modrinth");
    await until(() => runJs(`(() => {
      const exact = [...document.querySelectorAll("tbody tr")].find(row => row.querySelector("strong")?.textContent === ${encode(title)});
      exact?.querySelector("button")?.click();
      return Boolean(exact);
    })()`), `search result ${title}`);
    await until(() => text("SHA-512"), `official plan for ${title}`);
    return runJs(`Object.fromEntries([...document.querySelectorAll('[role="dialog"] .fact')].map(row => [row.querySelector('dt').textContent, row.querySelector('dd').textContent]))`);
  }

  for (const [kind, instance, query, title] of [["plugin", paper, "LuckPerms", "LuckPerms"], ["mod", fabric, "Lithium", "Lithium"]]) {
    const plan = await openPlan(kind, instance.id, query, title);
    assert.match(plan["官方下载地址"], /^https:\/\/cdn\.modrinth\.com\/data\//);
    assert.match(plan["SHA-512"], /^[a-f0-9]{128}$/);
    const submit = "确认下载并安装组件";
    assert.equal(await click(submit), false);
    assert.ok(await runJs(`document.querySelector(${encode(reviewCheck)}).click(); true`));
    await until(() => click(submit), `confirm ${title}`);
    await checkInstall(instance.id === paper.id ? 0 : 1, instance.id);
    const { components } = await api(`/instances/${instance.id}/components`);
    const [component] = components;
    assert.equal(components.length, 1);
    assert.equal(component.kind, kind);
    assert.equal(component.source, "modrinth");
    const bytes = await readFile(join(dataDir, "instances", instance.id, component.path));
    assert.equal(digest("sha512", bytes), plan["SHA-512"]);
    assert.equal(digest("sha256", bytes), component.sha256);
    assert.equal(component.artifact.hashes.sha512, plan["SHA-512"]);
    assert.equal(component.artifact.url, plan["官方下载地址"]);
    report.tests.push({ kind, title, version: component.version, sha512: plan["SHA-512"] });
    assert.ok(await click("关闭", '[role="dialog"] button'));
  }

  const pack = await openPlan("modpack", fabric.id, "Server Optimization", "Server Optimization");
  assert.match(pack["SHA-512"], /^[a-f0-9]{128}$/);
  assert.equal((await api("/instances")).items.length, 2);
  assert.ok(await setInput('[role="dialog"] input[maxlength="80"]', "Imported Marketplace Pack Fixture"));
  assert.equal(await click("确认下载并创建实例"), false);
  assert.ok(await runJs(`document.querySelector(${encode(reviewCheck)}).click(); true`));
  await until(() => click("确认下载并创建实例"), "confirm exact pack import");
  const receipt = await checkInstall(2);
  await until(() => click("打开新实例"), "open terminal pack instance");
  const { items } = await api("/instances");
  assert.equal(items.length, 3);
  const imported = items.find(item => item.name === "Imported Marketplace Pack Fixture");
  assert.ok(imported?.id && receipt.result?.instanceId === imported.id);
  assert.equal(imported?.state, "stopped");
  assert.equal(imported?.mcVersion, "1.21.4");
  await until(() => runJs(`location.hash.includes(${encode(imported.id)})`), "open exact new instance");
  const importedRoot = join(dataDir, "instances", imported.id);
  const manifest = JSON.parse(await readFile(join(importedRoot, ".mc-import.json"), "utf8"));
  assert.ok(manifest.files?.length > 0);
  for (const file of manifest.files) {
    assert.equal(digest("sha256", await readFile(join(importedRoot, file.path))), file.sha256);
  }
  assert.deepEqual(await readdir(join(dataDir, "instances", ".staging")), []);
  assert.deepEqual(await readdir(join(dataDir, "cache", "downloads")), []);
  assert.equal(digest("sha512", await readFile(manifest.source.path)), pack["SHA-512"]);
  assert.equal(await readFile(join(importedRoot, "eula.txt"), "utf8"), "eula=false\n");
  assert.equal(existsSync(join(importedRoot, ".mc-core.json")), false);
  assert.equal((await api(`/instances/${paper.id}/components`)).components.length, 1);
  assert.equal((await api(`/instances/${fabric.id}/components`)).components.length, 1);
  const db = new DatabaseSync(join(dataDir, "data", "mc001.sqlite"), { readOnly: true });
  try {
    const { n } = db.prepare("SELECT count(*) AS n FROM instance_process").get();
    assert.equal(n, 0);
  } finally { db.close(); }
  assert.equal(actionRequests.filter(path => path.endsWith("/pack-import")).length, 1);
  assert.equal(actionRequests.filter(path => path.endsWith("/components")).length, 2);
  assert.equal(actionRequests.some(path => path.endsWith("/actions")), false);
  assert.deepEqual(externalBrowserRequests, []);
  report.tests.push({ kind: "modpack", title: "Server Optimization", version: pack["版本"], sha512: pack["SHA-512"], installedCount: manifest.files.length, noEula: true, stopped: true });
  const refusal = await api("/admin/shutdown", { confirm: true }, 403);
  assert.equal(refusal.error.code, "DESKTOP_CONTROL_REQUIRED");
  assert.equal(stopped(backend), false);
  // The test owns this daemon process and closes it by signal in finally.
  report.httpShutdownDenied = true;
  report.passed = true;
} catch (error) {
  report.passed = false;
  report.error = /^[A-Z][A-Z0-9_]{0,95}$/.test(error.code ?? "") ? error.code : "ACCEPTANCE_FAILED";
  process.exitCode = 1;
} finally {
  socket?.close();
  const outcomes = await Promise.allSettled([stop(chrome), stop(backend)]);
  report.cleanup = { chrome: outcomes[0].status === "fulfilled", backend: outcomes[1].status === "fulfilled" };
  // The manager intentionally seals cache digest directories read-only.
  try {
    const cache = join(dataDir, "cache", "artifacts");
    const entries = await readdir(cache, { withFileTypes: true }).catch(error => {
      if (error.code === "ENOENT") return [];
      throw error;
    });
    for (const entry of entries) {
      if (entry.isDirectory() && /^[a-f0-9]{64}$/.test(entry.name)) await chmod(join(cache, entry.name), 0o700);
    }
    await rm(temp, { recursive: true, force: true });
    report.cleanup.temp = !existsSync(temp);
  } catch (error) {
    report.cleanup.temp = false;
    report.cleanup.error = error.code ?? "CLEANUP_FAILED";
  }
  if (Object.values(report.cleanup).includes(false)) process.exitCode = 1;
  console.log(JSON.stringify(report, null, 2));
}
