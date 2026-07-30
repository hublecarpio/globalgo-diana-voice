#!/usr/bin/env bash
# Despliega la tanda de grabacion universal + cola + descarga CRM (d6ee49e):
# API + dashboard + Asterisk (con dialplan de cola y MixMonitor) y monta el
# volumen compartido de grabaciones en Asterisk. Reinicia Asterisk (~15s SIP).
set -euo pipefail
TAG="${1:-d6ee49e}"

# Requiere que las imagenes ${TAG} esten en el registry (correr push-images.sh antes).
echo ">> API -> ${TAG} (operador + retry off)..."
docker service update \
  --image "iamhuble/diana-api:${TAG}" \
  --env-add "TRANSFER_NUMBER=51992544801" \
  --env-add "OUTBOUND_RETRY_ENABLED=false" \
  diana_api

echo ">> Dashboard -> ${TAG}..."
docker service update --image "iamhuble/diana-dashboard:${TAG}" diana_dashboard

echo ">> Asterisk -> ${TAG} + volumen de grabaciones + operador..."
docker service update \
  --image "iamhuble/diana-asterisk:${TAG}" \
  --env-add "TRANSFER_NUMBER=51992544801" \
  --mount-add "type=volume,source=diana-storage,target=/app/storage" \
  diana_asterisk

echo ">> Listo. Espera ~15s a que Asterisk registre el trunk SIP."
