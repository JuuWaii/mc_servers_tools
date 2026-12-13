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
  browser = await chromium.launch({
    executablePath: process.env.MC001_TEST_CHROME ?? "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    args: ["--disable-sync", "--disable-background-networking", "--no-first-run"],
  });
  const page = await browser.newPage({ locale: "zh-CN", viewport: { width: 1024, height: 740 } });
  page.setDefaultTimeout(8000);
  let requests = 0;
  const writes = [];
  const pageErrors = [];
  page.on("pageerror", error => pageErrors.push(error.message));
  await page.route("**/*", route => {
    const url = new URL(route.request().url());
    if (url.origin !== origin) return route.abort();
    if (url.pathname.includes("/client-pack")) requests++;
    if (url.pathname.startsWith("/api/") && route.request().method() !== "GET") writes.push(url.pathname);
    return route.continue();
  });
  const button = name => page.getByRole("button", { name, exact: true });
  const login = async () => {
    await button("会话令牌").click();
    await page.getByLabel("会话令牌", { exact: true }).fill(token);
    await button("使用此令牌").click();
  };
  await page.goto(origin + "/app/#/instances");
  await login();
  assert.equal(await page.title(), "方屿 BlockIsle");
  assert.equal(await page.evaluate(() => document.querySelector("link[rel=icon]").href), origin + "/app/blockisle.png");
  await page.waitForFunction(() => document.querySelector(".brand-mark")?.naturalWidth > 0);
  await page.getByRole("list", { name: "首次开服流程" }).waitFor();
  await button("新建实例").click();
  await page.getByLabel("实例名", { exact: true }).fill("方屿联测");
  const posted = page.waitForResponse(r => r.request().method() === "POST" && r.url() === origin + "/api/v1/instances");
  await page.keyboard.press("Enter");
  const response = await posted;
  assert.equal(response.status(), 201);
  const { instance } = await response.json();
  await page.waitForURL("**/instance/" + instance.id + "/overview/prepare");
  await page.locator("#instance-prepare-title:focus").waitFor();
  await page.locator('li[aria-current="step"]').getByText("配置 Java").waitFor();
  await page.keyboard.press("Tab");
  assert.ok(await button("配置 Java").evaluate(node => node.matches(":focus")));
  await page.keyboard.press("Enter");
  await button("查找适用的官方 Java").waitFor();
  await page.keyboard.press("Escape");
  await page.setViewportSize({ width: 320, height: 740 });
  await page.emulateMedia({ colorScheme: "dark" });
  await button("准备核心").click();
  await page.locator("#instance-core-title:focus").waitFor();
  assert.ok(await page.locator(".instance-workspace").evaluate(el => el.scrollWidth <= el.clientWidth + 1));
  await button("返回开服准备").click();
  await page.locator("#instance-prepare-title:focus").waitFor();
  assert.equal(await button("确认 Minecraft EULA").count(), 0);
  await button("启动").click();
  const review = page.getByRole("dialog", { name: "启动实例" });
  await review.getByRole("link", { name: "Minecraft 官方协议" }).waitFor();
  assert.ok(await button("确认启动").isDisabled());
  await page.keyboard.press("Escape");
  assert.deepEqual(writes, ["/api/v1/instances"]);
  await page.setViewportSize({ width: 1024, height: 740 });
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
  const preview = page.waitForResponse(r => new URL(r.url()).pathname.endsWith("/client-pack"));
  await button("查看清单").click();
  const { versionId } = await (await preview).json();
  assert.match(versionId, /^[0-9a-f]{64}$/);
  await page.getByRole("region", { name: "玩家客户端" }).getByText(/Minecraft 1\.21\.4 · 原版$/, { exact: false }).waitFor();
  const [download] = await Promise.all([page.waitForEvent("download"), button("下载客户端包").click()]);
  const suggested = "BlockIsle-client-" + versionId.slice(0, 12) + ".mrpack";
  assert.equal(download.suggestedFilename(), suggested);
  assert.equal(await download.failure(), null);
  const [chooser] = await Promise.all([page.waitForEvent("filechooser"), button("比较旧客户端包").click()]);
  await chooser.setFiles({ name: suggested, mimeType: "application/zip", buffer: readFileSync(await download.path()) });
  await page.getByText("清单一致，无需因本次比较换包").waitFor();
  await button("关闭比较").click();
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
  await page.getByText(/当前会话为只读/).waitFor();
  assert.equal(await button("配置 Java").count(), 0);
  assert.equal(await button("准备核心").count(), 0);
  assert.ok(await button("启动").isDisabled());
  assert.ok(await button("新建实例").isDisabled());
  assert.deepEqual(pageErrors, []);
  assert.equal(await page.getByRole("region", { name: "玩家客户端" }).count(), 0);
  assert.equal(requests, 2);
  console.log("BlockIsle gzip parity, first launch gates, keyboard navigation, authenticated queue, client pack round-trip comparison and simulated read-only UI passed.");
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
