#!/usr/bin/env bash
# Deploy des tools-registry Stacks auf den zentralen Host: Registry-Server (Teil A)
# und Konvertier-Dienst tools-convert (Teil B) in einer docker-compose.yml.
#
# Baut lokal (tsc), scp't dist/ + scripts/ (mitgelieferte Scripts, landen im Image)
# + convert-service/ + Build-Kontext nach $HOST:$REMOTE_DIR und baut/recreatet dort.
# Eigene Scripts liegen im Volume bzw. in SCRIPTS_DIR und werden nie angefasst.
#
# Konfiguration via Env oder optionaler untracked .deploy.env:
#   HOST=<ssh-host> REGISTRY_REMOTE_DIR=<pfad> SCRIPTS_DIR=<host-pfad> ./deploy-registry.sh
set -euo pipefail

cd "$(dirname "$0")"

# Optionale lokale Defaults (untracked, z.B. HOST=..., REGISTRY_REMOTE_DIR=..., SCRIPTS_DIR=...).
[ -f ./.deploy.env ] && source ./.deploy.env

HOST="${HOST:?HOST nicht gesetzt — SSH-Zielhost der Registry (Env oder .deploy.env)}"
REMOTE_DIR="${REGISTRY_REMOTE_DIR:-${REMOTE_DIR:-tools-registry}}"
# SCRIPTS_DIR (optional): absoluter Host-Pfad für eigene Scripts (Ebene 2). Ohne ihn
# nutzt compose das Volume `user-scripts`; die mitgelieferten Scripts stecken im Image.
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
# Mitgelieferte Scripts = Build-Kontext fürs Image (nicht der Mount eigener Scripts).
ssh "${HOST}" "rm -rf ${REMOTE_DIR}/scripts"
scp -qr scripts "${HOST}:${REMOTE_DIR}/scripts"
scp -q docker-compose.registry.yml "${HOST}:${REMOTE_DIR}/docker-compose.yml"
# Compose laedt docker-compose.override.yml automatisch: bauen statt Docker-Hub-Images.
scp -q docker-compose.build.yml "${HOST}:${REMOTE_DIR}/docker-compose.override.yml"
ssh "${HOST}" "rm -rf ${REMOTE_DIR}/dist"
scp -qr dist "${HOST}:${REMOTE_DIR}/dist"
ssh "${HOST}" "mkdir -p ${REMOTE_DIR}/convert-service"
scp -q convert-service/server.py convert-service/theme.css convert-service/ocria_prompt.txt convert-service/Dockerfile \
       "${HOST}:${REMOTE_DIR}/convert-service/"

echo "→ .env auf ${HOST}:${REMOTE_DIR} ergänzen (nur lokal gesetzte Werte, Rest bleibt)"
for k in SCRIPTS_DIR TOOLS_REGISTRY_TOKEN AI_REM_VERIFY_URL CONVERT_TOKEN CONVERT_PORT TOOLS_CONVERT_URL OCR_URL OCR_MODEL OCR_API_KEY; do
  if [ -n "${!k:-}" ]; then env_set "$k" "${!k}"; fi
done

echo "→ docker compose up -d --build on ${HOST}"
ssh "${HOST}" "cd ${REMOTE_DIR} && docker compose up -d --build" 2>&1 \
  | grep -vE '^#[0-9]+ (CACHED|DONE|extracting|sha256|naming|exporting|transferring)' \
  | tail -20

echo "→ container status"
ssh "${HOST}" "docker ps --filter name=tools-registry --filter name=tools-convert --format 'table {{.Names}}\t{{.Status}}\t{{.Ports}}'"
