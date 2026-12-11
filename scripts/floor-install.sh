#!/usr/bin/env bash
# Installs a packed tarball into an empty directory with the npm of the Node.js on PATH, then runs the floor smoke
# scripts against it. Usage: scripts/floor-install.sh path/to/kldzj-proxy-protocol-1.0.2.tgz
set -euo pipefail

tarball=$(cd "$(dirname "$1")" && pwd)/$(basename "$1")
scripts=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
dir=$(mktemp -d)
trap 'rm -rf "$dir"' EXIT

echo "Node $(node --version), npm $(npm --version)"
cd "$dir"
npm init -y > /dev/null
npm install --ignore-scripts --no-audit --no-fund "$tarball"
cp "$scripts/floor-smoke.cjs" "$scripts/floor-smoke.mjs" .
# The smoke checks its warnings itself, so Node.js need not print them.
node --no-warnings floor-smoke.cjs
node floor-smoke.mjs
