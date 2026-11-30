// Programmatically miniaturizes/closes the test window. macOS Launch Services
// delivers each reopen via /usr/bin/open, without Accessibility permissions.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";

const [appArg, evidencePath] = process.argv.slice(2);
assert.ok(appArg && evidencePath, "usage: reopen_smoke.mjs <app> <evidence.json>");
const app = fs.realpathSync(appArg);
const executable = path.join(app, "Contents/MacOS/mc001-shell");
const temp = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "mc001-reopen-"));
const data = path.join(temp, "data");
const output = path.join(temp, "shell.jsonl");
const env = { ...process.env, MC001_DATA_DIR: data, MC001_SHELL_SMOKE: "1" };
const steps = [];
const evidence = { trigger: "/usr/bin/open via Launch Services", physicalDockClick: false, steps };
let shellPid;
let daemon;
let failure;

const alive = (pid) => {
  try { process.kill(pid, 0); return true; } catch { return false; }
};
const readStages = () => fs.existsSync(output) ? fs.readFileSync(output, "utf8").split("\n").flatMap(line => {
  try { return [JSON.parse(line)]; } catch { return []; }
}) : [];
async function waitFor(read, label, timeoutMs = 12000) {
  const until = Date.now() + timeoutMs;
  do {
    const value = await read();
    if (value) return value;
    await delay(100);
  } while (Date.now() < until);
  throw Error(`Timed out waiting for ${label}`);
}
async function stage(name) {
  const event = await waitFor(() => readStages().find(item => item.stage === name), name);
  const { ok, miniaturized, visible, key, active } = event;
  steps.push({ name, ok, miniaturized, visible, key, active });
  assert.equal(ok, true, name);
  return event;
}
function open(...args) {
  execFileSync("/usr/bin/open", ["-a", app, ...args], { stdio: "ignore", timeout: 15000 });
}
function readDaemon() {
  return JSON.parse(fs.readFileSync(path.join(data, "daemon.json"), "utf8"));
}
async function sameDaemon() {
  const actual = readDaemon();
  assert.ok(actual.pid === daemon.pid && actual.port === daemon.port && actual.nonce === daemon.nonce,
    "daemon identity changed during native window lifecycle");
  const health = await fetch(`http://127.0.0.1:${daemon.port}/health`, { signal: AbortSignal.timeout(2000) }).then(res => res.json());
  assert.ok(health.nonce === daemon.nonce, "original daemon ceased responding");
}
try {
  open("--env", `MC001_DATA_DIR=${data}`, "--env", "MC001_SHELL_SMOKE=1",
    "--env", "MC001_SHELL_SMOKE_REOPEN=1", "--stdout", output, "--stderr", path.join(temp, "stderr"));
  shellPid = (await stage("window-minimized")).pid;
  daemon = readDaemon();
  await sameDaemon();
  open();
  assert.equal((await stage("window-restored")).pid, shellPid);
  assert.equal((await stage("window-closed")).pid, shellPid);
  await sameDaemon();
  open();
  assert.equal((await stage("closed-window-restored")).pid, shellPid);
  await waitFor(() => !alive(shellPid), "ordinary quit");
  await sameDaemon();
  const events = readStages();
  const reopenEvents = events.filter(item => item.stage === "system-reopen");
  assert.deepEqual(reopenEvents.map(({ miniaturized, visible }) => ({ miniaturized, visible })), [
    { miniaturized: true, visible: false },
    { miniaturized: false, visible: false },
  ]);
  evidence.reopenEvents = reopenEvents;
  assert.equal(events.filter(item => item.stage === "daemon-spawn").length, 1);
  assert.equal(events.filter(item => item.stage === "webview-load").length, 1);
  evidence.sameShell = true;
  evidence.sameDaemon = true;
  evidence.singleWebViewLoad = true;
  evidence.ordinaryQuitKeptDaemon = true;
} catch (error) {
  failure = error.message;
} finally {
  try {
    daemon ??= fs.existsSync(path.join(data, "daemon.json")) ? readDaemon() : null;
    if (shellPid && alive(shellPid)) {
      process.kill(shellPid, "SIGTERM");
      await waitFor(() => !alive(shellPid), "temporary shell exit");
    }
    if (daemon && alive(daemon.pid)) {
      execFileSync(executable, [], {
        env: { ...env, MC001_SHELL_SMOKE_REOPEN: "0", MC001_SHELL_SMOKE_STOP_AND_QUIT: "1" },
        stdio: "pipe", timeout: 22000,
      });
      await waitFor(() => !alive(daemon.pid), "native daemon stop");
    }
    fs.rmSync(temp, { recursive: true, force: true });
    evidence.cleanup = "temporary processes stopped and data removed";
  } catch {
    evidence.cleanup = "incomplete";
    failure ??= "temporary process cleanup incomplete";
  }
  evidence.pass = failure === undefined;
  if (failure) evidence.failure = failure;
  fs.writeFileSync(evidencePath, JSON.stringify(evidence, null, 2) + "\n");
  console.log(JSON.stringify(evidence));
  process.exitCode = evidence.pass ? 0 : 1;
}
