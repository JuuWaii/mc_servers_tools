#!/bin/sh
set -eu
cd "$(dirname "$0")/.."

# The full backend npm suite additionally requires the documented JDK fixtures.
set --
for file in backend/tests/*.test.js; do
  case "$file" in
    */installer.test.js|*/migration-runtime-binding.test.js|*/migration.test.js|*/process.test.js) continue ;;
  esac
  set -- "$@" "$file"
done

node --test --test-reporter=spec "$@" \
  tests/ai/*.test.js \
  tests/dsh-panel-host-adapter/*.test.mjs \
  desktop/shell/content-recovery.test.mjs \
  tests/release/*.test.mjs \
  tests/sources/node/*.test.mjs \
  tests/storage/integration/*.test.mjs \
  tests/storage/unit/*.test.mjs
python3 -m unittest discover -s tests/sources -p 'test_*.py'
