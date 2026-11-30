#!/bin/bash
# Build an installer from a clean macOS checkout using pinned official Node archives.
set -euo pipefail

root="$(cd "$(dirname "$0")/../.." && pwd -P)"
cd "$root"
arch="${1:-$(uname -m)}"
case "$arch" in
  arm64) app_name=MC-001.app; shell_name=mc001-shell ;;
  x86_64) app_name=MC-001-x86_64.app; shell_name=mc001-shell-x86_64 ;;
  *) printf 'Usage: bash desktop/shell/build_dmg.sh [arm64|x86_64]\n' >&2; exit 2 ;;
esac
test "$(uname -s)" = Darwin

shell_dir="$root/desktop/shell"
build_dir="$shell_dir/.build"
app="$build_dir/$app_name"
shell_bin="$build_dir/$shell_name"
output_dir="$build_dir/installers/$arch"
for output in "$app" "$shell_bin" "$output_dir"; do
  if [ -e "$output" ] || [ -L "$output" ]; then
    printf 'Installer build needs a fresh destination: %s\n' "$output" >&2
    exit 2
  fi
done
if [ -n "$(git status --porcelain --untracked-files=all)" ]; then
  printf 'Installer build needs a clean Git checkout.\n' >&2
  exit 2
fi

scratch="$(mktemp -d "${TMPDIR:-/tmp}/mc001-installer.XXXXXX")"
mounted=0
cleanup() {
  if [ "$mounted" -eq 1 ]; then
    hdiutil detach "$scratch/mount" >/dev/null || return
  fi
  rm -rf -- "$scratch"
}
trap cleanup EXIT

pins="$shell_dir/node-versions.json"
read_pin() {
  /usr/bin/plutil -extract "$1" raw -o - "$pins"
}

fetch_node() {
  local catalog_key archive checksum
  case "$1" in
    arm64) catalog_key=darwin-arm64 ;;
    x86_64) catalog_key=darwin-x64 ;;
    *) return 2 ;;
  esac
  archive="$(read_pin "$catalog_key.tar")" || return
  checksum="$(read_pin "$catalog_key.tarSha256")" || return
  curl --proto '=https' --proto-redir '=https' --fail --silent --show-error \
    --location --retry 3 --max-time 180 --output "$scratch/$archive" "$(read_pin sourceBase)$archive" || return
  (cd "$scratch" && printf '%s  %s\n' "$checksum" "$archive" | shasum -a 256 -c -) >&2 || return
  printf '%s\n' "$scratch/$archive"
}

host_arch="$(uname -m)"
if [ "$arch" = arm64 ] && [ "$host_arch" != arm64 ]; then
  printf 'The arm64 bundle requires an Apple Silicon build host.\n' >&2
  exit 2
fi
host_archive="$(fetch_node "$host_arch")"
tar -xf "$host_archive" -C "$scratch"
node_dir="${host_archive%.tar.xz}"
export PATH="$node_dir/bin:$PATH"

if [ "$arch" = x86_64 ]; then
  if [ "$host_arch" = x86_64 ]; then
    export MC001_NODE_X64_TAR="$host_archive"
  else
    MC001_NODE_X64_TAR="$(fetch_node x86_64)"
    export MC001_NODE_X64_TAR
  fi
  export MC001_SHELL_X64_BIN="$shell_bin"
fi

npm ci --prefix backend --omit=dev --no-audit --no-fund
npm ci --prefix frontend --include=dev --no-audit --no-fund
npm run build --prefix frontend

mkdir -p "$build_dir"
/usr/bin/xcrun swiftc -O -swift-version 5 -target "$arch-apple-macosx13.0" \
  -sdk "$(/usr/bin/xcrun --sdk macosx --show-sdk-path)" -framework AppKit -framework WebKit \
  "$shell_dir/MC001Shell.swift" -o "$shell_bin"

git ls-files -z -- backend | LC_ALL=C sort -z | xargs -0 shasum -a 256 > "$scratch/backend.sha256"
MC001_BACKEND_CANONICAL="$(shasum -a 256 "$scratch/backend.sha256" | cut -d' ' -f1)"
export MC001_BACKEND_CANONICAL
node "$shell_dir/package.mjs" "$root" "$app" --arch "$arch" --release
node "$shell_dir/package.mjs" "$root" "$app" --verify-release-manifest "$app.manifest.release.json" --artifact-dir "$app"
node tests/release/verify-license-artifacts.mjs "$app"

version="$(node -p 'require("./backend/package.json").version')"
dmg="MC-001-$version-macos-$arch.dmg"
mkdir "$scratch/image" "$scratch/mount" "$scratch/artifact"
ditto "$app" "$scratch/image/$app_name"
ln -s /Applications "$scratch/image/Applications"
hdiutil create -volname "MC-001 $version ($arch)" -srcfolder "$scratch/image" \
  -format UDZO -ov "$scratch/artifact/$dmg"
hdiutil verify "$scratch/artifact/$dmg"
hdiutil attach "$scratch/artifact/$dmg" -readonly -nobrowse -mountpoint "$scratch/mount"
mounted=1
test "$(readlink "$scratch/mount/Applications")" = /Applications
diff -qr "$app" "$scratch/mount/$app_name"
hdiutil detach "$scratch/mount"
mounted=0

(cd "$scratch/artifact" && shasum -a 256 "$dmg" > SHA256SUMS && shasum -a 256 -c SHA256SUMS)
mkdir -p "$(dirname "$output_dir")"
mv "$scratch/artifact" "$output_dir"
printf 'Installer and checksum: %s\n' "$output_dir"
