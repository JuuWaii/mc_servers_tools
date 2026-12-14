#!/bin/bash
# MC-001 macOS shell: canonical verify -> compile -> build an ad-hoc sealed .app (bundled Node+backend+web+licenses) -> Node smoke.
# No real Minecraft instance is started. Cleanup is done by Node harness with path validation.
# Path safety: never silently replace an existing app/shell in the current checkout; use an isolated worktree
# (preferred) or set MC001_REPLACE_EXISTING_APP=1 explicitly after confirming the output path.
set -uo pipefail
ROOT="$(cd "$(dirname "$0")/../.." && pwd -P)"
test -f "$ROOT/backend/server/main.js" || { echo "ERROR: not a repo root: $ROOT" >&2; exit 1; }
test -f "$ROOT/frontend/dist/index.html" || { echo "ERROR: frontend/dist missing (run npm run build in scratch)" >&2; exit 1; }
SHELL_DIR="$ROOT/desktop/shell"
BUILD_DIR="$SHELL_DIR/.build"
TARGET_APP="$BUILD_DIR/BlockIsle.app"
mkdir -p "$BUILD_DIR" "$ROOT/tests/ui/evidence"

# Explicit canonical expected file (no stale default / no invocation-cwd dependence).
CANON_FILE="${MC001_CANONICAL_FILE:?must set MC001_CANONICAL_FILE to an explicit docs/canonical-<version>-<hash>.sha256}"
case "$CANON_FILE" in /*) ;; *) CANON_FILE="$ROOT/$CANON_FILE" ;; esac
test -f "$CANON_FILE" || { echo "REFUSE: canonical file missing: $CANON_FILE" >&2; exit 2; }
CANON_EXPECTED="$(/usr/bin/shasum -a 256 "$CANON_FILE" | /usr/bin/awk '{print $1}')"
CANON_ACTUAL="$(node --input-type=module - "$ROOT" <<'NODE'
import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
const root = fs.realpathSync(process.argv[2]);
const backend = path.join(root, "backend");
const files = [];
const walk = (dir) => {
  for (const name of fs.readdirSync(dir)) {
    if (name === "node_modules") continue;
    const full = path.join(dir, name);
    const st = fs.lstatSync(full);
    const rel = path.relative(root, full);
    if (st.isDirectory()) { walk(full); continue; }
    if (!st.isFile()) continue;
    if (name.endsWith(".log") || name === ".DS_Store") continue;
    files.push(rel);
  }
};
walk(backend);
files.sort((a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b)));
const lines = files.map((rel) => {
  const full = path.join(root, rel);
  return `${createHash("sha256").update(fs.readFileSync(full)).digest("hex")}  ${rel}\n`;
}).join("");
process.stdout.write(createHash("sha256").update(lines).digest("hex"));
NODE
)"
if [ "$CANON_EXPECTED" != "$CANON_ACTUAL" ]; then
  echo "REFUSE: backend canonical mismatch expected_file_sha=$CANON_EXPECTED actual=$CANON_ACTUAL" >&2
  exit 2
fi
echo "== backend canonical: ${CANON_ACTUAL} (expected file ${CANON_FILE}; project enumeration) =="
export MC001_BACKEND_CANONICAL="$CANON_ACTUAL"
export MC001_CANONICAL_FILE="$CANON_FILE"
export MC001_CANONICAL_EXPECTED_SHA="$CANON_EXPECTED"

# Path safety before any compile/package: refuse to replace existing artifacts unless explicitly allowed.
if [ -e "$TARGET_APP" ] || [ -e "$BUILD_DIR/mc001-shell" ]; then
  if [ "${MC001_REPLACE_EXISTING_APP:-}" != "1" ]; then
    echo "REFUSE: target artifacts already exist under $BUILD_DIR; isolated worktree required or set MC001_REPLACE_EXISTING_APP=1 explicitly" >&2
    echo "REFUSE: existing stable app/shell left unchanged" >&2
    exit 2
  fi
fi

SDK="$(xcrun --sdk macosx --show-sdk-path 2>/dev/null || true)"
CMD=(swiftc -O -swift-version 5 -target arm64-apple-macosx13.0 -framework AppKit -framework WebKit)
[ -d "$SDK" ] && CMD+=(-sdk "$SDK")
CMD+=("$SHELL_DIR/MC001Shell.swift" "$SHELL_DIR/ReleaseUpdate.swift" "$SHELL_DIR/InstallerDownload.swift" "$SHELL_DIR/InstallerTransfer.swift" "$SHELL_DIR/UpdatePanel.swift" "$SHELL_DIR/GlanceView.swift" "$SHELL_DIR/ConsoleFilePurpose.swift" -o "$BUILD_DIR/mc001-shell")
"${CMD[@]}" || { echo "RESULT: COMPILE_FAILED"; exit 1; }

BACKEND_VERSION="$(node -p 'require(process.argv[1]).version' "$ROOT/backend/package.json")"
DEV_VERSION="$(node -e 'fetch("http://127.0.0.1:31000/health").then(r=>r.json()).then(j=>console.log(j.version||"unknown")).catch(()=>console.log("unknown"))' 2>/dev/null || echo unknown)"
if [ "$DEV_VERSION" = "$BACKEND_VERSION" ]; then DEV_STATUS="deployed-dev-${DEV_VERSION}"; else DEV_STATUS="pending-deploy-${BACKEND_VERSION}"; fi
echo "== backend version: ${BACKEND_VERSION}; dev deployed: ${DEV_VERSION} (status ${DEV_STATUS}) =="
MC001_DEV_DEPLOY_STATUS="$DEV_STATUS" MC001_DEV_DEPLOYED_VERSION="$DEV_VERSION" \
  node "$SHELL_DIR/package.mjs" "$ROOT" "$TARGET_APP" --adhoc || { echo "RESULT: PACKAGE_FAILED"; exit 1; }
EVIDENCE="${MC001_SHELL_EVIDENCE:-$ROOT/tests/ui/evidence/shell-smoke-$(date +%Y%m%dT%H%M%S).txt}"
node "$SHELL_DIR/smoke.mjs" "$TARGET_APP" "$EVIDENCE"
STATUS=$?
echo "RESULT: shell_smoke_exit=${STATUS} evidence=$EVIDENCE"
exit "$STATUS"
