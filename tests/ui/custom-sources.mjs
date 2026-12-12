// Compiled frontend, real localhost API and files, synthetic upstream HTTPS responses.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { ADMIN, INITIAL, fixture } from "../sources/fixtures/custom-source-app.mjs";

const cleanup = [];
const profile = await mkdtemp(join(tmpdir(), "mc001-custom-browser-"));
cleanup.push(() => rm(profile, { recursive: true, force: true }));
let child, socket;

async function until(check, description) {
  const deadline = Date.now() + 12_000;
  do {
    const result = await check();
    if (result) return result;
    await delay(60);
  } while (Date.now() < deadline);
  throw new Error(`Timed out: ${description}`);
}

try {
  const { url, paper, call, files } = await fixture({ after: fn => cleanup.push(fn) });
  const chrome = process.env.MC001_TEST_CHROME ?? "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
  let launchError;
  child = spawn(chrome, [
    "--headless=new", "--remote-debugging-port=0", `--user-data-dir=${profile}`, "--no-first-run",
    "--disable-gpu", "--disable-background-networking", "--disable-component-update", "--disable-sync",
    "--no-proxy-server", "--host-resolver-rules=MAP * 127.0.0.1, EXCLUDE localhost", "about:blank",
  ], { stdio: "ignore" });
  child.on("error", error => { launchError = error; });
  const port = await until(async () => {
    if (launchError) throw launchError;
    try { return Number((await readFile(join(profile, "DevToolsActivePort"), "utf8")).split("\n")[0]); }
    catch (error) { if (error.code !== "ENOENT") throw error; }
  }, "Chrome DevTools");
  const targets = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
  socket = new WebSocket(targets.find(entry => entry.type === "page").webSocketDebuggerUrl);
  await once(socket, "open");
  const pending = new Map();
  let sequence = 0;
  function cdp(method, params = {}) {
    const id = ++sequence;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { pending.delete(id); reject(new Error(`CDP ${method}`)); }, 5_000);
      pending.set(id, result => { clearTimeout(timer); result.error ? reject(new Error(result.error.message)) : resolve(result.result); });
      socket.send(JSON.stringify({ id, method, params }));
    });
  }
  socket.addEventListener("message", event => {
    const result = JSON.parse(event.data);
    if (pending.has(result.id)) { pending.get(result.id)(result); pending.delete(result.id); }
    if (result.method === "Fetch.requestPaused") {
      const { request, requestId } = result.params;
      if (!request.url.startsWith(`${url}/`)) {
        void cdp("Fetch.failRequest", { requestId, errorReason: "BlockedByClient" }).catch(() => {});
      } else if (request.url.startsWith(`${url}/api/v1/`)) {
        const headers = Object.entries(request.headers).map(([name, value]) => ({ name, value }));
        headers.push({ name: "Authorization", value: `Bearer ${ADMIN}` });
        void cdp("Fetch.continueRequest", { requestId, headers }).catch(() => {});
      } else {
        void cdp("Fetch.continueRequest", { requestId }).catch(() => {});
      }
    }
  });
  async function evaluate(expression) {
    const result = await cdp("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true, userGesture: true });
    assert.equal(result.exceptionDetails, undefined, result.exceptionDetails?.exception?.description ?? result.exceptionDetails?.text);
    return result.result.value;
  }
  const q = JSON.stringify;
  const key = async (name, code, numeric, modifiers = 0) => {
    const params = { key: name, code, windowsVirtualKeyCode: numeric, modifiers };
    const text = name === "Enter" ? "\r" : name === " " ? " " : undefined;
    await cdp("Input.dispatchKeyEvent", { ...params, type: "keyDown", text, unmodifiedText: text });
    await cdp("Input.dispatchKeyEvent", { ...params, type: "keyUp" });
  };
  const enter = () => key("Enter", "Enter", 13);
  const tab = () => key("Tab", "Tab", 9);
  const focusButton = name => evaluate(`(() => {
    const button = [...document.querySelectorAll("button")].find(node => node.getClientRects().length &&
      !node.disabled && node.innerText.trim() === ${q(name)});
    if (!button) return false;
    button.focus();
    return document.activeElement === button;
  })()`);
  const focus = selector => evaluate(`Boolean(document.querySelector(${q(selector)})?.focus() ?? document.activeElement.matches(${q(selector)}))`);
  const setInput = (selector, value) => evaluate(`(() => {
    const node = document.querySelector(${q(selector)});
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(node, ${q(value)});
    node.dispatchEvent(new Event("input", { bubbles: true }));
  })()`);
  const open = hash => evaluate(`setTimeout(() => location.assign(${q(`${url}/app/${hash}`)}), 0); true`);
  const dialogFits = () => evaluate(`(() => {
    const node = document.querySelector('[role="dialog"]');
    if (!node) return false;
    const box = node.getBoundingClientRect();
    const body = node.querySelector(".dialog__body");
    return box.left >= 0 && box.right <= innerWidth && box.bottom <= innerHeight &&
      body.scrollWidth <= body.clientWidth + 1;
  })()`);

  await cdp("Emulation.setDeviceMetricsOverride", { width: 320, height: 740, deviceScaleFactor: 1, mobile: false });
  await cdp("Page.bringToFront");
  await cdp("Emulation.setFocusEmulationEnabled", { enabled: true });
  await cdp("Fetch.enable", { patterns: [{ urlPattern: "*" }] });
  await open(`#/marketplace?source=custom&kind=plugin&instanceId=${paper.id}`);
  await until(() => focusButton("管理自定义来源"), "scoped custom marketplace");
  await enter();
  await until(dialogFits, "320px management dialog");
  assert.equal(await evaluate(`document.activeElement.getAttribute("aria-label")`), "关闭对话框");
  await tab();
  assert.equal(await evaluate("document.activeElement.tagName"), "SUMMARY");
  await enter();
  assert.equal(await evaluate('document.querySelector(".marketplace-source").open'), true);
  await setInput(".custom-sources .dialog form input:not([type])", INITIAL.name);
  await setInput(".custom-sources .dialog form input[type=url]", INITIAL.manifestUrl);
  assert.ok(await focus(".custom-sources .dialog fieldset label:nth-of-type(1) input"));
  await key(" ", "Space", 32);
  assert.ok(await focus(".custom-sources .dialog fieldset label:nth-of-type(3) input"));
  await key(" ", "Space", 32);
  assert.ok(await focus(".custom-sources .dialog form > label:last-of-type input"));
  await key(" ", "Space", 32);
  await until(() => focusButton("验证并添加来源"), "manifest consent");
  await enter();
  await until(async () => (await call("/sources/custom")).sources.length === 1, "source stored in real SQLite");
  assert.deepEqual((await call("/sources/custom")).sources[0].kinds, ["core", "plugin"]);
  await until(() => focusButton("编辑来源"), "source management updated");
  await key("Escape", "Escape", 27);
  assert.equal(await evaluate("document.activeElement.innerText"), "管理自定义来源");
  await until(() => focusButton("搜索所选来源"), "source-selected scoped search");
  await enter();
  await until(() => focusButton("安装预检"), "compatible plugin result");
  assert.equal(await evaluate('document.querySelector(".custom-sources .marketplace-filters label:nth-of-type(3) select").value'), paper.id);
  assert.equal(await evaluate('document.querySelector(".custom-sources__list").scrollWidth <= document.querySelector(".custom-sources__list").clientWidth + 1'), true);
  await setInput(".custom-sources form input[maxlength='100']", "fresh local query");
  assert.equal(await focusButton("安装预检"), false, "typing clears stale custom results");
  await setInput(".custom-sources form input[maxlength='100']", "");
  assert.equal(await focusButton("安装预检"), false, "typing alone does not search");
  await until(() => focusButton("搜索所选来源"), "explicit refreshed search");
  await enter();
  await until(() => focusButton("安装预检"), "compatible result returns");
  await enter();
  await until(() => evaluate('Boolean(document.querySelector(".custom-sources__hash"))'), "pinned check shown");
  await until(dialogFits, "320px install dialog");
  assert.equal(await evaluate('document.querySelector(".custom-sources__hash").innerText.length'), 64);
  assert.equal(await focusButton("确认下载安装"), false);
  assert.ok(await focus(".custom-sources .dialog input[type=checkbox]"));
  await key(" ", "Space", 32);
  await until(() => focusButton("确认下载安装"), "explicit install consent");
  await enter();
  await until(() => focusButton("打开实例"), "real component transaction completed");
  assert.deepEqual(await readFile(join(paper.isolation.rootDir, "plugins", "plugin.jar")), files.get("/plugin.jar"));
  await enter();
  await until(() => evaluate(`location.hash === ${q(`#/instance/${paper.id}/components`)}`), "target instance components");
  const coreHash = `#/marketplace?source=custom&kind=core&instanceId=${paper.id}`;
  await open(coreHash);
  await until(() => evaluate(`location.hash === ${q(coreHash)} && document.querySelector(".custom-sources select")?.value === "core"`), "apply deep-link core and target before searching");
  await until(() => focusButton("搜索所选来源"), "core entry deep link");
  await enter();
  await until(() => focusButton("安装预检"), "official-build mirror result");
  await enter();
  await until(() => evaluate('document.querySelector("[role=dialog]")?.innerText.includes("已与官方精确构建核对")'), "independent official checksum visible");
  await key("Escape", "Escape", 27);
  await until(() => evaluate('document.activeElement.innerText === "安装预检"'), "review returns keyboard focus");
  console.log("Custom sources Chrome smoke passed at 320 CSS pixels with keyboard, real scoped HTTPS policy, SQLite and instance files.");
} finally {
  socket?.close();
  if (child && child.exitCode === null && child.signalCode === null) {
    child.kill();
    await until(() => child.exitCode !== null || child.signalCode !== null, "Chrome exit");
  }
  for (const fn of cleanup.reverse()) await fn();
}
