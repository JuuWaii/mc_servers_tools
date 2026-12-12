// Usage: node attachment-smoke.mjs NEW.app OLD_RESOURCES_OR_CHECKOUT
// Both roots must contain the matching backend and compiled frontend/dist.
// Only disposable data directories and daemons started here are used.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { setTimeout as delay } from "node:timers/promises";

const [app, previousRoot] = process.argv.slice(2);
assert.ok(app && previousRoot, "provide the new .app and an independent previous resource root");
const contents = path.join(fs.realpathSync(app), "Contents");
const current = path.join(contents, "Resources");
const shell = path.join(contents, "MacOS/mc001-shell");
const node = path.join(current, "runtime/node");
const readJSON = file => JSON.parse(fs.readFileSync(file, "utf8"));
const version = root => readJSON(path.join(root, "backend/package.json")).version;
const currentVersion = version(current);
const previous = fs.realpathSync(previousRoot);
assert.notEqual(version(previous), currentVersion);

function launch(file, args, dataDir, options = {}) {
  const proc = spawn(file, args, {
    cwd: dataDir,
    env: { PATH: "/usr/bin:/bin:/usr/sbin:/sbin", MC001_DATA_DIR: dataDir, ...options },
    stdio: ["ignore", "pipe", "ignore"],
  });
  const lines = [];
  proc.stdout.setEncoding("utf8");
  proc.stdout.on("data", chunk => lines.push(chunk));
  const exit = once(proc, "close").then(([code]) => {
    const stages = lines.join("").split("\n").filter(line => line.startsWith("{")).map(line => JSON.parse(line));
    return { code, stages };
  });
  return { proc, exit };
}

async function until(predicate, message) {
  const deadline = Date.now() + 20000;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await delay(100);
  }
  throw Error(message);
}

async function exercise(root) {
  const data = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "mc001-attach-")));
  const idFile = path.join(data, "daemon.json");
  const nonce = randomUUID();
  const daemon = launch(node, [path.join(root, "backend/server/main.js")], data,
    { MC001_PORT: "0", MC001_SHELL_NONCE: nonce });
  const smoke = { MC001_SHELL_SMOKE: "1", MC001_SHELL_SMOKE_WATCHDOG_MS: "30000" };
  const mismatched = root !== current;
  try {
    await until(() => {
      assert.equal(daemon.proc.exitCode, null, "fixture daemon exited early");
      return fs.existsSync(idFile) && fs.statSync(idFile).size > 0;
    }, "fixture daemon unavailable");
    const identity = readJSON(idFile);
    assert.equal(identity.pid, daemon.proc.pid);
    assert.ok(identity.nonce === nonce);
    const base = 'http://127.0.0.1:' + identity.port;
    const health = async () => (await fetch(base + "/health")).json();
    assert.equal((await health()).version, version(root));
    const ui = launch(shell, [], data, { ...smoke, MC001_SHELL_SMOKE_HOLD_MS: "2000" });
    await until(() => fs.existsSync(path.join(data, "runtime/shell.lock")), "shell lock missing");
    const blocked = await launch(shell, [], data, smoke).exit;
    assert.equal(blocked.code, 7);
    assert.ok(blocked.stages.some(stage => stage.stage === "single-instance" && stage.ok === false));
    const { code, stages } = await ui.exit;
    assert.equal(code, 0, JSON.stringify(stages.map(stage => stage.stage)));
    const mismatch = stages.filter(stage => stage.stage === "version-mismatch");
    assert.equal(mismatch.length, mismatched ? 1 : 0);
    if (mismatched) {
      assert.equal(mismatch[0].running, version(root));
      assert.equal(mismatch[0].bundled, currentVersion);
      assert.ok(stages.indexOf(mismatch[0]) < stages.findIndex(stage => stage.stage === "webview-load"));
    }
    assert.ok(stages.some(stage => stage.stage === "attach" && stage.ok && stage.pid === identity.pid));
    assert.ok(stages.some(stage => stage.stage === "smoke-check" && stage.eulaBridge === true));
    assert.ok(!stages.some(stage => ["daemon-spawn", "stop-daemon"].includes(stage.stage)));
    assert.equal(readJSON(idFile).pid, identity.pid);
    assert.ok((await health()).nonce === nonce);
    if (mismatched) {
      const markerFile = path.join(data, "runtime/daemon.lock");
      const marker = readJSON(markerFile);
      for (const [file, value] of [
        [idFile, { ...identity, nonce: randomUUID() }], [idFile, { ...identity, lstart: "changed" }],
        [idFile, { ...identity, pid: 2 ** 32 }], [markerFile, { ...marker, pid: process.pid }], [markerFile, {}],
      ]) {
        fs.writeFileSync(file, JSON.stringify(value));
        const rejected = await launch(shell, [], data, smoke).exit;
        assert.equal(rejected.code, 8);
        assert.ok(rejected.stages.some(stage => stage.stage === "attach" && stage.ok === false));
        assert.ok(!rejected.stages.some(stage => ["daemon-spawn", "version-mismatch", "stop-daemon", "webview-load"].includes(stage.stage)));
        assert.ok((await health()).nonce === nonce);
        fs.writeFileSync(file, JSON.stringify(file === idFile ? identity : marker));
      }
    }
    console.log(JSON.stringify({ running: version(root), bundled: currentVersion, mismatchNotice: mismatched,
      samePid: true, webView: true, lock: true, userInteraction: false, rejectedIdentityCases: mismatched ? 5 : 0 }));
    // A separate, explicit smoke invocation requests the desktop IPC shutdown.
    const shutdown = await launch(shell, [], data, { ...smoke, MC001_SHELL_SMOKE_STOP_AND_QUIT: "1" }).exit;
    assert.equal(shutdown.code, 0);
    assert.ok(shutdown.stages.some(stage => stage.stage === "stop-daemon" && stage.ok && stage.report.daemonExited));
    assert.equal((await daemon.exit).code, 0);
    console.log(JSON.stringify({ running: version(root), explicitDesktopShutdown: true }));
  } finally {
    if (daemon.proc.exitCode === null && daemon.proc.signalCode === null) daemon.proc.kill("SIGTERM");
    await until(() => daemon.proc.exitCode !== null || daemon.proc.signalCode !== null, "fixture shutdown incomplete");
    fs.rmSync(data, { recursive: true, force: true });
  }
}

await exercise(previous);
await exercise(current);
