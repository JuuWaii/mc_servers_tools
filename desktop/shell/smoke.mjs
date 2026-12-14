// Safe shell smoke harness: builds nothing; copies .app to temp, verifies it runs WITHOUT repo/cwd,
// then lock, attach, and native shutdown. Cleans only own temp dirs after verifying daemon exited.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn, execFileSync } from "node:child_process";
import http from "node:http";
import { setTimeout as sleep } from "node:timers/promises";
import { createHash } from "node:crypto";

const [appArg, evidenceArg] = process.argv.slice(2);
const fail = (msg) => { console.error(`SMOKE_FAIL: ${msg}`); try { writeEvidence(); } catch {} process.exit(1); };
const appReal = fs.realpathSync(path.resolve(appArg || ""));
const evidence = evidenceArg ? path.resolve(evidenceArg) : null;
const logs = [];
const log = (line) => { logs.push(line); console.log(line); };
const writeEvidence = () => { if (evidence) fs.writeFileSync(evidence, logs.join("\n") + "\n"); };
process.on("exit", () => { try { writeEvidence(); } catch {} });
const safeRemove = (dir, prefix) => {
  try {
    const real = fs.realpathSync(dir);
    const root = fs.realpathSync(os.tmpdir());
    if (!real.startsWith(root + path.sep) || !path.basename(real).startsWith(prefix)) throw new Error(`refuse remove ${real}`);
    fs.rmSync(real, { recursive: true, force: true });
  } catch (error) { log(`WARN cleanup skipped: ${error.message}`); }
};
const run = (bin, dataDir, extraEnv = {}, timeoutMs = 90000) => new Promise((resolve) => {
  const child = spawn(bin, [], {
    cwd: os.tmpdir(),
    env: { PATH: "/usr/bin:/bin", HOME: process.env.HOME, MC001_SHELL_SMOKE: "1", MC001_DATA_DIR: dataDir, ...extraEnv },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let out = ""; let err = "";
  child.stdout.on("data", (c) => { out += c; });
  child.stderr.on("data", (c) => { err += c; });
  const timer = setTimeout(() => { child.kill("SIGKILL"); }, timeoutMs);
  child.on("exit", (code) => { clearTimeout(timer); resolve({ code, out, err }); });
});
const stages = (out) => out.split("\n").filter(Boolean).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
const waitForOutput = async (readOut, predicate, timeoutMs = 20000) => {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (predicate(readOut())) return true;
    await sleep(200);
  }
  return false;
};
const stopChild = async (child, timeoutMs = 5000) => {
  if (!child || child.exitCode !== null) return true;
  const pid = child.pid;
  const alive = () => { try { process.kill(pid, 0); return true; } catch { return false; } };
  try { child.kill("SIGTERM"); } catch {}
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (child.exitCode !== null || !alive()) return true;
    await sleep(100);
  }
  try { child.kill("SIGKILL"); } catch {}
  await sleep(700);
  return child.exitCode !== null || !alive();
};

const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "mc001-appcheck-"));
const copyApp = path.join(tempRoot, "BlockIsle.app");
fs.cpSync(appReal, copyApp, { recursive: true, preserveTimestamps: true });
const bin = path.join(copyApp, "Contents/MacOS/mc001-shell");
if (!fs.existsSync(bin)) fail("copied app missing binary");
if (!fs.existsSync(path.join(copyApp, "Contents/Resources/backend/server/main.js"))) fail("app missing bundled backend");
if (!fs.existsSync(path.join(copyApp, "Contents/Resources/frontend/dist/index.html"))) fail("app missing bundled web dist");

// A) standalone smoke from copied app (no MC001_BACKEND_DIR / MC001_NODE_BIN / repo cwd)
const dataA = fs.mkdtempSync(path.join(os.tmpdir(), "mc001-smoke-data-"));
const a = await run(bin, dataA);
const sa = stages(a.out);
log(JSON.stringify({ stage: "standalone-smoke", exit: a.code, stages: sa.map((s) => s.stage) }));
if (a.code !== 0) fail(`standalone smoke exit ${a.code}: ${a.err.slice(-300)}`);
const spawnStage = sa.find((s) => s.stage === "daemon-spawn" && s.ok);
if (!spawnStage || !spawnStage.node.startsWith(copyApp + path.sep)) fail("shell did not use bundled Node inside copied app");
if (!sa.some((s) => s.stage === "daemon-health" && s.ok)) fail("health nonce check failed");
if (!sa.some((s) => s.stage === "smoke-check" && String(s.title || "").includes("BlockIsle"))) fail("webview did not load");
if (!sa.some((s) => s.stage === "smoke-check" && s.eulaBridge === true)) fail("native EULA bridge not installed in WebView");
log(JSON.stringify({ stage: "desktop-eula-bridge", registered: true }));
safeRemove(dataA, "mc001-smoke-data-");

// Start directly in a verified native dashboard and return through a new
// health/owner check. This uses its own data directory and no saved preference.
const dataGlance = fs.mkdtempSync(path.join(os.tmpdir(), "blockisle-glance-data-"));
const glance = await run(bin, dataGlance, { MC001_SHELL_SMOKE_GLANCE: "1" });
const ga = stages(glance.out);
const names = ga.map(s => s.stage);
const started = names.indexOf("glance-opened");
const confirmed = names.indexOf("glance-confirmed");
const menuReady = names.indexOf("status-menu-confirmed");
const loaded = names.indexOf("webview-load");
const returned = names.indexOf("glance-returned");
if (glance.code !== 0 || started < 0 || confirmed <= started || !ga[confirmed].appKitOnly ||
    menuReady <= confirmed || !ga[menuReady].cleared || !ga[menuReady].downloads || loaded <= menuReady || returned <= loaded || !ga.some(s => s.stage === "smoke-check" && s.eulaBridge === true)) {
  fail("native glance and return to authenticated console failed: " + names.join(" "));
}
log(JSON.stringify({ stage: "desktop-glance", nativeOnly: true, statusMenuCleared: true, transferSnapshot: true, returned: true }));
safeRemove(dataGlance, "blockisle-glance-data-");

const menuData = fs.mkdtempSync(path.join(os.tmpdir(), "blockisle-no-window-"));
const menuResult = await run(bin, menuData, { MC001_SHELL_SMOKE_START_IN_MENU: "1" });
const menuEvents = stages(menuResult.out);
const index = label => menuEvents.findIndex(row => row.stage === label);
if (menuResult.code !== 0 || index("menu-only-ready") < 0 || !menuEvents[index("menu-only-ready")].windowless ||
    index("menu-only-read") <= index("menu-only-ready") || index("webview-load") <= index("menu-only-read") ||
    index("menu-only-returned") <= index("webview-load") || index("glance-opened") >= 0 ||
    menuEvents.filter(e => e.stage === "daemon-spawn" && e.ok).length !== 1 ||
    !menuEvents.some(e => e.stage === "smoke-check" && e.eulaBridge === true)) {
  fail("menu-only startup failed: " + menuEvents.map(row => row.stage).join(" "));
}
log(JSON.stringify({ stage: "desktop-menu-start", windowless: true, authenticated: true }));
safeRemove(menuData, "blockisle-no-window-");

const foldData = fs.mkdtempSync(path.join(os.tmpdir(), "blockisle-fold-"));
const foldResult = await run(bin, foldData, { MC001_SHELL_SMOKE_FOLD: "1" });
const fold = stages(foldResult.out);
const folded = fold.findIndex(row => row.stage === "menu-folded");
const released = fold.findIndex(row => row.stage === "menu-fold-confirmed" && row.released);
const restored = fold.findIndex(row => row.stage === "menu-only-returned");
const authenticated = row => row.stage === "smoke-check" && row.eulaBridge === true;
if (foldResult.code !== 0 || folded < 0 || released <= folded || restored <= released ||
    !fold.slice(0, folded).some(authenticated) || !fold.slice(restored).some(authenticated) ||
    fold.filter(row => row.stage === "daemon-spawn" && row.ok).length !== 1 ||
    fold.filter(row => row.stage === "webview-load").length !== 2) {
  fail("fold and reopen failed: " + fold.map(row => row.stage).join(" "));
}
log(JSON.stringify({ stage: "desktop-menu-fold", released: true, restored: true }));
safeRemove(foldData, "blockisle-fold-");

// A2) Only modify our temporary copy. Even a valid environment override must
// not allow a corrupt or symlinked bundled runtime to spawn a daemon.
const bundled = path.join(copyApp, "Contents/Resources/runtime/node");
const expected = fs.readFileSync(bundled + ".sha256", "utf8").trim();
if (spawnStage.nodeSha256 !== expected) fail("unexpected bundled Node digest");
const saved = bundled + ".original";
fs.renameSync(bundled, saved);
for (const kind of ["corrupt", "symlink"]) {
  if (kind === "corrupt") {
    fs.copyFileSync(saved, bundled, fs.constants.COPYFILE_EXCL);
    fs.appendFileSync(bundled, "!");
  } else fs.symlinkSync(saved, bundled);
  const isolated = fs.mkdtempSync(path.join(os.tmpdir(), "mc001-node-check-"));
  const result = await run(bin, isolated, { MC001_NODE_BIN: saved, MC001_NODE_SHA256: expected });
  const events = stages(result.out);
  if (result.code !== 8 || !events.some(s => s.stage === "node-verify" && s.ok === false) ||
      events.some(s => s.stage === "daemon-spawn" && s.ok) || fs.existsSync(path.join(isolated, "daemon.json"))) {
    fail(`bundled node ${kind} was not rejected before launch`);
  }
  log(JSON.stringify({ stage: "node-verify-rejected", kind, exit: result.code }));
  safeRemove(isolated, "mc001-node-check-");
  fs.unlinkSync(bundled);
}
fs.renameSync(saved, bundled);

// B) lock + attach + admin shutdown
const dataB = fs.mkdtempSync(path.join(os.tmpdir(), "mc001-lock-data-"));
// Deliberately seed an old append-only log line with a wrong port. The shell must
// use daemon.json identity (pid/nonce/port) and ignore stale "listening" lines.
fs.mkdirSync(path.join(dataB, "runtime"), { recursive: true });
fs.writeFileSync(path.join(dataB, "runtime", "shell-daemon.log"), "stale listening on http://127.0.0.1:39999\n");
const first = run(bin, dataB, { MC001_SHELL_SMOKE_HOLD_MS: "5000", MC001_SHELL_KEEP_DAEMON: "1", MC001_BACKUPS_ENABLED: "1" });
await sleep(1500);
const second = await run(bin, dataB);
if (second.code !== 7 || !stages(second.out).some((s) => s.stage === "single-instance" && s.ok === false)) fail(`lock test failed exit=${second.code}`);
const firstDone = await first;
if (firstDone.code !== 0) fail(`first shell failed exit ${firstDone.code}`);
const attach = await run(bin, dataB);
if (attach.code !== 0 || !stages(attach.out).some((s) => s.stage === "attach" && s.ok === true)) fail("attach test failed");
const daemon = JSON.parse(fs.readFileSync(path.join(dataB, "daemon.json"), "utf8"));
if (!Number.isInteger(daemon.pid) || !Number.isInteger(daemon.port) || typeof daemon.nonce !== "string") fail("attach daemon.json identity malformed");
if (daemon.port === 39999) fail("attach used stale log port 39999 instead of daemon.json");
const healthB = await fetch(`http://127.0.0.1:${daemon.port}/health`).then((r) => r.json());
if (healthB?.nonce !== daemon.nonce) fail("attach daemon health nonce mismatch");
// Inspect only this smoke's authenticated daemon. Keep ps output private, and
// defer failing this check until the native shutdown below has reclaimed it.
const owned = stages(firstDone.out).find(s => s.stage === "daemon-spawn" && s.ok);
let daemonArgsOk = false;
if (owned?.pid === daemon.pid && owned.node === spawnStage.node &&
    stages(attach.out).some(s => s.stage === "attach" && s.ok && s.pid === owned.pid)) {
  try {
    const args = execFileSync("/bin/ps", ["-ww", "-p", String(daemon.pid), "-o", "command="], {
      encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 3000,
    }).trim();
    const entry = path.resolve(path.dirname(owned.node), "../backend/server/main.js");
    daemonArgsOk = args === `${owned.node} --max-semi-space-size=4 --optimize-for-size ${entry}`;
  } catch { /* Report only the check result. */ }
}
const token = fs.readFileSync(path.join(dataB, "runtime/session-token"), "utf8").trim();
if (firstDone.out.includes(token) || firstDone.out.includes(daemon.nonce)) fail("short smoke leaked token/nonce to stdout");
const api = `http://127.0.0.1:${daemon.port}/api/v1`;
const authHeaders = { Authorization: `Bearer ${token}`, "Content-Type": "application/json" };
for (const route of ["/app", "/app/", "/app/smoke-route"]) {
  const html = await fetch(new URL(route, api), { method: "HEAD" });
  if (html.status !== 200 || !html.headers.get("content-type")?.startsWith("text/html")) fail(`console document missing at ${route}`);
  if (html.headers.get("referrer-policy") !== "same-origin") fail(`incorrect console referrer policy at ${route}`);
}
const apiPolicy = await fetch(`${api}/meta`, { headers: authHeaders });
await apiPolicy.arrayBuffer();
if (apiPolicy.status !== 200 || apiPolicy.headers.get("referrer-policy") !== "no-referrer") fail("incorrect API referrer policy");
log(JSON.stringify({ stage: "console-referrer-policy", ok: true }));

const backupMetaResponse = await fetch(`${api}/meta`, { headers: authHeaders });
if (backupMetaResponse.status !== 200) fail(`backup configuration meta ${backupMetaResponse.status}`);
const backupMeta = await backupMetaResponse.json();
if (backupMeta.capabilities?.backups !== true) fail("explicit backup flag did not reach the desktop-owned daemon");
log(JSON.stringify({ stage: "explicit-backup-config", ok: true }));

// Fail-closed startup eligibility: fresh isolated instance has no consent/core; no MC is started.
const smokeName = `shell-smoke-eligibility-${Date.now().toString(36)}`;
const create = await fetch(`${api}/instances`, { method: "POST", headers: authHeaders, body: JSON.stringify({ name: smokeName, mcVersion: "1.21.4", core: "paper" }) });
if (create.status !== 201) fail(`eligibility fixture instance create ${create.status}`);
const smokeInstance = (await create.json()).instance;
if (fs.readFileSync(path.join(smokeInstance.isolation.rootDir, "eula.txt"), "utf8") !== "eula=false\n") fail("new EULA file was not initialized to false");
const eligibility = await fetch(`${api}/instances/${smokeInstance.id}/startup-eligibility`, { headers: authHeaders });
if (eligibility.status !== 200) fail(`startup-eligibility status ${eligibility.status}`);
const eligibleBody = await eligibility.json();
if (eligibleBody.eligibility !== "blocked") fail(`fresh instance eligibility must be blocked, got ${eligibleBody.eligibility}`);
const checks = Object.fromEntries((eligibleBody.checks || []).map((c) => [c.code, c]));
if (checks.EULA_CONSENT_PRESENT?.ok !== false) fail("eligibility must fail-closed on missing EULA consent");
if (checks.CORE_RECEIPT_PRESENT?.ok !== false) fail("eligibility must fail-closed on missing core receipt");
if (checks.INSTANCE_STOPPED?.ok !== true) fail("fresh instance should be stopped");
log(JSON.stringify({ stage: "startup-eligibility-blocked", eligibility: eligibleBody.eligibility, eula: checks.EULA_CONSENT_PRESENT?.ok, coreReceipt: checks.CORE_RECEIPT_PRESENT?.ok, instanceId: smokeInstance.id }));
// Attach twice to the same disposable, stopped instance. The native shortcuts
// must route after owner verification, without opening a second daemon.
const destinationViews = [];
for (const [flag, shortcut, from] of [
  ["MC001_SHELL_SMOKE_GLANCE", smokeInstance.id, "glance-returned"],
  ["MC001_SHELL_SMOKE_START_IN_MENU", "downloads", "menu-only-returned"],
]) {
  const result = await run(bin, dataB, { [flag]: "1", MC001_SHELL_SMOKE_SHORTCUT: shortcut });
  const entries = stages(result.out);
  if (result.code !== 0 || entries.some(s => s.stage === "daemon-spawn") ||
      !entries.some(s => s.stage === from) || !entries.some(s => s.stage === "island-shortcut" && s.ok) ||
      !entries.some(s => s.stage === "island-destination" && s.ok)) {
    fail("desktop shortcut failed from " + flag + ": " + entries.map(s => s.stage + (s.view ? "/" + s.view : "")).join(" "));
  }
  destinationViews.push(entries.find(s => s.stage === "island-destination").view);
}
const afterOpen = await fetch(`${api}/instances/${smokeInstance.id}`, { headers: authHeaders });
if (!afterOpen.ok || (await afterOpen.json()).instance.state !== "stopped") fail("shortcut affected the instance");
log(JSON.stringify({ stage: "desktop-shortcuts", instance: true, downloads: true, stopped: true, destinationViews }));

const shutdown = await fetch(`${api}/admin/shutdown`, { method: "POST", headers: authHeaders, body: '{"confirm":true}' });
if (shutdown.status !== 403 || (await shutdown.json()).error?.code !== 'DESKTOP_CONTROL_REQUIRED') fail(`HTTP shutdown status ${shutdown.status}`);
const native = await run(bin, dataB, { MC001_SHELL_SMOKE_STOP_AND_QUIT: '1' });
const nativeResult = stages(native.out).find((stage) => stage.stage === 'stop-daemon');
if (native.code !== 0 || !nativeResult?.ok || !nativeResult.report?.daemonExited) fail(`native stop did not verify exit: ${native.out}`);
log(JSON.stringify({ stage: "native-shutdown", httpStatus: 403, daemonExited: true }));
let gone = false;
for (let i = 0; i < 40; i += 1) { try { process.kill(daemon.pid, 0); await sleep(250); } catch { gone = true; break; } }
if (!gone) fail("daemon still alive after shutdown; refusing to remove data dir");
safeRemove(dataB, "mc001-lock-data-");
log(JSON.stringify({ stage: "daemon-v8-arguments", ok: daemonArgsOk }));
if (!daemonArgsOk) fail("unexpected managed Node arguments or process identity");

// C) Live identity but unhealthy: must fail closed and MUST NOT spawn a duplicate daemon.
const dataC = fs.mkdtempSync(path.join(os.tmpdir(), "mc001-attachfail-"));
fs.mkdirSync(path.join(dataC, "runtime"), { mode: 0o700 });
fs.writeFileSync(path.join(dataC, "runtime", "daemon.lock"), JSON.stringify({ pid: process.pid }), { mode: 0o600 });
const fakeHealth = http.createServer((req, res) => {
  res.writeHead(200, { "content-type": "application/json" });
  res.end(JSON.stringify({ ok: true, app: "mc001-backend", version: "fake", nonce: "wrong-nonce" }));
});
await new Promise((r) => fakeHealth.listen(0, "127.0.0.1", r));
const fakePort = fakeHealth.address().port;
const lstart = execFileSync("/bin/ps", ["-p", String(process.pid), "-o", "lstart="], { encoding: "utf8" }).trim();
fs.writeFileSync(path.join(dataC, "daemon.json"), JSON.stringify({ pid: process.pid, port: fakePort, nonce: "expected-nonce", lstart }), { mode: 0o600 });
const attachFail = await run(bin, dataC);
const attachFailStages = stages(attachFail.out);
const spawnedDuplicate = attachFailStages.some((s) => s.stage === "daemon-spawn" && s.ok);
const attachDenied = attachFailStages.some((s) => s.stage === "attach" && s.ok === false);
try { fakeHealth.close(); } catch {}
if (attachFail.code !== 8 || spawnedDuplicate || !attachDenied) fail(`unhealthy live identity did not fail closed: exit=${attachFail.code} spawned=${spawnedDuplicate} denied=${attachDenied}`);
log(JSON.stringify({ stage: "attach-unhealthy-fail-closed", exit: attachFail.code, spawnedDuplicate, attachDenied }));
safeRemove(dataC, "mc001-attachfail-");

// C2) Corrupt daemon.json with a live daemon.lock owner: fail closed, no spawn.
const dataE = fs.mkdtempSync(path.join(os.tmpdir(), "mc001-corrupt-identity-"));
fs.mkdirSync(path.join(dataE, "runtime"), { recursive: true });
fs.writeFileSync(path.join(dataE, "daemon.json"), "{not-json", { mode: 0o600 });
fs.writeFileSync(path.join(dataE, "runtime", "daemon.lock"), JSON.stringify({ pid: process.pid, dataDir: dataE }), { mode: 0o600 });
const corrupt = await run(bin, dataE);
const corruptStages = stages(corrupt.out);
const corruptSpawn = corruptStages.some((s) => s.stage === "daemon-spawn" && s.ok);
const corruptDenied = corruptStages.some((s) => s.stage === "attach" && s.ok === false);
if (corrupt.code !== 8 || corruptSpawn || !corruptDenied) fail(`corrupt identity/lock did not fail closed: exit=${corrupt.code} spawned=${corruptSpawn} denied=${corruptDenied}`);
log(JSON.stringify({ stage: "corrupt-identity-fail-closed", exit: corrupt.code, spawnedDuplicate: corruptSpawn, attachDenied: corruptDenied }));
safeRemove(dataE, "mc001-corrupt-identity-");

// D) Normal app must stay alive >45s, webview must have finished, and a second
// normal launch must re-attach to the same daemon without spawning a duplicate.
const dataD = fs.mkdtempSync(path.join(os.tmpdir(), "mc001-normal-window-"));
// Test the full console regardless of a persisted preference in this macOS user account.
const fullConsole = ["-BlockIsleOpenGlance", "NO", "-BlockIsleOpenMenuOnly", "NO", "-BlockIsleShowStatusItem", "NO"];
const normalEnv = { PATH: "/usr/bin:/bin", HOME: process.env.HOME, MC001_DATA_DIR: dataD };
const normal = spawn(bin, fullConsole, { cwd: os.tmpdir(), env: normalEnv, stdio: ["ignore", "pipe", "pipe"] });
let normalOut = ""; let normalErr = "";
normal.stdout.on("data", (c) => { normalOut += c; }); normal.stderr.on("data", (c) => { normalErr += c; });
let normalDaemon = null; let normalToken = null; let secondNormal = null;
try {
  const deadline = Date.now() + 30000;
  while (Date.now() < deadline) {
    try {
      normalDaemon = JSON.parse(fs.readFileSync(path.join(dataD, "daemon.json"), "utf8"));
      if (normalDaemon.pid && normalDaemon.port) break;
    } catch {}
    await sleep(200);
  }
  if (!normalDaemon?.port) fail(`normal app daemon.json timeout: ${normalOut.slice(-200)} ${normalErr.slice(-200)}`);
  const normalHealth = await fetch(`http://127.0.0.1:${normalDaemon.port}/health`).then((r) => r.json());
  if (normalHealth?.nonce !== normalDaemon.nonce) fail("normal app daemon identity/health nonce mismatch");
  if (!(await waitForOutput(() => normalOut, (text) => text.includes('"stage":"webview-didFinish"'), 30000))) fail("normal app did not emit webview-didFinish before hold");
  normalToken = fs.readFileSync(path.join(dataD, "runtime", "session-token"), "utf8").trim();
  if ((fs.statSync(path.join(dataD, "daemon.json")).mode & 0o777) !== 0o600) fail("daemon.json is not 0600");
  const shellState = JSON.parse(fs.readFileSync(path.join(dataD, "runtime", "shell-state.json"), "utf8"));
  if ("nonce" in shellState || "identity" in shellState || JSON.stringify(shellState).includes(normalToken)) fail("shell-state contains nonce/token/identity");
  if ((fs.statSync(path.join(dataD, "runtime", "shell-state.json")).mode & 0o777) !== 0o600) fail("shell-state is not 0600");
  await sleep(55_000);
  if (normal.exitCode !== null) fail(`normal app exited before >45s: ${normal.exitCode} ${normalErr.slice(-200)}`);
  if (normalOut.includes(normalDaemon.nonce) || normalOut.includes(normalToken)) fail("normal app leaked nonce/token to stdout");
  log(JSON.stringify({ stage: "normal-window", ok: true, aliveAfterMs: 55000, webviewDidFinish: true, pid: normalDaemon.pid, port: normalDaemon.port, stdoutNonceLeak: false, stdoutTokenLeak: false }));

  // Stop only the shell; daemon must remain alive. Then second normal launch must attach.
  if (!(await stopChild(normal))) fail("normal shell did not exit after SIGTERM/SIGKILL");
  try { process.kill(normalDaemon.pid, 0); } catch { fail("daemon exited when shell was stopped; attach impossible"); }
  secondNormal = spawn(bin, fullConsole, { cwd: os.tmpdir(), env: normalEnv, stdio: ["ignore", "pipe", "pipe"] });
  let secondNormalOut = ""; let secondNormalErr = "";
  secondNormal.stdout.on("data", (c) => { secondNormalOut += c; }); secondNormal.stderr.on("data", (c) => { secondNormalErr += c; });
  const attachOk = await waitForOutput(() => secondNormalOut, (text) => text.includes('"stage":"attach"') && text.includes('"ok":true'), 30000);
  const secondHealth = await waitForOutput(() => secondNormalOut, (text) => text.includes('"stage":"daemon-health"') && text.includes('"attached":true'), 30000);
  const secondWeb = await waitForOutput(() => secondNormalOut, (text) => text.includes('"stage":"webview-didFinish"'), 30000);
  if (!attachOk || !secondHealth || !secondWeb) fail(`second normal launch did not attach/webview: attach=${attachOk} health=${secondHealth} web=${secondWeb} ${secondNormalErr.slice(-200)}`);
  if (secondNormalOut.includes('"stage":"daemon-spawn"')) fail("second normal launch spawned a duplicate daemon");
  if (secondNormalOut.includes(normalDaemon.nonce) || secondNormalOut.includes(normalToken)) fail("second normal launch leaked nonce/token to stdout");
  log(JSON.stringify({ stage: "normal-reattach", ok: true, samePid: true, noDaemonSpawn: true, webviewDidFinish: true, port: normalDaemon.port }));

  const shutdownNormal = await fetch(`http://127.0.0.1:${normalDaemon.port}/api/v1/admin/shutdown`, { method: "POST", headers: { Authorization: `Bearer ${normalToken}`, "Content-Type": "application/json" }, body: '{"confirm":true}' });
  if (shutdownNormal.status !== 403) fail(`normal app HTTP shutdown ${shutdownNormal.status}`);
  if (!(await stopChild(secondNormal))) fail("second normal shell did not exit");
  const native = await run(bin, dataD, { MC001_SHELL_SMOKE_STOP_AND_QUIT: '1' });
  if (native.code !== 0 || !stages(native.out).find((stage) => stage.stage === 'stop-daemon')?.report?.daemonExited) fail(`native stop after normal reattach: ${native.out}`);
  let normalGone = false;
  for (let i = 0; i < 40; i += 1) { try { process.kill(normalDaemon.pid, 0); await sleep(250); } catch { normalGone = true; break; } }
  if (!normalGone) fail("normal app daemon still alive after shutdown");
  if (!(await stopChild(secondNormal))) fail("second normal shell did not exit");
} catch (error) {
  try { normal.kill("SIGKILL"); } catch {}
  try { secondNormal?.kill("SIGKILL"); } catch {}
  throw error;
} finally {
  try { normal.kill("SIGKILL"); } catch {}
  try { secondNormal?.kill("SIGKILL"); } catch {}
  safeRemove(dataD, "mc001-normal-window-");
}

safeRemove(tempRoot, "mc001-appcheck-");
log(JSON.stringify({ stage: "result", ok: true, lock: true, attach: true, unhealthyFailClosed: true, normalWindow: true, httpShutdown: 403, daemonGone: true }));
writeEvidence();
