#!/bin/bash
# Stage only the catalogued archive into the build's private scratch directory.
# Both the local and HTTPS sources pass the same check before extraction.
fetch_node() {
  local arch="$1" scratch="$2" pins="$3" key archive checksum source cached
  case "$arch" in
    arm64) key=darwin-arm64 ;;
    x86_64) key=darwin-x64 ;;
    *) return 2 ;;
  esac
  archive="$(/usr/bin/plutil -extract "$key.tar" raw -o - "$pins")" || return
  checksum="$(/usr/bin/plutil -extract "$key.tarSha256" raw -o - "$pins")" || return
  if [ -n "${MC001_NODE_ARCHIVE_DIR+x}" ]; then
    cached="$MC001_NODE_ARCHIVE_DIR/$archive"
    if [ -z "$MC001_NODE_ARCHIVE_DIR" ] || [ ! -f "$cached" ] || [ -L "$cached" ]; then
      printf 'Missing regular cached Node archive: %s\n' "$archive" >&2
      return 2
    fi
    /bin/cp -- "$cached" "$scratch/$archive" || return
  else
    source="$(/usr/bin/plutil -extract sourceBase raw -o - "$pins")" || return
    curl --proto '=https' --proto-redir '=https' --fail --silent --show-error \
      --location --retry 3 --max-time 180 --output "$scratch/$archive" "$source$archive" || return
  fi
  (cd "$scratch" && printf '%s  %s\n' "$checksum" "$archive" | /usr/bin/shasum -a 256 -c -) >&2 || return
  printf '%s\n' "$scratch/$archive"
}
