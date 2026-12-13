#!/usr/bin/env bash
# Installs a packed tarball into an empty directory with the npm of the Node.js on PATH, then runs the floor smoke
# scripts against it. Usage: scripts/floor-install.sh path/to/kldzj-proxy-protocol-2.0.0.tgz
set -euo pipefail

parent=$(cd "$(dirname "$1")" && pwd)
# pwd is / for a tarball at the root, and npm reads //x.tgz as a URL
tarball="${parent%/}/$(basename "$1")"
scripts=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
dir=$(mktemp -d)
trap 'rm -rf "$dir"' EXIT

echo "Node $(node --version), npm $(npm --version)"
cd "$dir"
npm init -y > /dev/null
npm install --ignore-scripts --no-audit --no-fund "$tarball"
cp "$scripts/floor-smoke.cjs" "$scripts/floor-smoke.mjs" .
# Each smoke exits 1 on any process warning.
node floor-smoke.cjs
node floor-smoke.mjs
