// Browser smoke for the compiled frontend. All backend responses are synthetic.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";

const chrome = process.env.MC001_TEST_CHROME ?? "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const dist = fileURLToPath(new URL("../../frontend/dist/", import.meta.url));
const profile = await mkdtemp(join(tmpdir(), "mc001-marketplace-responsive-"));
const target = {
  id: "00000000-0000-4000-8000-000000000001", name: "Synthetic Paper", state: "stopped",
  core: "paper", loader: "paper", gameVersion: "1.21.4", mcVersion: "1.21.4", port: 31790,
};
const title = "Synthetic Permissions";
const project = { id: "DemProj1", slug: "synthetic-permissions", title, license: { id: "MIT" } };
const item = { ...project, license: "MIT", description: "A very long description ".repeat(12), categories: ["paper", "spigot"], serverSide: "required" };
const plan = {
  installable: true, source: "modrinth", project, version: { id: "DemoVer1", versionNumber: "1.0.0" },
  gameVersions: ["1.21.4"], loaders: ["paper", "spigot"], blockers: [], warnings: [],
  file: { fileName: "synthetic.jar", size: 256, url: "https://cdn.modrinth.com/synthetic.jar", sha1: "a".repeat(40), sha512: "b".repeat(128) },
};
const operation = { id: "synthetic-op", kind: "components.install", instanceId: target.id, state: "succeeded" };
let searches = 0, plans = 0, installs = 0;
const contentTypes = { ".js": "text/javascript", ".css": "text/css" };
const server = createServer(async (req, res) => {
  const url = new URL(req.url, "http://127.0.0.1");
  const json = value => { res.setHeader("content-type", "application/json"); res.end(JSON.stringify(value)); };
  try {
    if (url.pathname === "/app/") {
      res.setHeader("content-type", "text/html");
      return res.end(await readFile(join(dist, "index.html")));
    }
    if (url.pathname.startsWith("/app/assets/")) {
      const name = basename(url.pathname);
      const type = contentTypes[name.slice(name.lastIndexOf("."))];
      if (type) { res.setHeader("content-type", type); return res.end(await readFile(join(dist, "assets", name))); }
    }
    if (url.pathname === "/health") return json({ app: "mc001-backend", version: "synthetic" });
    if (url.pathname === "/api/v1/meta") return json({
      capabilities: { marketplace: true, instances: { list: true }, events: { sse: false }, components: { list: true } },
    });
    if (url.pathname === "/api/v1/instances") return json({ items: [target] });
    if (url.pathname === "/api/v1/sources/marketplace") {
      searches += 1;
      assert.equal(url.searchParams.get("kind"), "plugin");
      assert.equal(url.searchParams.get("instanceId"), target.id);
      assert.equal(url.searchParams.get("q"), "permissions");
      return json({ source: "modrinth", kind: "plugin", target, canInstall: true, results: [item], totalHits: 1, offset: 0, limit: 20 });
    }
    const instancePath = `/api/v1/instances/${target.id}`;
    if (url.pathname === instancePath) return json({ instance: {
      ...target, core: { type: "paper", version: null }, metrics: { tps: null, mspt: null },
      isolation: { rootDir: "/synthetic", trustBoundary: "fixture" },
    } });
    if (url.pathname === `${instancePath}/components/plan`) { plans += 1; return json({ plan }); }
    if (url.pathname === `${instancePath}/components`) {
      if (req.method === "POST") {
        let body = "";
        for await (const chunk of req) body += chunk;
        assert.equal(JSON.parse(body).expectedSha512, plan.file.sha512);
        installs += 1;
        return json({ operation });
      }
      return json({ components: [], restartRequired: false });
    }
    res.statusCode = 404;
    return json({ error: { code: "NOT_FOUND" } });
  } catch (error) {
    res.statusCode = 500;
    json({ error: { code: "FIXTURE_ERROR", message: String(error) } });
  }
});
server.listen(0, "127.0.0.1");
await once(server, "listening");
const base = `http://127.0.0.1:${server.address().port}`;
let child, socket;
const until = async (fn, description, timeout = 12_000) => {
  const deadline = Date.now() + timeout;
  do {
    const result = await fn();
    if (result) return result;
    await delay(60);
  } while (Date.now() < deadline);
  throw new Error(`Timed out: ${description}`);
};

try {
  let launchError;
  child = spawn(chrome, [
    "--headless=new", "--remote-debugging-port=0", `--user-data-dir=${profile}`, "--no-first-run",
    "--disable-gpu", "--disable-background-networking", "--disable-component-update", "--disable-sync",
    "--no-proxy-server", "--host-resolver-rules=MAP * 127.0.0.1, EXCLUDE localhost", "about:blank",
  ], {
    env: { PATH: "/usr/bin:/bin:/usr/sbin:/sbin", HOME: process.env.HOME ?? profile, TMPDIR: profile, LANG: "en_US.UTF-8" },
    stdio: "ignore",
  });
  child.on("error", error => { launchError = error; });
  const port = await until(async () => {
    if (launchError) throw launchError;
    try { return Number((await readFile(join(profile, "DevToolsActivePort"), "utf8")).split("\n")[0]); }
    catch (error) { if (error.code !== "ENOENT") throw error; }
  }, "Chromium DevTools");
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
      if (request.url.startsWith(`${base}/`)) void cdp("Fetch.continueRequest", { requestId }).catch(() => {});
      else void cdp("Fetch.failRequest", { requestId, errorReason: "BlockedByClient" }).catch(() => {});
    }
  });
  const evaluate = async expression => {
    const result = await cdp("Runtime.evaluate", { expression, returnByValue: true, userGesture: true });
    assert.equal(result.exceptionDetails, undefined, result.exceptionDetails?.text);
    return result.result.value;
  };
  const quoted = JSON.stringify;
  const key = async (name, code, numeric, modifiers = 0) => {
    const params = { key: name, code, windowsVirtualKeyCode: numeric, modifiers };
    const text = name === "Enter" ? "\r" : name === " " ? " " : undefined;
    await cdp("Input.dispatchKeyEvent", { ...params, type: "keyDown", text, unmodifiedText: text });
    await cdp("Input.dispatchKeyEvent", { ...params, type: "keyUp" });
  };
  const enter = () => key("Enter", "Enter", 13);
  const focus = selector => evaluate(`Boolean(document.querySelector(${quoted(selector)})?.focus() ?? document.activeElement.matches(${quoted(selector)}))`);
  const focusButton = name => evaluate(`(() => {
    const button = [...document.querySelectorAll("button")].find(node => node.getClientRects().length > 0 && node.innerText.trim() === ${quoted(name)});
    if (!button) return false;
    button.focus();
    return document.activeElement === button;
  })()`);
  const setField = (element, member, value) => evaluate(`(() => {
    const node = document.querySelector(${quoted(element)});
    Object.getOwnPropertyDescriptor(${member}.prototype, "value").set.call(node, ${quoted(value)});
    node.dispatchEvent(new Event(${member === "HTMLSelectElement" ? "'change'" : "'input'"}, { bubbles: true }));
  })()`);
  const headingByHash = hash => evaluate(`location.hash === ${quoted(hash)}`);
  const viewport = width => cdp("Emulation.setDeviceMetricsOverride", { width, height: 780, deviceScaleFactor: 1, mobile: false });

  await viewport(390);
  await cdp("Page.bringToFront");
  await cdp("Emulation.setFocusEmulationEnabled", { enabled: true });
  await cdp("Fetch.enable", { patterns: [{ urlPattern: "*" }] });
  await evaluate(`setTimeout(() => location.assign(${quoted(`${base}/app/#/instances`)}), 0); true`);
  await until(() => focusButton("资源市场"), "keyboard focus on the mobile market link");
  await enter();
  await until(() => headingByHash("#/marketplace"), "mobile market route");
  await until(() => evaluate(`document.activeElement.id === "marketplace-title"`), "page-heading focus");
  await key("Tab", "Tab", 9);
  assert.ok(await evaluate(`document.activeElement.innerText === "Modrinth"`));
  await key("Tab", "Tab", 9);
  assert.ok(await evaluate(`document.activeElement.innerText === "自定义来源"`));
  await key("Tab", "Tab", 9);
  assert.ok(await evaluate(`document.activeElement.matches(".marketplace-filters select:first-child") || document.activeElement === document.querySelector(".marketplace-filters select")`));
  await setField(".marketplace-filters select", "HTMLSelectElement", "plugin");
  await setField(".marketplace-filters label:nth-child(2) select", "HTMLSelectElement", target.id);
  await setField(".marketplace-query input", "HTMLInputElement", "permissions");
  assert.ok(await focus(".marketplace-page button[type=submit]"));
  await enter();
  await until(() => focus(".marketplace-result-action button"), "search result keyboard target");
  assert.ok(await evaluate(`getComputedStyle(document.querySelector(".marketplace-results tbody tr")).display === "grid"`));
  assert.ok(await evaluate(`document.querySelector(".marketplace-results").scrollWidth <= document.querySelector(".marketplace-results").clientWidth + 1`));
  await enter();
  await until(() => evaluate(`document.querySelector(".marketplace-source")?.open`), "review appeared");
  assert.ok(await evaluate(`document.activeElement.getAttribute("aria-label") === "关闭对话框"`));
  assert.ok(await focus(".marketplace-source summary"));
  await enter();
  assert.ok(await evaluate(`!document.querySelector(".marketplace-source").open`));
  await enter();
  assert.ok(await evaluate(`document.querySelector(".marketplace-source").open`));

  await viewport(320);
  assert.ok(await evaluate(`(() => {
    const box = document.querySelector(".marketplace-review .dialog").getBoundingClientRect();
    return box.left >= 0 && box.right <= innerWidth && box.bottom <= innerHeight &&
      document.querySelector(".marketplace-review .dialog__body").scrollWidth <= document.querySelector(".marketplace-review .dialog__body").clientWidth + 1;
  })()`));
  assert.ok(await focus(".marketplace-review input[type=checkbox]"));
  await key(" ", "Space", 32);
  assert.ok(await focusButton("确认下载并安装组件"));
  await enter();
  await until(() => focusButton("查看已安装组件"), "terminal component action");
  await enter();
  await until(() => headingByHash(`#/instance/${target.id}/components`), "instance route");
  await until(() => evaluate(`Boolean(document.querySelector(".marketplace-page").closest("[hidden]") && !document.querySelector('[role="dialog"]'))`), "market and dialog hidden");
  await evaluate("history.back(); true");
  await until(() => headingByHash("#/marketplace"), "browser history back");
  await until(() => focusButton("查看已安装组件"), "restored terminal review");
  await key("Escape", "Escape", 27);
  await until(() => evaluate(`document.activeElement.matches(".marketplace-result-action button")`), "Escape restored result focus");
  assert.ok(await evaluate(`document.querySelector(".marketplace-query input").value === "permissions" &&
    document.querySelector(".marketplace-filters label:nth-child(2) select").value === ${quoted(target.id)}`));
  assert.deepEqual([searches, plans, installs], [1, 1, 1]);
  await viewport(1280);
  assert.ok(await evaluate(`getComputedStyle(document.querySelector(".marketplace-results tbody tr")).display === "table-row"`));
  console.log("Marketplace Chrome smoke passed at 320, 390 and 1280 CSS pixels.");
} finally {
  socket?.close();
  if (child && child.exitCode === null && child.signalCode === null) {
    child.kill();
    await until(() => child.exitCode !== null || child.signalCode !== null, "test Chrome exit");
  }
  server.closeAllConnections();
  await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  await rm(profile, { recursive: true, force: true });
}
