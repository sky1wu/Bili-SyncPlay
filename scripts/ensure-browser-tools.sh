#!/usr/bin/env bash
# The Ubuntu runner normally has everything except the spike's managed Redis.
set -euo pipefail

missing=()
require_tool() {
  # Only external executables count. Bash also has a time keyword.
  if ! type -P "$1" >/dev/null; then
    missing+=("$2")
  fi
}

require_tool certutil libnss3-tools
case "${1:-}" in
  smoke) ;;
  matrix) require_tool time time ;;
  spike)
    require_tool redis-server redis-server
    require_tool redis-cli redis-tools
    require_tool xvfb-run xvfb
    require_tool xauth xauth
    ;;
  *) echo "Expected smoke, matrix or spike" >&2; exit 2 ;;
esac

if (( ${#missing[@]} )); then
  # Try the runner's signed package lists first. Refresh only for a missing
  # tool whose installation could not be satisfied by those lists.
  install_missing() {
    sudo apt-get install -y --no-install-recommends "${missing[@]}"
  }
  if ! install_missing; then
    sudo apt-get -o Acquire::Languages=none update
    install_missing
  fi
fi
