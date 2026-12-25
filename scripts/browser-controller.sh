#!/usr/bin/env bash
# Private Linux controller only. Run from its protected state directory.
# The VM operator provides bin/dispatch and bin/alert outside the checkout.
set -euo pipefail
umask 077
policy="$(dirname "$(realpath "$0")")/../packages/e2e/src/browser-control.ts"
[[ -x bin/dispatch && -x bin/alert && -f login-mode && -f "$policy" ]] || exit 1
exec 9>controller.lock
flock -n 9 || { bin/alert busy; exit 1; }
if [[ -e pending ]]; then
  bin/alert missing-cleanup
  exit 1
fi
mode=${1:-}
login=$(<login-mode)
[[ "$login" == configured || "$login" == unconfigured ]] || exit 1
args=()
case "$mode" in
  daily) [[ $# == 1 ]] || exit 1 ;;
  release)
    [[ $# == 3 && $2 =~ ^[a-f0-9]{40}$ && $3 =~ ^[a-f0-9]{64}$ ]] || exit 1
    args=(--digest "$3") ;;
  *) exit 1 ;;
esac
# Resolve the protected source independently. Never accept a PR ref or URL.
ref=$(git ls-remote --exit-code https://github.com/sky1wu/Bili-SyncPlay.git refs/heads/main)
sha=${ref%%[[:space:]]*}
[[ "$sha" =~ ^[a-f0-9]{40}$ ]] || exit 1
if [[ "$mode" == release && "$sha" != "$2" ]]; then exit 1; fi
id=$(node -p 'crypto.randomUUID()')
mkdir "$id"
printf '%s\n' "$id" > pending
# Exit 0 means the controller independently confirmed no VM remains, even
# for a failed scenario. A timeout or lost acknowledgement locks the queue.
if ! timeout -k 30s 45m bin/dispatch "$mode" "$sha" "$id" "$login" "${3:-}"; then
  bin/alert missing-cleanup "$id"
  exit 1
fi
# The envelope must be issued by the controller, never by the test VM.
rc=0
node --experimental-strip-types "$policy" --mode "$mode" --commit "$sha" --id "$id" \
  --login "$login" --receipt "$id/envelope.json" --history history.ndjson \
  "${args[@]}" > "$id/verdict.json" || rc=$?
if [[ ! -s "$id/verdict.json" ]] || grep -q '"isolation-failed"' "$id/verdict.json"; then
  bin/alert invalid-receipt "$id"
  exit 1
fi
mv pending "$id/closed"
cat "$id/verdict.json"
if (( rc != 0 )); then
  bin/alert browser-check "$id"
  exit 1
fi
