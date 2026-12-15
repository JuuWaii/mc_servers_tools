// Built frontend in a private Chrome profile against an isolated HTTP/SQLite fixture.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";

import { SessionStore } from "../../backend/auth/sessions.js";
import { openDatabase } from "../../backend/db/database.js";
import { AuditRepository, InstanceRepository } from "../../backend/db/repositories.js";
import { InstanceService } from "../../backend/runtime/instance-service.js";
import { LogBuffer } from "../../backend/runtime/log-buffer.js";
import { OperationService } from "../../backend/runtime/operations.js";
import { createApp } from "../../backend/server/app.js";
import { EventBus } from "../../backend/server/events.js";

const chromeBinary = process.env.MC001_TEST_CHROME ?? "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const dist = fileURLToPath(new URL("../../frontend/dist/index.html", import.meta.url));
assert.ok(existsSync(dist), "build frontend before running this check");
assert.ok(existsSync(chromeBinary), "Chrome binary required");

async function until(check, description, ms = 12000) {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (await check()) return;
    await delay(80);
  }
  throw new Error(`Timed out: ${description}`);
}

const temp = mkdtempSync(join(tmpdir(), "mc001-instance-navigation-"));
const profile = join(temp, "chrome");
const db = openDatabase(join(temp, "fixture.sqlite"), fileURLToPath(new URL("../../backend/db/migrations", import.meta.url)));
const bus = new EventBus();
const instances = new InstanceRepository(db);
const audit = new AuditRepository(db);
const instanceService = new InstanceService({ instances, audit, bus, dataDir: temp });
const operations = new OperationService({ db, bus, audit });
const a = instanceService.create({ name: "Navigation A", core: "vanilla", mcVersion: "1.21.4", port: 35601 });
const b = instanceService.create({ name: "Navigation B", core: "paper", mcVersion: "1.21.4", port: 35602 });
// Only A is running. The stopped peer must expose historical logs without
// requesting or showing a live roster.
instances.setState(a.id, "running", null, Date.now());
const sent = [];
const rosterRequests = [];
const firstTask = operations.create({ kind: "components.install", instanceId: a.id });
const runningTask = operations.create({ kind: "runtime.provision", instanceId: a.id });
db.prepare("UPDATE operation SET state='running', progress_json=? WHERE id=?").run(
  JSON.stringify({ phase: "download", bytes: 1048576, total: 4194304 }), runningTask.id,
);
const terminal = db.prepare("UPDATE operation SET state='succeeded', progress_json=?, created_at_ms=updated_at_ms-? WHERE id=?");
const backup = operations.create({ kind: "storage.snapshot.create", instanceId: a.id });
terminal.run(JSON.stringify({ phase: "hash", done: 12, total: 12 }), 4500, backup.id);
const clone = operations.create({ kind: "instance.clone", instanceId: a.id });
terminal.run(JSON.stringify({ phase: "verify", done: 20, total: 20 }), 66000, clone.id);
const peerTask = operations.create({ kind: "storage.restore", instanceId: b.id });
db.prepare("UPDATE operation SET state='failed',error_json=? WHERE id=?").run(JSON.stringify({ code: "FIXTURE_CHECKSUM" }), firstTask.id);
const logs = new Map([[a.id, new LogBuffer({ capacity: 300 })], [b.id, new LogBuffer()]]);
for (let seq = 1; seq <= 380; seq++) logs.get(a.id).append("stdout", seq === 129 ? "A historical marker" : `A line ${seq}`);
logs.get(b.id).append("stdout", "PEER_ONLY_LOG");

const token = randomBytes(32).toString("hex");
const processManager = {
  restart: () => assert.fail("A blocked startup check must never submit a restart"),
  logBuffer: id => logs.get(id),
  playerRoster: id => {
    rosterRequests.push(id);
    return { sampledAtMs: Date.now(), online: 1, max: 4, players: [id === a.id ? "Alice" : "Bob"], reason: null };
  },
  writeConsole(id, command) { sent.push({ id, command }); return { accepted: true }; },
  portStatus: () => ({ listener: "free", listenPort: null, configuredPort: 35601 }),
};
const { server } = createApp({
  bus, tokenStore: new SessionStore({ db, staticToken: token }),
  config: { host: "127.0.0.1", port: 0, version: "fixture", limits: {
    maxBodyBytes: 16384, eventBufferSize: 100, heartbeatMs: 60000, sseMaxPerSession: 5, sseMaxGlobal: 10, sseMaxPending: 30,
  } },
  services: { instances, instanceService, operations, processManager, migrationService: { list: () => [] } },
  logger: { error() {} },
});

const stopped = child => !child || child.exitCode !== null || child.signalCode !== null;
let chrome, socket;
try {
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  chrome = spawn(chromeBinary, [
    "--headless=new", "--remote-debugging-port=0", `--user-data-dir=${profile}`, "--no-first-run",
    "--disable-background-networking", "--disable-component-update", "--disable-sync",
    "--no-proxy-server", "--host-resolver-rules=MAP * 127.0.0.1, EXCLUDE localhost", "about:blank",
  ], { stdio: "ignore" });
  let chromeError;
  chrome.on("error", error => { chromeError = error; });
  let port;
  await until(() => {
    if (chromeError) throw chromeError;
    if (stopped(chrome)) throw new Error("Chrome exited before its browser test");
    try { port = Number(readFileSync(join(profile, "DevToolsActivePort"), "utf8").split("\n")[0]); }
    catch (error) { if (error.code !== "ENOENT") throw error; }
    return port;
  }, "private Chrome DevTools");
  const { Browser: browser } = await (await fetch(`http://127.0.0.1:${port}/json/version`)).json();
  const targets = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
  socket = new WebSocket(targets.find(target => target.type === "page").webSocketDebuggerUrl);
  await once(socket, "open");
  let nextId = 0;
  const pending = new Map();
  socket.addEventListener("message", event => {
    const response = JSON.parse(event.data);
    const resolve = pending.get(response.id);
    if (resolve) { pending.delete(response.id); resolve(response); }
  });
  function send(method, params = {}) {
    const id = ++nextId;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { pending.delete(id); reject(new Error(`CDP timeout: ${method}`)); }, 6000);
      pending.set(id, response => {
        clearTimeout(timer);
        if (response.error) reject(new Error(response.error.message)); else resolve(response.result);
      });
      socket.send(JSON.stringify({ id, method, params }));
    });
  }
  async function evaluate(expression) {
    const response = await send("Runtime.evaluate", { expression, returnByValue: true, userGesture: true });
    if (response.exceptionDetails) throw new Error(response.exceptionDetails.text);
    return response.result.value;
  }
  const q = JSON.stringify;
  const text = label => evaluate(`document.body.innerText.includes(${q(label)})`);
  const focused = id => evaluate(`document.activeElement?.id === ${q(id)}`);
  const click = label => evaluate(`(() => {
    const button = [...document.querySelectorAll("button")].find(el => el.textContent.trim() === ${q(label)} && !el.disabled);
    button?.click(); return !!button;
  })()`);
  const fill = (selector, value) => evaluate(`(() => {
    const input = document.querySelector(${q(selector)});
    if (!input) return false;
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(input, ${q(value)});
    input.dispatchEvent(new Event("input", { bubbles: true }));
    return true;
  })()`);
  async function key(key, windowsVirtualKeyCode) {
    const event = { key, code: key, windowsVirtualKeyCode };
    const text = key === "Enter" ? "\r" : undefined;
    await send("Input.dispatchKeyEvent", { ...event, type: "keyDown", text, unmodifiedText: text });
    await send("Input.dispatchKeyEvent", { ...event, type: "keyUp" });
  }
  const headerLayouts = [];
  async function checkHeader(width, mobile) {
    await send("Emulation.setDeviceMetricsOverride", { mobile, width, height: mobile ? 720 : 800, deviceScaleFactor: 1 });
    await until(() => evaluate(`document.documentElement.clientWidth === ${width}`), "header viewport");
    await until(() => text("重新检查启动条件"), "startup warning");
    const layout = await evaluate(`(() => {
      const header = document.querySelector(".instance-header");
      const title = header.querySelector("h1");
      const facts = header.querySelector(".instance-header__facts");
      const status = header.querySelector(".instance-header__title-row .pill");
      const button = label => [...header.querySelectorAll("button")].find(el => el.textContent.trim() === label);
      const warning = button("重新检查启动条件").closest(".banner");
      const actions = header.querySelector(".instance-header__actions");
      const port = [...facts.children].find(el => el.textContent.trim() === "端口 35601");
      const box = el => {
        const { left, right, top, bottom, width, height } = el.getBoundingClientRect();
        return { left, right, top, bottom, width, height };
      };
      const fits = el => {
        const { left, right } = el.getBoundingClientRect();
        return left >= 0 && right <= innerWidth + 1 && el.scrollWidth <= el.clientWidth + 1;
      };
      return { header: box(header), title: box(title), lineHeight: parseFloat(getComputedStyle(title).lineHeight),
        facts: box(facts), port: box(port), status: box(status), warning: box(warning), actions: box(actions),
        stop: box(button("停止")), restart: box(button("重启")),
        stopEnabled: !button("停止").disabled,
        fits: [header, title, status, facts, port, warning, ...header.querySelectorAll("button")].every(fits),
      };
    })()`);
    assert.ok(layout.title.height <= layout.lineHeight + 1, `instance name wraps at ${width}: ${JSON.stringify(layout)}`);
    assert.ok(Math.abs(layout.title.top - layout.status.top) < layout.lineHeight / 2, `status split from the title at ${width}`);
    assert.ok(layout.port.height < 24, `port wraps at ${width}`);
    assert.ok(layout.warning.top >= Math.max(layout.facts.bottom, layout.actions.bottom) - 1, `warning overlaps the header row at ${width}: ${JSON.stringify(layout)}`);
    assert.ok(Math.abs(layout.warning.width - layout.header.width) < 2, `warning must span the header at ${width}`);
    assert.ok(layout.stopEnabled && layout.fits, `header controls do not fit at ${width}: ${JSON.stringify(layout)}`);
    assert.ok(Math.abs(layout.stop.top - layout.restart.top) < 2, `runtime controls split at ${width}`);
    headerLayouts.push({ width, titleWidth: layout.title.width, portWidth: layout.port.width, warningWidth: layout.warning.width });
  }
  await send("Page.navigate", { url: `${base}/app/#/instance/${a.id}/overview` });
  await until(async () => await fill('input[placeholder="粘贴 runtime/session-token 文件内容"]', token) ||
    (await click("会话令牌"), false), "fixture login");
  await until(() => click("使用此令牌"), "authenticate");
  await until(() => text(a.name), "overview");
  await until(() => click("查看玩家"), "open players from overview");
  await until(() => focused("online-players-title"), "players heading focus");
  await until(() => text("Alice"), "current roster");
  assert.equal(await text("Bob"), false);

  const command = 'input[aria-label="控制台命令"]';
  await until(() => fill(command, "say 你好"), "enter command");
  await evaluate(`document.querySelector('${command}').focus()`);
  await key("Enter", 13);
  await until(() => sent.length === 1 && evaluate(`document.querySelector('${command}').value === ""`), "submit once");
  assert.deepEqual(sent, [{ id: a.id, command: "say 你好" }]);
  await key("ArrowUp", 38);
  await until(() => evaluate(`document.querySelector('${command}').value === "say 你好"`), "recall last command");
  await key("ArrowDown", 40);
  await fill(command, "kick Al");
  await key("Tab", 9);
  await until(() => evaluate(`document.querySelector('${command}').value === "kick Alice "`), "complete current player");
  await key("Enter", 13);
  await until(() => text("确认执行命令"), "confirm sensitive command");
  await key("Escape", 27);
  assert.equal(sent.length, 1);
  await until(() => evaluate('document.querySelector(".logline:last-child .logline__seq")?.textContent === "380"'), "visible tail");
  assert.equal(await evaluate('document.querySelectorAll(".logline").length'), 160);
  assert.equal(await text("A historical marker"), false);
  const find = 'input[aria-label="搜索日志正文"]';
  await until(() => fill(find, "HISTORICAL marker"), "search a row outside the visible page");
  await until(() => evaluate('document.querySelector(".logline[aria-current] .logline__seq")?.textContent === "129"'), "select the matching row");
  assert.equal(await evaluate('document.querySelector(".logline mark")?.textContent'), "historical marker");
  assert.equal(await evaluate(`document.querySelector('${command}').value`), "kick Alice ");
  assert.equal(await text("PEER_ONLY_LOG"), false);
  assert.equal(await evaluate('location.hash.toLowerCase().includes("historical")'), false);
  await until(() => click("回到底部"), "release search snapshot");
  await until(() => evaluate(`document.querySelector('${find}').value === ""`), "empty search");
  assert.equal(sent.length, 1);
  await until(() => click("暂停跟随"), "pause tail");
  const line = logs.get(a.id).append("stdout", "new while paused");
  bus.publish("log.line", line, { instanceId: a.id });
  await until(() => text("1 条新日志"), "count paused SSE updates");
  assert.equal(await text("new while paused"), false);
  await until(() => click("回到底部 · 1 条新日志"), "resume tail");
  await until(() => text("new while paused"), "show paused updates");
  await until(() => evaluate('(() => {const log=document.querySelector("[role=log]");return log && log.scrollTop+log.clientHeight>=log.scrollHeight-2})()'), "return to newest line");
  await until(() => click("Alice"), "choose current player");
  await until(() => click("授予 OP"), "review player change");
  await until(() => text("确认玩家操作"), "show target before action");
  await key("Escape", 27);
  assert.equal(sent.length, 1);
  if (process.env.MC001_TERMINAL_SCREENSHOT) {
    await send("Emulation.setDeviceMetricsOverride", { mobile: false, width: 1120, height: 940, deviceScaleFactor: 1 });
    await evaluate('document.querySelector(".console__input")?.scrollIntoView({block:"nearest"})');
    const { data } = await send("Page.captureScreenshot", { format: "png" });
    writeFileSync(process.env.MC001_TERMINAL_SCREENSHOT, Buffer.from(data, "base64"));
  }
  await until(() => click("查看任务"), "open tasks from players");
  await until(() => evaluate(`(() => {
    const rows = document.querySelectorAll(".instance-task-row");
    return rows.length === 4 && [...rows].every(row => row.querySelector("time[datetime]") &&
       row.querySelector(".instance-task-row__object").textContent === "Navigation A") &&
       [...rows].some(row => row.textContent.includes("FIXTURE_CHECKSUM")) &&
       [...rows].some(row => row.textContent.includes("1.0 MiB / 4.0 MiB"));
  })()`), "message rows show instance, timestamp, error and byte progress");
  const summaries = await evaluate(`[...document.querySelectorAll(".instance-task-row__summary")].map(row => row.textContent)`);
  assert.ok(summaries.some(summary => summary.includes("备份已创建") && summary.includes("4 秒")), JSON.stringify(summaries));
  assert.ok(summaries.some(summary => summary.includes("副本已创建") && summary.includes("1 分 6 秒")), JSON.stringify(summaries));
  assert.ok(summaries.every(summary => !/hash|校验|12 \/ 12|20 \/ 20/.test(summary) || summary.includes("FIXTURE_CHECKSUM")));
  await checkHeader(1024, false);
  await checkHeader(1280, false);
  if (process.env.MC001_TASKS_DESKTOP_SCREENSHOT) {
    const { data } = await send("Page.captureScreenshot", { format: "png" });
    writeFileSync(process.env.MC001_TASKS_DESKTOP_SCREENSHOT, Buffer.from(data, "base64"));
  }
  await until(() => click("创建备份"), "open successful backup detail");
  await until(() => focused("instance-task-detail-title"), "focus backup detail");
  const backupDetails = await evaluate('document.querySelector("#instance-task-detail").innerText');
  assert.match(backupDetails, /备份已创建/);
  assert.match(backupDetails, /4 秒/);
  assert.doesNotMatch(backupDetails, /hash|12 \/ 12|阶段|进度/);
  if (process.env.MC001_TASK_DETAIL_SCREENSHOT) {
    const { data } = await send("Page.captureScreenshot", { format: "png" });
    writeFileSync(process.env.MC001_TASK_DETAIL_SCREENSHOT, Buffer.from(data, "base64"));
  }
  await until(() => click("关闭详情"), "return from backup detail");
  const filter = value => evaluate(`(() => {
    const select = document.querySelector("#panel-tasks select");
    select.value = ${q(value)};
    select.dispatchEvent(new Event("change", { bubbles: true }));
    return true;
  })()`);
  await filter("failed");
  await until(() => evaluate('document.querySelectorAll(".instance-task-row").length === 1'), "failed tasks filter");
  await filter("");
  await until(() => evaluate('document.querySelectorAll(".instance-task-row").length === 4'), "restored all tasks filter");
  await until(() => click("安装组件"), "open first instance task");
  await until(() => focused("instance-task-detail-title"), "task heading focus");
  assert.ok(await text("FIXTURE_CHECKSUM"));
  assert.equal(await text("恢复备份"), false);
  assert.ok(await text("检查组件"));
  assert.ok(await evaluate(`location.hash.endsWith(${q(firstTask.id)})`));
  await evaluate(`location.hash = ${q(`#/instance/${a.id}/tasks/${peerTask.id}`)}`);
  await until(() => evaluate('Boolean(document.querySelector("#panel-tasks [role=alert]"))'), "reject peer task deep link");
  assert.equal(await text("恢复备份"), false);
  await evaluate(`location.hash = ${q(`#/instance/${a.id}/tasks/${firstTask.id}`)}`);
  await until(() => text("FIXTURE_CHECKSUM"), "return to exact task");

  await until(() => click("查看本实例日志"), "open logs from task");
  await until(() => focused("instance-logs-title"), "logs heading focus");
  await until(() => fill('form[aria-label="定位日志行"] input', "129"), "enter older sequence");
  assert.ok(await click("跳转到行"));
  await until(() => evaluate('document.activeElement?.getAttribute("aria-current") === "location"'), "focus old server log line");
  assert.ok(await text("A historical marker"));
  assert.equal(await text("PEER_ONLY_LOG"), false);
  await until(() => click("返回实时日志"), "return to live logs");
  await until(() => focused("instance-logs-title"), "live console focus");
  await until(() => click("返回任务详情"), "return to the same task");
  await until(() => text("FIXTURE_CHECKSUM"), "original task restored");
  await evaluate(`location.hash = ${q(`#/instance/${a.id}/console/logs/3`)}`);
  await until(() => text("当前日志缓冲没有第 3 行。"), "expired line status");

  await checkHeader(360, true);
  await checkHeader(375, true);
  const tabLayout = await evaluate(`[...document.querySelectorAll("[role=tab]")].map(e => {
    const { left, right, top } = e.getBoundingClientRect(); return { left, right, top };
  })`);
  assert.ok(tabLayout.every(({ left, right }) => left >= 0 && right <= 376), JSON.stringify(tabLayout));
  assert.ok(new Set(tabLayout.map(tab => tab.top)).size > 1, JSON.stringify(tabLayout));
  await evaluate('document.getElementById("tab-console").focus()');
  await key("End", 35);
  await until(() => evaluate('document.activeElement.id === "tab-tasks" && document.activeElement.getAttribute("aria-selected") === "true"'), "End selects last enabled tab");
  await until(() => evaluate(`[...document.querySelectorAll(".instance-task-row")].length === 4 &&
    [...document.querySelectorAll(".instance-task-row")].every(row =>
    row.scrollWidth <= row.clientWidth && row.getBoundingClientRect().right <= 375)`), "compact task rows fit a narrow viewport");
  if (process.env.MC001_INSTANCE_HEADER_NARROW_SCREENSHOT) {
    await evaluate('document.querySelector("main").scrollTop = 0');
    const { data } = await send("Page.captureScreenshot", { format: "png" });
    writeFileSync(process.env.MC001_INSTANCE_HEADER_NARROW_SCREENSHOT, Buffer.from(data, "base64"));
  }
  if (process.env.MC001_TASKS_NARROW_SCREENSHOT) {
    await evaluate('document.getElementById("instance-task-list-title").scrollIntoView({ block: "start" })');
    const { data } = await send("Page.captureScreenshot", { format: "png" });
    writeFileSync(process.env.MC001_TASKS_NARROW_SCREENSHOT, Buffer.from(data, "base64"));
  }
  await evaluate(`[...document.querySelectorAll(".instance-task-row button")]
    .find(el => el.textContent.trim() === "安装组件").focus()`);
  await key("Enter", 13);
  await until(() => focused("instance-task-detail-title"), "open narrow detail by keyboard");
  if (process.env.MC001_NAVIGATION_SCREENSHOT) {
    const { data } = await send("Page.captureScreenshot", { format: "png" });
    writeFileSync(process.env.MC001_NAVIGATION_SCREENSHOT, Buffer.from(data, "base64"));
  }
  await until(() => click("关闭详情"), "close detail");
  await until(() => focused("instance-task-list-title"), "return to task list focus");
  await evaluate('document.getElementById("tab-tasks").focus()');
  await key("ArrowRight", 39);
  await until(() => evaluate('document.activeElement.id === "tab-overview" && document.activeElement.getAttribute("aria-selected") === "true"'), "right arrow wraps to overview");
  await until(() => evaluate('document.getElementById("instance-core-title")?.focus() || document.activeElement?.id === "instance-core-title"'), "core summary keyboard focus");
  await key("Enter", 13);
  await until(() => evaluate('document.getElementById("instance-core-title")?.closest("details")?.open'), "open core by keyboard");
  // The overview exposes core preparation for a stopped server. Keep testing that
  // existing web entry after using a running fixture for the header measurements.
  instances.setState(a.id, "stopped", null, Date.now());
  await until(() => click("刷新"), "refresh stopped fixture");
  await until(() => text("开服准备"), "stopped overview");
  await until(() => click("准备核心"), "jump to core section");
  await until(() => focused("instance-core-title"), "core heading focus");
  await evaluate(`location.hash = ${q(`#/instance/${b.id}/overview`)}`);
  await until(() => evaluate('document.querySelector("#instance-title")?.textContent === "Navigation B"'), "stopped peer overview");
  await evaluate('document.getElementById("tab-overview").focus()');
  await key("ArrowRight", 39);
  await until(() => text("开服后可查看玩家和发送命令"), "stopped peer player empty state");
  await until(() => text("PEER_ONLY_LOG"), "peer history");
  assert.equal(await text("A historical marker"), false);
  assert.equal(await text("Alice"), false);
  assert.equal(rosterRequests.includes(b.id), false);
  assert.equal(await evaluate(`!!document.querySelector('${command}')`), false);
  await evaluate(`location.hash = ${q(`#/instance/${b.id}/tasks`)}`);
  await until(() => text("恢复备份"), "switch to peer instance task history");
  assert.equal(await text("FIXTURE_CHECKSUM"), false);
  console.log(JSON.stringify({ browser, viewport: 375, headerLayouts, crossInstanceTasksDenied: true, oldLogLocated: true, keyboardTabs: "End/ArrowRight", commands: true, pauseResume: true, stoppedPeer: true, messageRows: true, terminalReceipts: true, taskStateFilter: true, narrowDetailKeyboard: true }));
} finally {
  socket?.close();
  try {
    if (!stopped(chrome)) {
      chrome.kill("SIGTERM");
      try { await until(() => stopped(chrome), "owned Chrome exit", 5000); }
      catch {
        if (!stopped(chrome)) chrome.kill("SIGKILL");
        await until(() => stopped(chrome), "forced owned Chrome exit", 3000);
      }
    }
  } finally {
    if (server.listening) await new Promise(resolve => { server.close(resolve); server.closeAllConnections(); });
    db.close();
    rmSync(temp, { recursive: true, force: true });
  }
}
