import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

for (const [name, flag, fixture, output] of [
  ["native glance refuses stale, malformed or partial data and keeps zero distinct from unknown",
    "GLANCE_MODEL_TEST", "GlanceChecks", /Glance bounds and formatting passed/],
  ["status menu discards results from older opens and clears private rows on close or removal",
    "STATUS_MENU_TEST", "StatusMenuChecks", /Status menu lifetime passed/],
]) test(name, {
  skip: process.platform !== "darwin",
}, (t) => {
  const cwd = fileURLToPath(new URL("../../", import.meta.url));
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), "blockisle-glance-check-"));
  t.after(() => fs.rmSync(temp, { recursive: true, force: true }));
  const executable = path.join(temp, "check");
  execFileSync("/usr/bin/xcrun", ["swiftc", "-swift-version", "5", "-D", flag,
    "desktop/shell/GlanceView.swift", `tests/release/${fixture}.swift`, "-o", executable], { cwd, timeout: 90_000 });
  assert.match(execFileSync(executable, { encoding: "utf8", timeout: 10_000 }), output);
});
