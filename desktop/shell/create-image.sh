#!/bin/bash
# Only called from build_dmg.sh, inside a private scratch directory.
# Prefer the current disk image commands if all required flags are available.
# Older macOS runners use hdiutil. Never switch tools after a failed operation.
blockisle_image_tool() {
  local create attach
  if create="$(diskutil image create from --help 2>/dev/null)" &&
      attach="$(diskutil image attach --help 2>/dev/null)" &&
      [[ "$create" == *--volumeName* && "$create" == *UDZO* &&
         "$attach" == *--readOnly* && "$attach" == *--nobrowse* && "$attach" == *--mountPoint* ]]; then
    printf 'diskutil\n'
  else
    printf 'hdiutil\n'
  fi
}

attach_blockisle_image() {
  if [ "$3" = diskutil ]; then
    diskutil image attach --readOnly --nobrowse --mountPoint "$2" "$1"
  else
    hdiutil attach "$1" -readonly -nobrowse -mountpoint "$2"
  fi
}

detach_blockisle_image() {
  local mount="$1" tool="$2" device host diagnostic status wait=1
  local -a detach
  if [ "$tool" = diskutil ]; then
    detach=(diskutil eject)
  else
    detach=(hdiutil detach)
  fi
  # Gatekeeper can still be reading the verified bundle. Only retry this
  # same mount. Never force ejection, signal a reader or switch utilities.
  device="$(stat -f '%d' "$mount")" || return 1
  host="$(stat -f '%d' "$(dirname "$mount")")" || return 1
  [ "$device" != "$host" ] && [ ! -L "$mount" ] || return 1
  while :; do
    if diagnostic="$(LC_ALL=C "${detach[@]}" "$mount" 2>&1)"; then
      printf '%s\n' "$diagnostic"
      return 0
    else
      status=$?
    fi
    printf '%s\n' "$diagnostic" >&2
    if [ "$wait" -gt 8 ] ||
        ! grep -Eq 'Unmount was dissented by PID |Resource busy|[Dd]evice busy' <<< "$diagnostic"; then
      return "$status"
    fi
    sleep "$wait" || return 1
    [ ! -L "$mount" ] && [ "$(stat -f '%d' "$mount")" = "$device" ] || return "$status"
    wait=$((2 * wait))
  done
}

# Keep each attempt separate. A failed hdiutil can leave a partial image.
create_blockisle_image() {
  local stage="$1" title="$2" dest="$3"
  local attempt=1 candidate diagnostic status tool="${4:-hdiutil}"
  local -a make_image
  if [ ! -d "$stage/image" ] || [ -e "$dest" ] || [ -L "$dest" ]; then
    printf '%s\n' 'Disk image staging needs a source folder and a fresh destination.' >&2
    return 2
  fi
  while [ "$attempt" -le 3 ]; do
    candidate="$stage/candidate-$attempt.dmg"
    diagnostic="$stage/create-$attempt.log"
    if [ "$tool" = diskutil ]; then
      make_image=(diskutil image create from --volumeName "$title" --format UDZO "$stage/image" "$candidate")
    else
      make_image=(hdiutil create -volname "$title" -srcfolder "$stage/image" -format UDZO "$candidate")
    fi
    if LC_ALL=C "${make_image[@]}" 2>"$diagnostic"; then
      cat "$diagnostic" >&2
      [ -f "$candidate" ] && [ -s "$candidate" ] && [ ! -L "$candidate" ] || return 1
      # Same filesystem. Never replace an existing output.
      ln "$candidate" "$dest" || return 1
      rm "$candidate" || return 1
      return 0
    else
      status=$?
    fi
    cat "$diagnostic" >&2
    if [ "$attempt" -ge 3 ] || ! grep -Eq '(^|: | - )Resource busy$' "$diagnostic"; then
      return "$status"
    fi
    printf 'Disk image service is busy. Retrying creation (%d/3).\n' "$((attempt + 1))" >&2
    sleep "$((2 * attempt))" || return 1
    attempt=$((attempt + 1))
  done
  return 1
}
