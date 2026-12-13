#!/usr/bin/env bash
# Checks that the published package's .d.ts files compile on TypeScript 5: on 5.2, the oldest version we support, and on
# the newest 5.9 (`pnpm test:types` checks the repo's own TypeScript). Each version compiles the files in test-types/
# with moduleResolution nodenext, which reads `exports`, and those in test-types/socket-properties/ as a program of their
# own. It also compiles test-types/commonjs/ as a CommonJS project without esModuleInterop and skipLibCheck, which
# resolves the package through `types` and `typesVersions`. Needs a built package: run `pnpm build` first.
set -euo pipefail

root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
# The oldest TypeScript we support (the .d.ts files use nothing older than this).
ts52="${TS52_VERSION:-5.2}"
# The newest TypeScript 5.9, the last 5.x line.
ts59="${TS59_VERSION:-5.9.3}"
# The newest @types/node on the 22 line (22.20.7 when this was written), which passes its own checks on TypeScript 5.2.
# Checked by compiling a file that imports node:fs on 5.2.2, from 22.16 up to 22.20.7. We deliberately do not set
# skipLibCheck, because that would also skip our own .d.ts files, which are what this script is here to check.
types_node="${TYPES_NODE_VERSION:-22.20.7}"

scratch="${RUNNER_TEMP:-$HOME/.cache/claude-scratch}"
mkdir -p "$scratch"
work="$(mktemp -d "$scratch/proxy-protocol-ts5.XXXXXX")"
trap 'rm -rf "$work"' EXIT

tarball="$(cd "$root" && npm pack --ignore-scripts --silent --pack-destination "$work")"

installed() { node -p "require('./node_modules/$1/package.json').version"; }

checked=()
for typescript in "$ts52" "$ts59"; do
  mkdir "$work/ts-$typescript"
  cd "$work/ts-$typescript"
  npm init -y > /dev/null
  npm install --ignore-scripts --no-audit --no-fund --no-package-lock --loglevel=error \
    "$work/$tarball" "typescript@$typescript" "@types/node@$types_node"
  version="$(installed typescript)"
  echo "TypeScript $version, @types/node $(installed @types/node)"

  mkdir -p src/commonjs src/socket-properties
  cp "$root"/test-types/*.ts src/
  cp "$root"/test-types/commonjs/*.ts src/commonjs/
  cp "$root"/test-types/socket-properties/*.ts src/socket-properties/
  echo "-- moduleResolution nodenext"
  npx --no-install tsc --noEmit --strict --target es2022 --types node --module nodenext --moduleResolution nodenext src/*.ts
  npx --no-install tsc --noEmit --strict --target es2022 --types node --module nodenext --moduleResolution nodenext \
    src/socket-properties/*.ts
  echo "-- module commonjs, without esModuleInterop and skipLibCheck"
  npx --no-install tsc --noEmit --strict --target es2022 --types node --module commonjs --moduleResolution node10 \
    --esModuleInterop false --skipLibCheck false src/commonjs/*.ts
  checked+=("$version")
done
echo "ok: the package compiles on TypeScript ${checked[*]}"
