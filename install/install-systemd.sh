#!/usr/bin/env bash
set -euo pipefail

root="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)"
config="${XDG_CONFIG_HOME:-$HOME/.config}"
units="$config/systemd/user"
app="$config/rtx-vsr-linux"

if [[ ! -x "$root/.venv/bin/python" ]]; then
    echo "Crea prima .venv e installa requirements-live.txt (vedi README.md)." >&2
    exit 1
fi

install -d -- "$units" "$app"
ln -sfnT -- "$root/install/run-live.sh" "$app/run-live.sh"
install -m 0644 -- "$root/install/systemd/rtx-vsr.socket" "$root/install/systemd/rtx-vsr.service" "$units/"
systemctl --user daemon-reload
systemctl --user enable --now rtx-vsr.socket
