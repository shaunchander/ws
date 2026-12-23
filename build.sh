#!/bin/sh
# Builds dist/: one executable per platform plus the installer. The folder is all another machine needs, not even Bun.
set -eu
cd "$(dirname "$0")"
bun -e 'process.exit(Bun.semver.satisfies(Bun.version, ">=1.4.0") ? 0 : 1)' || { echo "ws needs Bun 1.4 or later, not $(bun --version): run bun upgrade" >&2; exit 1; }
rm -rf dist
# Which commit a bug report is about: ws --version prints it.
build=$(git describe --always --dirty --exclude "*" 2>/dev/null || echo unknown)
for target in darwin-arm64 darwin-x64 linux-arm64 linux-x64; do
  bun build --compile --minify --define "process.env.WS_BUILD=\"$build\"" --target="bun-$target" src/main.ts --outfile "dist/ws-$target"
done
cp install.sh ws.example.toml agents.example.md dist/
