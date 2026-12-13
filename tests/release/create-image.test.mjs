import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

function fixture(t, mode) {
  const stage = mkdtempSync(join(tmpdir(), "blockisle image "));
  t.after(() => rmSync(stage, { recursive: true, force: true }));
  mkdirSync(join(stage, "image"));
  const target = join(stage, "verified.dmg");
  const helper = fileURLToPath(new URL("../../desktop/shell/create-image.sh", import.meta.url));
  const command = `
    set -euo pipefail
    source "$1"
    sleep() { echo "sleep $1" >> "$stage/trace"; }
    diskutil() {
      if [ "$mode" != modern ]; then return 1; fi
      case "$*" in
        "image create from --help") echo "--volumeName UDZO"; return 0;;
        "image attach --help") echo "--readOnly --nobrowse --mountPoint"; return 0;;
      esac
      [ "$1 $2 $3 $4" = "image create from --volumeName" ] && [ "$5" = '方屿 Test' ] &&
        [ "$6 $7" = "--format UDZO" ] && [ "$8" = "$stage/image" ] || return 54
      basename "$9" >> "$stage/trace"
      if [ "$9" = "$stage/candidate-1.dmg" ]; then echo "Error: Resource busy" >&2; return 17; fi
      echo current > "$9"
    }
    hdiutil() {
      [ "$1" = create ] && [ "$3" = '方屿 Test' ] && [ "$5" = "$stage/image" ] && [ "$7" = UDZO ] || return 52
      [ ! -f "$8" ] || return 53
      basename "$8" >> "$stage/trace"
      if [ "$mode" = space ]; then
        echo 'hdiutil: create failed - No space left on device' >&2
        return 13
      fi
      if [ "$mode" = empty ]; then
        : > "$8"
        return 0
      fi
      if [ "$mode" = recover ] && [ "$8" != "$stage/candidate-3.dmg" ]; then
        echo partial > "$8"
        echo 'hdiutil: create failed - Resource busy' >&2
        return 42
      fi
      if [ "$mode" = busy ]; then
        echo 'hdiutil: create failed - Resource busy' >&2
        return 42
      fi
      echo finished > "$8"
    }
    create_blockisle_image "$stage" '方屿 Test' "$2" "$(blockisle_image_tool)"
  `;
  const run = () => {
    const r = spawnSync("/bin/bash", ["-c", command, "test", helper, target], {
      env: { PATH: "/bin:/usr/bin", stage, mode }, encoding: "utf8", timeout: 5000,
    });
    if (r.error) throw r.error;
    return r;
  };
  const trace = () => readFileSync(join(stage, "trace"), "utf8").trim().split("\n");
  return { stage, target, trace, run };
}
const attempts = ["candidate-1.dmg", "sleep 2", "candidate-2.dmg", "sleep 4", "candidate-3.dmg"];

test("a busy macOS disk image service retries with fresh files and keeps only the final result", t => {
  const f = fixture(t, "recover");
  const r = f.run();
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(f.trace(), attempts);
  assert.equal(readFileSync(f.target, "utf8").trim(), "finished");
});

test("persistent resource contention stops at three attempts and preserves the failure", t => {
  const f = fixture(t, "busy");
  const r = f.run();
  assert.equal(r.status, 42, r.stderr);
  assert.deepEqual(f.trace(), attempts);
  assert.equal(existsSync(f.target), false);
});

test("current diskutil is chosen by capability and stays in use during a retry", t => {
  const f = fixture(t, "modern");
  const r = f.run();
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(f.trace(), attempts.slice(0, 3));
  assert.equal(readFileSync(f.target, "utf8").trim(), "current");
});

test("permanent errors and empty images never retry or publish", t => {
  for (const [mode, status] of [["space", 13], ["empty", 1]]) {
    const f = fixture(t, mode);
    const r = f.run();
    assert.equal(r.status, status, r.stderr);
    assert.deepEqual(f.trace(), [attempts[0]]);
    assert.equal(existsSync(f.target), false);
  }
});

test("existing output and broken links are left intact", t => {
  const f = fixture(t, "success");
  writeFileSync(f.target, "previous");
  assert.equal(f.run().status, 2);
  assert.equal(readFileSync(f.target, "utf8"), "previous");
  const link = fixture(t, "success");
  symlinkSync(join(link.stage, "missing"), link.target);
  assert.equal(link.run().status, 2);
  assert.equal(existsSync(join(link.stage, "missing")), false);
});
