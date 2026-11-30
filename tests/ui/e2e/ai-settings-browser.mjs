#!/usr/bin/env node
// Run after npm --prefix frontend run build. Uses only a disposable Chrome profile and loopback fixtures.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { setTimeout as pause } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { SessionStore } from "../../../backend/auth/sessions.js";
import { loadConfig } from "../../../backend/core/config.js";
import { openDatabase } from "../../../backend/db/database.js";
import { AuditRepository, InstanceRepository } from "../../../backend/db/repositories.js";
import { InstanceService } from "../../../backend/runtime/instance-service.js";
import { createApp } from "../../../backend/server/app.js";
import { EventBus } from "../../../backend/server/events.js";

const repo = fileURLToPath(new URL("../../..", import.meta.url));
const chromePath = process.env.MC001_CHROME_BIN ?? "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const output = resolve(process.argv[2] ?? join(repo, ".local/qa-ai-settings/ai-settings-browser.json"));
const root = await mkdtemp(join(tmpdir(), "mc001-ai-settings-chrome-"));
const profile = join(root, "chrome-profile");
const token = randomBytes(32).toString("hex");
const firstKey = "synthetic-ai-settings-first-key";
const replacement = "synthetic-ai-settings-replacement-key";
const steps = [];
const probes = [];
let browser, socket, db, app, model;

async function listen(server, port = 0) {
  const ready = once(server, "listening");
  server.listen(port, "127.0.0.1");
  await ready;
  return server.address().port;
}

async function close(server) {
  if (!server?.listening) return;
  const done = new Promise((finish, reject) => server.close(error => error ? reject(error) : finish()));
  server.closeAllConnections();
  await done;
}

async function waitFor(check, label) {
  const limit = Date.now() + 12_000;
  do {
    if (await check()) return;
    await pause(70);
  } while (Date.now() < limit);
  throw new Error(`Timed out: ${label}`);
}

try {
  model = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    probes.push({ path: req.url, key: req.headers.authorization, messages: body.messages, model: body.model });
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ choices: [{ message: { content: "OK" } }] }));
  });
  const modelPort = await listen(model);
  const baseURL = `http://127.0.0.1:${modelPort}/v1`;
  const config = loadConfig({ MC001_DATA_DIR: root, MC001_TOKEN: token });
  db = openDatabase(config.dbFile, join(repo, "backend/db/migrations"));
  const makeApp = () => {
    const bus = new EventBus();
    const instances = new InstanceRepository(db);
    const audit = new AuditRepository(db);
    const instanceService = new InstanceService({ instances, audit, bus, dataDir: root });
    return createApp({
      config, bus, tokenStore: new SessionStore({ db, staticToken: token }),
      services: { instances, audit, instanceService },
    });
  };
  app = makeApp();
  assert.equal(app.hasStatic, true, "Build the production frontend before running Chrome acceptance.");
  const port = await listen(app.server);
  const url = `http://127.0.0.1:${port}/app/`;

  browser = spawn(chromePath, [
    "--headless=new", "--remote-debugging-port=0", `--user-data-dir=${profile}`, "--window-size=1100,900",
    "--no-first-run", "--no-default-browser-check", "--disable-background-networking", "--disable-sync",
    "--disable-component-update", "--use-mock-keychain", "--no-proxy-server",
    "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1", "about:blank",
  ], { env: { HOME: root, TMPDIR: root, PATH: "/usr/bin:/bin" }, stdio: "ignore" });
  let debugPort;
  await waitFor(async () => {
    const contents = await readFile(join(profile, "DevToolsActivePort"), "utf8").catch(() => "");
    debugPort = Number(contents.split("\n")[0]);
    return debugPort > 0;
  }, "disposable Chrome DevTools");
  const targets = await (await fetch(`http://127.0.0.1:${debugPort}/json/list`)).json();
  socket = new WebSocket(targets.find(target => target.type === "page").webSocketDebuggerUrl);
  await once(socket, "open");
  let nextId = 0;
  const commands = new Map();
  socket.addEventListener("message", event => {
    const reply = JSON.parse(event.data);
    const pending = commands.get(reply.id);
    if (!pending) return;
    commands.delete(reply.id);
    if (reply.error) pending.reject(new Error(reply.error.message));
    else pending.finish(reply.result);
  });
  const send = (method, params = {}) => new Promise((finish, reject) => {
    const id = ++nextId;
    commands.set(id, { finish, reject });
    socket.send(JSON.stringify({ id, method, params }));
  });
  async function evaluate(expression) {
    const result = await send("Runtime.evaluate", { expression, returnByValue: true });
    assert.equal(result.exceptionDetails, undefined, "Browser evaluation completed");
    return result.result.value;
  }
  const has = text => evaluate(`document.body.innerText.includes(${JSON.stringify(text)})`);
  const section = 'section[aria-labelledby="ai-settings-title"]';
  const selector = name => `${section} ${name}`;
  async function click(text, within = "body") {
    const clicked = await evaluate(`(() => {
      const node = Array.from(document.querySelectorAll(${JSON.stringify(within + " button")})).find(el => el.textContent.trim() === ${JSON.stringify(text)});
      if (!node || node.disabled) return false;
      node.click(); return true;
    })()`);
    assert.equal(clicked, true, `enabled button ${text}`);
  }
  async function edit(element, value, kind = "input") {
    assert.equal(await evaluate(`(() => {
      const node = document.querySelector(${JSON.stringify(element)});
      if (!node) return false;
      Object.getOwnPropertyDescriptor(Object.getPrototypeOf(node), "value").set.call(node, ${JSON.stringify(value)});
      node.dispatchEvent(new Event(${JSON.stringify(kind)}, { bubbles: true }));
      return true;
    })()`), true, `field ${element}`);
  }
  async function authenticate() {
    await waitFor(async () => await has("需要本机会话令牌") || await has("使用一次性配对码登录"), "login gate");
    if (await has("使用一次性配对码登录")) await click("会话令牌");
    await edit('input[type="password"]', token);
    await click("使用此令牌");
    await waitFor(async () => await has("连接与认证") || await has("实例概览"), "authenticated app");
  }
  const aiText = text => waitFor(() => has(text), text);
  const save = () => click("保存 AI 设置", section);
  await send("Page.enable");
  await send("Page.navigate", { url });
  await authenticate();
  await click("设置");
  await aiText("启用 AI 翻译");
  await edit(selector("select"), "openai-compatible", "change");
  await edit(selector('input[type="url"]'), "https://127.0.0.1/v1");
  await edit(selector('input[required]:not([type])'), "synthetic-model");
  await save();
  await aiText("请输入公网 HTTPS API 基础地址");
  assert.equal(probes.length, 0);
  steps.push("HTTPS provider refuses a loopback destination without a network request");

  await edit(selector("select"), "ollama", "change");
  await edit(selector('input[type="url"]'), baseURL);
  await edit(selector('input[required]:not([type])'), "synthetic-model");
  await edit(selector('input[type="password"]'), firstKey);
  assert.equal(await evaluate(`document.querySelector(${JSON.stringify(selector('input[type="checkbox"]'))}).click() ?? true`), true);
  await save();
  await aiText("AI 设置已保存");
  await aiText("已保存 API 密钥");
  assert.equal(probes.length, 0);
  steps.push("normal settings entry enables Ollama and saves the key without a connection attempt");

  await click("测试连接", section);
  await aiText("发送一条固定测试消息");
  assert.equal(probes.length, 0);
  await click("取消", section);
  assert.equal(probes.length, 0);
  await click("测试连接", section);
  await click("确认测试", section);
  await aiText("连接测试成功");
  assert.deepEqual(probes, [{
    path: "/v1/chat/completions", key: "Bearer " + firstKey, model: "synthetic-model",
    messages: [{ role: "user", content: "Reply with OK." }],
  }]);
  steps.push("connection test sends the fixed message exactly once after explicit confirmation");

  await edit(selector('input[type="password"]'), replacement);
  await save();
  await aiText("AI 设置已保存");
  assert.equal(probes.length, 1);
  await close(app.server);
  app = makeApp();
  await listen(app.server, port);
  await send("Page.reload");
  await authenticate();
  await aiText("已保存 API 密钥");
  const credentialHidden = await evaluate(`(() => {
    const form = document.querySelector(${JSON.stringify(section)});
    const exported = location.href + Object.values(localStorage).join("") + Object.values(sessionStorage).join("") + form.innerText;
    return form.querySelector('input[type="password"]').value === "" &&
      ![ ${JSON.stringify(firstKey)}, ${JSON.stringify(replacement)} ].some(key => exported.includes(key));
  })()`);
  assert.equal(credentialHidden, true);
  await click("测试连接", section);
  await click("确认测试", section);
  await aiText("连接测试成功");
  assert.equal(probes.at(-1).key, "Bearer " + replacement);
  steps.push("credential replacement survives HTTP app restart and refresh without appearing in the form, URL, or browser storage");

  await evaluate(`document.querySelector(${JSON.stringify(selector('input[type="checkbox"]'))}).click()`);
  await save();
  await aiText("AI 设置已保存");
  assert.equal(await evaluate(`Array.from(document.querySelectorAll(${JSON.stringify(selector("button"))})).find(el => el.textContent.trim() === "测试连接").disabled`), true);
  assert.equal(probes.length, 2);
  steps.push("disabling AI prevents another connection test");
  await evaluate(`document.querySelector(${JSON.stringify(section)}).scrollIntoView({ block: "start" })`);
  await mkdir(dirname(output), { recursive: true });
  const capture = await send("Page.captureScreenshot", { format: "png" });
  await writeFile(join(dirname(output), "ai-settings-browser.png"), Buffer.from(capture.data, "base64"));
} finally {
  socket?.close();
  if (browser?.pid && browser.exitCode === null && browser.signalCode === null) {
    const exited = once(browser, "exit");
    browser.kill("SIGTERM");
    await exited;
  }
  await Promise.all([close(app?.server), close(model)]);
  db?.close();
  await rm(root, { recursive: true, force: true });
}

const git = args => execFileSync("git", args, { cwd: repo, encoding: "utf8" }).trim();
const report = {
  status: "passed", sourceCommit: git(["rev-parse", "HEAD"]), sourceClean: git(["status", "--porcelain"]) === "",
  steps, loopbackRequests: probes.length, chromeProfileRemoved: true, fixtureServersClosed: true,
};
await writeFile(output, JSON.stringify(report, null, 2) + "\n");
console.log(JSON.stringify(report));
