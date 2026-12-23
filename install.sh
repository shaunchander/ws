#!/bin/sh
# Installs ws for this machine: ./install.sh [folder], default ~/.local/bin. Run it from the folder `bun run build` made.
set -eu
from=$(cd "$(dirname "$0")" && pwd)
to=${1:-$HOME/.local/bin}
case "$(uname -s)" in Darwin) os=darwin ;; Linux) os=linux ;; *) echo "ws runs on macOS and Linux, not $(uname -s)" >&2; exit 1 ;; esac
case "$(uname -m)" in arm64|aarch64) cpu=arm64 ;; x86_64|amd64) cpu=x64 ;; *) echo "no ws build for $(uname -m)" >&2; exit 1 ;; esac
bin="$from/ws-$os-$cpu"
[ -f "$bin" ] || { echo "$bin is missing: run bun run build, then dist/install.sh" >&2; exit 1; }

mkdir -p "$to"
# Moved into place whole, so a running ws keeps working and a failed copy changes nothing.
new="$to/.ws.$$"
trap 'rm -f "$new"' EXIT
cp "$bin" "$new"
chmod +x "$new"
WS_DB=:memory: "$new" --version >/dev/null || { echo "this machine will not run $bin; nothing was installed" >&2; exit 1; }
mv "$new" "$to/ws"
echo "installed $to/ws"
# A dashboard from the old version would keep serving it.
"$to/ws" web --stop || true
case ":$PATH:" in *":$to:"*) ;; *) echo "add $to to your PATH: agents call it as ws" ;; esac
echo "next: what this machine still needs"
"$to/ws" doctor || true
