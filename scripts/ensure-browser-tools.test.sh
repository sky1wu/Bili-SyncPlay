#!/usr/bin/env bash
set -euo pipefail

# Restrict PATH to fixtures. No host package manager or sudo is reachable.
dir=$(mktemp -d)
trap 'rm -rf "$dir"' EXIT
script=$(dirname "$0")/ensure-browser-tools.sh
bash_bin=$(command -v bash)
make_stub() {
  printf '#!/bin/bash\n%s\n' "$2" > "$dir/$1"
  chmod +x "$dir/$1"
}
make_stub sudo '
echo "$*" >> "$LOG"
if [[ "$2" == install && ! -f "$UPDATED" ]]; then exit 100; fi
if [[ "$*" == *" update" ]]; then : > "$UPDATED"; fi
'
export LOG="$dir/calls" UPDATED="$dir/refreshed"
run() {
  PATH="$dir" "$bash_bin" "$script" "$1"
}

: > "$UPDATED"
run matrix
test "$(cat "$LOG")" = "apt-get install -y --no-install-recommends libnss3-tools time"
make_stub certutil 'exit 0'
: > "$LOG"
run matrix
test "$(cat "$LOG")" = "apt-get install -y --no-install-recommends time"
rm "$UPDATED" "$LOG"
make_stub time 'exit 0'
run matrix
test ! -e "$LOG"

make_stub xvfb-run 'exit 0'
make_stub xauth 'exit 0'
run spike
install="apt-get install -y --no-install-recommends redis-server redis-tools"
diff -u <(printf '%s\n' "$install" "apt-get -o Acquire::Languages=none update" "$install") "$LOG"

: > "$LOG"
run spike
test "$(cat "$LOG")" = "$install"

make_stub sudo 'exit 100'
if run spike; then
  echo "Failed installation was accepted" >&2
  exit 1
fi
