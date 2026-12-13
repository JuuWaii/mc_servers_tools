// Requires a build with the watch backend and frontend. All data is disposable.
// node tests/ui/watch.mjs PLAYWRIGHT_PROJECT [BUILT_TREE] [PRIVATE_SCREENSHOTS]
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";

const { chromium } = createRequire(resolve(process.argv[2], "package.json"))("playwright-core");
const root = process.argv[3] ? resolve(process.argv[3]) : fileURLToPath(new URL("../../", import.meta.url));
const screenshots = process.argv[4];
if (screenshots) mkdirSync(screenshots, { recursive: true, mode: 0o700 });
assert.ok(existsSync(join(root, "frontend/dist/index.html")));
const data = mkdtempSync(join(tmpdir(), "blockisle-watch-"));
const owner = randomBytes(32).toString("hex");
const daemon = spawn(process.execPath, [join(root, "backend/server/main.js")], {
  cwd: data, stdio: "ignore",
  env: { PATH: process.env.PATH, HOME: data, MC001_PORT: "0", MC001_DATA_DIR: data, MC001_TOKEN: owner },
});
const stopped = once(daemon, "exit");
let browser, stage = "startup";
try {
  const manifest = join(data, "daemon.json");
  for (let i = 0; i < 150 && daemon.exitCode == null && !existsSync(manifest); ++i) await delay(80);
  const { port, pid } = JSON.parse(readFileSync(manifest, "utf8"));
  assert.equal(pid, daemon.pid);
  const origin = "http://127.0.0.1:" + port;
  const watch = origin + "/app/#watch";
  const api = origin + "/api/v1/watch/";
  stage = "create local fixtures";
  for (const name of ["白桦岛", "晚风镇", "私人服"]) {
    const result = await fetch(origin + "/api/v1/instances", {
      method: "POST", headers: { Authorization: "Bearer " + owner, Origin: origin, "Content-Type": "application/json" },
      body: JSON.stringify({ name, core: "vanilla", mcVersion: "1.21.4" }),
    });
    assert.equal(result.status, 201);
  }
  browser = await chromium.launch({
    executablePath: process.env.MC001_TEST_CHROME ?? "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    args: ["--disable-sync", "--disable-background-networking", "--no-first-run"],
  });
  const admin = await browser.newPage({ locale: "zh-CN", viewport: { width: 1240, height: 850 } });
  const guest = await browser.newPage({ locale: "zh-CN", viewport: { width: 360, height: 780 }, colorScheme: "dark" });
  let errors = 0, other = 0, statuses = 0;
  for (const page of [admin, guest]) {
    page.setDefaultTimeout(7500);
    page.on("pageerror", () => errors++);
  }
  // No interception. A console client or desktop bearer-injecting wrapper
  // would fail immediately. The real service also rejects a bearer at redeem.
  await guest.addInitScript(() => { window.fetch = () => { throw new Error("guest used window.fetch"); }; });
  guest.context().on("request", request => {
    const url = new URL(request.url());
    if (url.href === api + "status") statuses++;
    else if (url.href !== api + "redeem" &&
      (url.origin !== origin || !url.pathname.startsWith("/app/") || /\/App-/.test(url.pathname))) other++;
  });
  const button = (root, name) => root.getByRole("button", { name, exact: true });
  const manage = admin.locator(".watch-settings");
  stage = "sign in, issue and display grouped code";
  await admin.goto(origin + "/app/#/settings");
  await button(admin, "会话令牌").click();
  await admin.getByLabel("会话令牌", { exact: true }).fill(owner);
  await admin.keyboard.press("Enter");
  await manage.locator("summary").focus();
  await admin.keyboard.press("Enter");
  await manage.getByRole("checkbox", { name: "白桦岛" }).check();
  await manage.getByRole("checkbox", { name: "晚风镇" }).check();
  await manage.getByRole("combobox").selectOption("60");
  await button(manage, "生成邀请码").click();
  await manage.getByText("待兑换", { exact: true }).waitFor();
  const code = await manage.locator(".watch-issued strong").innerText();
  assert.ok(/^[0-9A-F]{4}( [0-9A-F]{4}){3}$/.test(code));
  assert.ok(await manage.getByText(watch, { exact: true }).isVisible());
  stage = "direct guest visit and single-use redemption";
  await guest.goto(watch);
  const input = guest.getByLabel("一次性邀请码");
  await input.waitFor();
  assert.equal(other + statuses, 0);
  const enter = async () => {
    await input.fill(code.toLowerCase().replaceAll(" ", "-"));
    await guest.keyboard.press("Enter");
  };
  await enter();
  await guest.getByRole("heading", { name: "白桦岛" }).waitFor();
  await guest.getByRole("heading", { name: "晚风镇" }).waitFor();
  assert.equal(await guest.getByText("私人服").count(), 0);
  assert.equal(await guest.locator(".watch-server").count(), 2);
  assert.equal(await guest.locator(".watch-server dd").filter({ hasText: "—" }).count(), 4);
  assert.equal(await guest.getByText("TPS", { exact: true }).count(), 0);
  assert.equal(statuses, 1);
  assert.ok(guest.url() === watch);
  assert.ok(await guest.evaluate(() => !localStorage.length && !sessionStorage.length));
  const capture = async (page, name) => {
    assert.ok(await page.evaluate(() => [...document.querySelectorAll(".watch,.watch-server,.watch-manage")].every(
      node => node.scrollWidth <= node.clientWidth + 1)));
    if (screenshots) await page.screenshot({ path: join(screenshots, name + ".png"), mask: [page.locator(".watch-issued strong")] });
  };
  await capture(guest, "guest-360");
  await guest.setViewportSize({ width: 1030, height: 700 });
  await guest.emulateMedia({ colorScheme: "light" });
  await capture(guest, "guest-wide");
  stage = "admin observes redemption and revokes";
  await button(manage, "刷新邀请").click();
  await manage.getByText("查看中", { exact: true }).waitFor();
  await manage.locator(".watch-issued").waitFor({ state: "detached" });
  await manage.scrollIntoViewIfNeeded();
  await capture(admin, "admin-active");
  const denied = guest.waitForResponse(r => r.url() === api + "status" && r.status() === 401, { timeout: 15000 });
  await manage.getByRole("button", { name: /^撤销/ }).click();
  await manage.getByText("没有待兑换或正在使用的邀请。").waitFor();
  await denied;
  await guest.getByText(/查看权限已失效/).waitFor();
  assert.equal(await guest.locator(".watch-server").count(), 0);
  await capture(guest, "guest-revoked");
  stage = "deny replay, no console calls";
  await enter();
  await guest.getByText(/邀请码无效/).waitFor();
  assert.equal(other + errors, 0);
  console.log("Watch passed: scoped issuance, keyboard redemption, null metrics, dark/light, automatic revocation, replay denied, isolated guest.");
} catch {
  // Never report Playwright call details, which can include form input.
  console.error("Watch smoke failed during " + stage);
  process.exitCode = 1;
} finally {
  await browser?.close();
  if (daemon.exitCode == null) daemon.kill("SIGTERM");
  const exit = await Promise.race([stopped, delay(22000, null, { ref: false })]);
  assert.equal(exit?.[0], 0, "isolated daemon did not stop cleanly");
  rmSync(data, { recursive: true, force: true });
}
