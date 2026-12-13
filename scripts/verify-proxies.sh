#!/usr/bin/env bash
# Checks the built package (dist/) behind real HAProxy, nginx and Traefik in Docker. Run `pnpm build` first.
#
#   bash scripts/verify-proxies.sh
#
# Generates a CA, a server and a client certificate into a temp dir, starts test/proxies/compose.yml under a project
# name of its own, and runs test/proxies/check.mjs, which prints a table of proxy, mode and result. Nothing is published
# to the host, and the containers and the network are removed on every exit. Exits 1 if any row fails.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
export PP_COMPOSE_FILE="$ROOT/test/proxies/compose.yml"
PP_PROJECT="pp-verify-$$-$(date +%s)"
export PP_PROJECT
export PP_CLIENT_CN="proxy-protocol-verify-client"

for tool in docker openssl node; do
  command -v "$tool" >/dev/null || { echo "verify-proxies: $tool is not installed" >&2; exit 1; }
done
docker compose version >/dev/null || { echo "verify-proxies: needs the docker compose plugin" >&2; exit 1; }
[[ -f "$ROOT/dist/index.js" ]] || { echo "verify-proxies: dist/ is missing, run pnpm build first" >&2; exit 1; }

compose() { docker compose -p "$PP_PROJECT" -f "$PP_COMPOSE_FILE" "$@"; }

CERTS="$(mktemp -d)"
export CERTS
STARTED=
cleanup() {
  local status=$?
  trap - EXIT INT TERM
  if [[ -n "$STARTED" ]]; then
    if [[ $status -ne 0 ]]; then
      echo "== the stack's last log lines" >&2
      compose logs --no-color --tail 15 app haproxy nginx traefik >&2 || true
    fi
    compose down --volumes --remove-orphans --timeout 2 >/dev/null 2>&1 || true
    local left
    left="$(docker ps -aq --filter "label=com.docker.compose.project=$PP_PROJECT")$(docker network ls -q --filter "label=com.docker.compose.project=$PP_PROJECT")"
    if [[ -n "$left" ]]; then
      echo "verify-proxies: $PP_PROJECT left containers or networks behind" >&2
      status=1
    else
      echo "removed $PP_PROJECT: no containers, networks or volumes left"
    fi
  fi
  rm -rf "$CERTS" "$CERTS.log"
  exit "$status"
}
trap cleanup EXIT INT TERM

# Test certificates, valid for two days. The CA's key is deleted once both are signed, and no key is ever printed. The
# containers run as other users, so every local user can read these throwaway keys until the run ends.
certificates() {
  cd "$CERTS"
  local ec=(-newkey ec -pkeyopt ec_paramgen_curve:prime256v1 -noenc)
  printf '[req]\ndistinguished_name = dn\nprompt = no\nx509_extensions = ca\n[dn]\nCN = proxy-protocol verify CA\n[ca]\nbasicConstraints = critical, CA:TRUE\nkeyUsage = critical, keyCertSign\nsubjectKeyIdentifier = hash\n' > ca.cnf
  openssl req -x509 -config ca.cnf "${ec[@]}" -days 2 -keyout ca.key -out ca.pem
  local name
  for name in server client; do
    local cn=proxies.test ext=$'extendedKeyUsage = serverAuth\nsubjectAltName = DNS:haproxy.test, DNS:nginx.test'
    if [[ $name == client ]]; then cn="$PP_CLIENT_CN" ext='extendedKeyUsage = clientAuth'; fi
    printf '[req]\ndistinguished_name = dn\nprompt = no\n[dn]\nCN = %s\n' "$cn" > "$name.cnf"
    printf '%s\n' "$ext" > "$name.ext"
    openssl req -new -config "$name.cnf" "${ec[@]}" -keyout "$name.key" -out "$name.csr"
    openssl x509 -req -in "$name.csr" -CA ca.pem -CAkey ca.key -set_serial "0x$(openssl rand -hex 8)" -days 2 \
      -extfile "$name.ext" -out "$name.crt"
  done
  cat server.crt server.key > server.pem
  rm -f ca.key ./*.cnf ./*.csr ./*.ext
  chmod 755 .
  chmod 644 ./*
}
# errexit is off in a command that `if` tests, so the status is taken this way
set +e
(set -e; certificates) > "$CERTS.log" 2>&1
made=$?
set -e
if [[ $made -ne 0 ]]; then
  cat "$CERTS.log" >&2
  rm -f "$CERTS.log"
  echo "verify-proxies: the certificates could not be made" >&2
  exit 1
fi
rm -f "$CERTS.log"

echo "== starting $PP_PROJECT"
STARTED=1
compose up --detach --quiet-pull
echo "== checks"
node "$ROOT/test/proxies/check.mjs"
