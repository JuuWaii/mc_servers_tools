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
  if [ "$2" = diskutil ]; then
    diskutil eject "$1"
  else
    hdiutil detach "$1"
  fi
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
