import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

test("native glance refuses stale, malformed or partial data and keeps zero distinct from unknown", {
  skip: process.platform !== "darwin",
}, (t) => {
  const cwd = fileURLToPath(new URL("../../", import.meta.url));
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), "blockisle-glance-check-"));
  t.after(() => fs.rmSync(temp, { recursive: true, force: true }));
  const executable = path.join(temp, "check");
  execFileSync("/usr/bin/xcrun", ["swiftc", "-swift-version", "5", "-D", "GLANCE_MODEL_TEST",
    "desktop/shell/GlanceView.swift", "tests/release/GlanceChecks.swift", "-o", executable], { cwd, timeout: 90_000 });
  assert.match(execFileSync(executable, { encoding: "utf8", timeout: 10_000 }), /Glance bounds and formatting passed/);
});
