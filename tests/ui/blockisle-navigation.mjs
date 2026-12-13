// Run against a built source tree using the project's Playwright installation.
// Local production daemon, fresh profiles, no game process or external assets.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { gunzipSync } from "node:zlib";
import { fileURLToPath } from "node:url";

assert.ok(process.argv[2], "node tests/ui/blockisle-navigation.mjs PLAYWRIGHT_PROJECT [BUILT_TREE]");
const { chromium } = createRequire(resolve(process.argv[2], "package.json"))("playwright-core");
const root = process.argv[3] ? resolve(process.argv[3]) : fileURLToPath(new URL("../../", import.meta.url));
assert.ok(existsSync(join(root, "frontend/dist/index.html")));
// A stale compressed entry can work in development and then break every
// deferred route when the daemon serves the production gzip representation.
const dist = join(root, "frontend/dist");
for (const name of readdirSync(join(dist, "assets")).filter(file => /\.(js|css)$/.test(file))) {
  const encoded = join(dist, "encoded/assets", name + ".gz");
  if (existsSync(encoded)) assert.ok(gunzipSync(readFileSync(encoded)).equals(readFileSync(join(dist, "assets", name))), name);
}
const data = mkdtempSync(join(tmpdir(), "blockisle-navigation-"));
const token = randomBytes(32).toString("hex");
const daemon = spawn(process.execPath, [join(root, "backend/server/main.js")], {
  cwd: data, stdio: "ignore",
  env: { PATH: process.env.PATH, HOME: data, MC001_PORT: "0", MC001_DATA_DIR: data, MC001_TOKEN: token },
});
const stopped = once(daemon, "exit");
let browser;
try {
  const manifest = join(data, "daemon.json");
  for (let i = 0; i < 150 && daemon.exitCode == null && !existsSync(manifest); ++i) await delay(80);
  const { port, pid } = JSON.parse(readFileSync(manifest, "utf8"));
  assert.equal(pid, daemon.pid);
  const origin = "http://127.0.0.1:" + port;
  const created = await fetch(origin + "/api/v1/instances", {
    method: "POST", headers: { authorization: "Bearer " + token, "content-type": "application/json" },
    body: JSON.stringify({ name: "方屿联测", core: "paper", mcVersion: "1.21.4", port: null }),
  });
  assert.equal(created.status, 201);
  const { instance } = await created.json();
  browser = await chromium.launch({
    executablePath: process.env.MC001_TEST_CHROME ?? "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    args: ["--disable-sync", "--disable-background-networking", "--no-first-run"],
  });
  const page = await browser.newPage({ locale: "zh-CN", viewport: { width: 1024, height: 740 } });
  page.setDefaultTimeout(8000);
  let requests = 0;
  await page.route("**/*", route => {
    const url = new URL(route.request().url());
    if (url.origin !== origin) return route.abort();
    if (url.pathname.includes("/client-pack")) requests++;
    return route.continue();
  });
  const button = name => page.getByRole("button", { name, exact: true });
  const login = async () => {
    await button("会话令牌").click();
    await page.getByLabel("会话令牌", { exact: true }).fill(token);
    await button("使用此令牌").click();
    await page.locator("#panel-overview").waitFor();
  };
  await page.goto(origin + "/app/#/instance/" + instance.id + "/overview");
  await login();
  assert.equal(await page.title(), "方屿 BlockIsle");
  assert.equal(await page.evaluate(() => document.querySelector("link[rel=icon]").href), origin + "/app/blockisle.png");
  await page.waitForFunction(() => document.querySelector(".brand-mark")?.naturalWidth > 0);
  assert.equal(requests, 0);
  await button("下载中心").click();
  await page.waitForURL("**/#/transfers");
  await page.getByText("没有进行中的下载").waitFor();
  assert.equal(await button("下载中心").getAttribute("aria-current"), "page");
  await page.goBack();
  await page.locator("#panel-overview").waitFor();
  await page.setViewportSize({ width: 360, height: 760 });
  await page.keyboard.press("Control+k");
  await page.getByLabel("搜索实例或页面").fill("客户端");
  await page.keyboard.press("Enter");
  await page.waitForURL("**/overview/client");
  await page.locator("#instance-client-title:focus").waitFor();
  assert.equal(requests, 0);
  await button("查看清单").click();
  await page.getByRole("region", { name: "玩家客户端" }).getByText(/Minecraft 1\.21\.4 · 原版$/, { exact: false }).waitFor();
  const [download] = await Promise.all([page.waitForEvent("download"), button("下载客户端包").click()]);
  assert.equal(download.suggestedFilename(), "blockisle-" + instance.id + ".mrpack");
  assert.equal(await download.failure(), null);
  await download.delete();
  assert.equal(requests, 2);
  assert.ok(await page.locator("main").evaluate(el => el.scrollWidth <= el.clientWidth + 1));
  // Simulate only the UI capability reduction. The server remains unchanged.
  await page.route("**/api/v1/meta", async route => {
    const response = await route.fetch();
    if (!response.ok()) return route.fulfill({ response });
    await route.fulfill({ response, json: { ...await response.json(), canOperateInstances: false } });
  });
  await page.reload();
  await login();
  assert.equal(await page.getByRole("region", { name: "玩家客户端" }).count(), 0);
  assert.equal(requests, 2);
  console.log("BlockIsle navigation, authenticated queue, client pack download and simulated read-only UI passed.");
} catch (error) {
  console.error(error.message.replaceAll(token, "[filtered]").slice(0, 400));
  process.exitCode = 1;
} finally {
  await browser?.close();
  if (daemon.exitCode == null) daemon.kill("SIGTERM");
  const exit = await Promise.race([stopped, delay(22000, null, { ref: false })]);
  assert.equal(exit?.[0], 0, "isolated daemon did not stop cleanly");
  rmSync(data, { recursive: true, force: true });
}
