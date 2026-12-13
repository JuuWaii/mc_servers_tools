import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

test("local file inputs refuse off-route, stale, oversized and ambiguous selections", {
  skip: process.platform !== "darwin",
}, (t) => {
  const cwd = fileURLToPath(new URL("../../", import.meta.url));
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), "blockisle-file-check-"));
  t.after(() => fs.rmSync(temp, { recursive: true, force: true }));
  const executable = path.join(temp, "check");
  execFileSync("/usr/bin/xcrun", ["swiftc", "-swift-version", "5",
    "desktop/shell/ConsoleFilePurpose.swift", "tests/release/ConsoleFileChecks.swift", "-o", executable], { cwd, timeout: 90_000 });
  assert.match(execFileSync(executable, { encoding: "utf8", timeout: 10_000 }), /Native file selection checks passed/);
});
