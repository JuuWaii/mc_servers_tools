#!/bin/bash
# Build an installer from a clean macOS checkout using pinned official Node archives.
set -euo pipefail

root="$(cd "$(dirname "$0")/../.." && pwd -P)"
cd "$root"
arch="${1:-$(uname -m)}"
case "$arch" in
  arm64) app_name=BlockIsle.app; shell_name=mc001-shell ;;
  x86_64) app_name=BlockIsle-Intel.app; shell_name=mc001-shell-x86_64 ;;
  *) printf 'Usage: bash desktop/shell/build_dmg.sh [arm64|x86_64]\n' >&2; exit 2 ;;
esac
test "$(uname -s)" = Darwin

shell_dir="$root/desktop/shell"
build_dir="$shell_dir/.build"
app="$build_dir/$app_name"
shell_bin="$build_dir/$shell_name"
output_dir="$build_dir/installers/$arch"
for output in "$app" "$app.manifest.json" "$app.manifest.release.json" "$shell_bin" "$output_dir"; do
  if [ -e "$output" ] || [ -L "$output" ]; then
    printf 'Installer build needs a fresh destination: %s\n' "$output" >&2
    exit 2
  fi
done
if [ -n "$(git status --porcelain --untracked-files=all)" ]; then
  printf 'Installer build needs a clean Git checkout.\n' >&2
  exit 2
fi

source "$shell_dir/create-image.sh"
image_tool="$(blockisle_image_tool)"
scratch="$(mktemp -d "${TMPDIR:-/tmp}/mc001-installer.XXXXXX")"
mounted=0
cleanup() {
  if [ "$mounted" -eq 1 ]; then
    detach_blockisle_image "$scratch/mount" "$image_tool" >/dev/null || return
  fi
  rm -rf -- "$scratch"
}
trap cleanup EXIT

pins="$shell_dir/node-versions.json"
source "$shell_dir/node-archive.sh"

host_arch="$(uname -m)"
if [ "$arch" = arm64 ] && [ "$host_arch" != arm64 ]; then
  printf 'The arm64 bundle requires an Apple Silicon build host.\n' >&2
  exit 2
fi
host_archive="$(fetch_node "$host_arch" "$scratch" "$pins")"
tar -xf "$host_archive" -C "$scratch"
node_dir="${host_archive%.tar.xz}"
export PATH="$node_dir/bin:$PATH"

if [ "$arch" = x86_64 ]; then
  if [ "$host_arch" = x86_64 ]; then
    export MC001_NODE_X64_TAR="$host_archive"
  else
    MC001_NODE_X64_TAR="$(fetch_node x86_64 "$scratch" "$pins")"
    export MC001_NODE_X64_TAR
  fi
  export MC001_SHELL_X64_BIN="$shell_bin"
else
  export MC001_NODE_ARM64_TAR="$host_archive"
fi

npm ci --prefix backend --omit=dev --no-audit --no-fund
npm ci --prefix frontend --include=dev --no-audit --no-fund
npm run build --prefix frontend

mkdir -p "$build_dir"
/usr/bin/xcrun swiftc -O -swift-version 5 -target "$arch-apple-macosx13.0" \
  -sdk "$(/usr/bin/xcrun --sdk macosx --show-sdk-path)" -framework AppKit -framework WebKit \
  "$shell_dir/MC001Shell.swift" "$shell_dir/ReleaseUpdate.swift" "$shell_dir/InstallerDownload.swift" "$shell_dir/InstallerTransfer.swift" "$shell_dir/UpdatePanel.swift" "$shell_dir/GlanceView.swift" "$shell_dir/ConsoleFilePurpose.swift" -o "$shell_bin"

git ls-files -z -- backend | LC_ALL=C sort -z | xargs -0 shasum -a 256 > "$scratch/backend.sha256"
MC001_BACKEND_CANONICAL="$(shasum -a 256 "$scratch/backend.sha256" | cut -d' ' -f1)"
export MC001_BACKEND_CANONICAL
node "$shell_dir/package.mjs" "$root" "$app" --arch "$arch" --release --adhoc
node "$shell_dir/package.mjs" "$root" "$app" --verify-release-manifest "$app.manifest.release.json" --artifact-dir "$app"
node tests/release/verify-license-artifacts.mjs "$app"

version="$(node -p 'require("./backend/package.json").version')"
dmg="BlockIsle-$version-macos-$arch.dmg"
mkdir "$scratch/image" "$scratch/mount" "$scratch/artifact"
ditto "$app" "$scratch/image/$app_name"
ln -s /Applications "$scratch/image/Applications"
cat > "$scratch/image/安装说明.txt" <<EOF
方屿 BlockIsle $version ($arch) · macOS 13 或更高版本

1. 如果旧版仍在运行，请先通知玩家离线，在旧版应用菜单选择「停止服务并退出」，等待保存和停服完成。仅关闭窗口或按 ⌘Q 会让后台继续运行。
2. 将 $app_name 拖到旁边的 Applications（应用程序）文件夹。
3. 推出此磁盘映像，从「应用程序」打开方屿 BlockIsle。

使用 M 系列芯片的 Mac 请选择 arm64 版，Intel Mac 请选择 x86_64 版。两种安装包各自原生运行。
从 MC-001 升级时，方屿会沿用原来的本机数据目录。请先备份重要世界，避免交替启动两个版本。
本构建仅使用临时签名（ad hoc），没有 Developer ID 签名，未经 Apple 公证。请从项目的 GitHub Releases 页面下载并核对 SHA-256。
EOF
create_blockisle_image "$scratch" "方屿 BlockIsle $version · 拖至应用程序" "$scratch/artifact/$dmg" "$image_tool"
hdiutil verify "$scratch/artifact/$dmg"
attach_blockisle_image "$scratch/artifact/$dmg" "$scratch/mount" "$image_tool"
mounted=1
test "$(readlink "$scratch/mount/Applications")" = /Applications
cmp "$scratch/image/安装说明.txt" "$scratch/mount/安装说明.txt"
diff -qr "$app" "$scratch/mount/$app_name"
node tests/release/verify-native-package.mjs "$scratch/mount/$app_name" "$arch"
detach_blockisle_image "$scratch/mount" "$image_tool"
mounted=0

(cd "$scratch/artifact" && shasum -a 256 "$dmg" > SHA256SUMS && shasum -a 256 -c SHA256SUMS)
mkdir -p "$(dirname "$output_dir")"
mkdir "$output_dir"
mv "$scratch/artifact/$dmg" "$scratch/artifact/SHA256SUMS" "$output_dir/"
printf 'Installer and checksum: %s\n' "$output_dir"
