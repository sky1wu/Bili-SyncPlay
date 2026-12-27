#!/usr/bin/env bash
# Run locally on the systemd host as root. Only the trigger's public key belongs here.
set -euo pipefail
umask 077
export PATH=/usr/sbin:/usr/bin:/sbin:/bin
[[ $EUID == 0 && $# == 2 ]] || { echo "usage: sudo bash install.sh POLICY.json TRIGGER.pub" >&2; exit 1; }
repo=$(cd -- "$(dirname -- "$0")" && pwd)
lib=/usr/local/libexec/bsp-delivery
home=/var/lib/bsp-trigger
sudoers=/etc/sudoers.d/bsp-delivery
for tool in node npm systemctl systemd-run runuser sudo visudo ssh-keygen git python3; do
  command -v "$tool" >/dev/null
done
[[ -x /usr/bin/node && -x /usr/bin/sudo && -x /usr/bin/python3 ]]
ssh-keygen -l -f "$2" >/dev/null
read -r kind key _ < "$2"
[[ $kind == ssh-ed25519 && $key =~ ^[A-Za-z0-9+/=]+$ ]]
python3 -B - "$repo" "$1" <<'PY'
import json, subprocess, sys
sys.path.insert(0, sys.argv[1])
from host import Host, Policy
with open(sys.argv[2], encoding="utf8") as f:
    config = json.load(f)
host = Host(config)
Policy(**config["policy"])
host.live()
if subprocess.check_output(["systemctl","show",host.unit,"-p","User","--value"]).strip() in (b"",b"root"):
    sys.exit("The application unit must run unprivileged")
PY

# Never take over an unrelated account, sudo rule, service tree or key file.
if [[ ! -f $lib/host.py ]]; then
  for path in "$lib" "$home" "$sudoers" /etc/bsp-delivery.json /opt/bsp-releases; do
    [[ ! -e $path && ! -L $path ]] || { echo "installation path already in use"; exit 1; }
  done
  for account in bsp-trigger bsp-build; do
    if getent passwd "$account" >/dev/null; then echo "account already exists"; exit 1; fi
  done
  useradd --no-create-home --system --user-group --home-dir "$home" --shell /bin/sh bsp-trigger
  useradd --no-create-home --system --user-group --home-dir /nonexistent --shell /usr/sbin/nologin bsp-build
fi
[[ $(getent passwd bsp-trigger | cut -d: -f6) == "$home" ]]
[[ $(id -u bsp-trigger) != 0 && $(id -u bsp-build) != 0 ]]
install -d -o root -g root -m 0755 "$lib" /opt/bsp-releases "$home" "$home/.ssh"
exec 9>/opt/bsp-releases/.lock
flock -n 9
tmp=$(mktemp -d)
trap 'rm -f -- "$tmp/sudoers" "$tmp/authorized_keys"; rmdir -- "$tmp"' EXIT
printf '%s\n' 'bsp-trigger ALL=(root) NOPASSWD: /usr/local/libexec/bsp-delivery/host.py ""' > "$tmp/sudoers"
visudo -c -f "$tmp/sudoers"
printf 'restrict,command="/usr/bin/sudo -n /usr/local/libexec/bsp-delivery/host.py" %s %s\n' "$kind" "$key" > "$tmp/authorized_keys"
install -o root -g root -m 0644 "$repo/rollout.py" "$repo/release.py" "$repo/live.mjs" "$lib/"
install -o root -g root -m 0755 "$repo/host.py" "$lib/"
install -o root -g root -m 0600 "$1" /etc/bsp-delivery.json
install -o root -g root -m 0440 "$tmp/sudoers" "$sudoers"
install -o root -g root -m 0644 "$tmp/authorized_keys" "$home/.ssh/authorized_keys"
echo "Restricted trigger installed. Application service unchanged."
