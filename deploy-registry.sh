#!/usr/bin/env bash
# Deploy des tools-registry Registry-Servers (Teil A) auf den zentralen Host.
#
# Baut lokal (tsc), scp't dist/ + Build-Kontext nach $HOST:$REMOTE_DIR und
# baut/recreatet den Container dort. scripts/ wird NICHT mitkopiert — der
# Container bind-mountet das Repo-scripts/-Verzeichnis direkt (siehe compose),
# sodass Script-Änderungen ohne Rebuild live ausgeliefert werden.
#
# Konfiguration via Env oder optionaler untracked .deploy.env:
#   HOST=<ssh-host> REGISTRY_REMOTE_DIR=<pfad> SCRIPTS_DIR=<host-pfad> ./deploy-registry.sh
# Wichtig: eigenes Verzeichnis je Dienst (siehe deploy-convert.sh) — nie dasselbe
# REMOTE_DIR für Registry und Convert verwenden.
set -euo pipefail

cd "$(dirname "$0")"

# Optionale lokale Defaults (untracked, z.B. HOST=..., REGISTRY_REMOTE_DIR=..., SCRIPTS_DIR=...).
[ -f ./.deploy.env ] && source ./.deploy.env

HOST="${HOST:?HOST nicht gesetzt — SSH-Zielhost der Registry (Env oder .deploy.env)}"
REMOTE_DIR="${REGISTRY_REMOTE_DIR:-${REMOTE_DIR:-tools-registry}}"
# Absoluter Pfad des Repo-scripts/-Verzeichnisses AUF DEM HOST. Pflicht beim ersten
# Deploy, weil der compose-Default ./scripts (relativ zu REMOTE_DIR) leer ist → Registry
# liefert leeren Katalog. Danach steht er in der Remote-.env und darf hier fehlen.
SCRIPTS_DIR="${SCRIPTS_DIR:-}"
if [ -z "${SCRIPTS_DIR}" ] && ! ssh "${HOST}" "grep -q '^SCRIPTS_DIR=.' ${REMOTE_DIR}/.env 2>/dev/null"; then
  echo "SCRIPTS_DIR nicht gesetzt und nicht in ${HOST}:${REMOTE_DIR}/.env — absoluter Host-Pfad zu tools-registry/scripts (Env oder .deploy.env)" >&2
  exit 1
fi

# Setzt KEY=VALUE in der Remote-.env, alle anderen Zeilen bleiben (früher wurde die
# .env neu geschrieben → TOOLS_REGISTRY_TOKEN weg, wenn er lokal nicht gesetzt war).
# Wert über stdin, damit er nicht in der Prozessliste des Hosts steht.
env_set() {
  printf '%s\n' "$2" | ssh "${HOST}" "cd ${REMOTE_DIR} && touch .env && v=\$(cat) && { grep -v '^$1=' .env || true; printf '$1=%s\n' \"\$v\"; } > .env.tmp && cat .env.tmp > .env && rm .env.tmp"
}

echo "→ gen:skill (SKILL.md aus scripts/*/manifest.yaml)"
npm run gen:skill >/dev/null

echo "→ build (tsc)"
npm run build >/dev/null

echo "→ scp build-kontext nach ${HOST}:${REMOTE_DIR}"
ssh "${HOST}" "mkdir -p ${REMOTE_DIR}"
scp -q package.json package-lock.json Dockerfile.registry "${HOST}:${REMOTE_DIR}/"
scp -q docker-compose.registry.yml "${HOST}:${REMOTE_DIR}/docker-compose.yml"
ssh "${HOST}" "rm -rf ${REMOTE_DIR}/dist"
scp -qr dist "${HOST}:${REMOTE_DIR}/dist"

echo "→ .env auf ${HOST}:${REMOTE_DIR} ergänzen (nur lokal gesetzte Werte, Rest bleibt)"
for k in SCRIPTS_DIR TOOLS_REGISTRY_TOKEN AI_REM_VERIFY_URL; do
  if [ -n "${!k:-}" ]; then env_set "$k" "${!k}"; fi
done

echo "→ docker compose up -d --build on ${HOST}"
ssh "${HOST}" "cd ${REMOTE_DIR} && docker compose up -d --build" 2>&1 \
  | grep -vE '^#[0-9]+ (CACHED|DONE|extracting|sha256|naming|exporting|transferring)' \
  | tail -20

echo "→ container status"
ssh "${HOST}" "docker ps --filter name=tools-registry --format 'table {{.Names}}\t{{.Status}}\t{{.Ports}}'"
