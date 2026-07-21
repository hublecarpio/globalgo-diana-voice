#!/usr/bin/env bash
# Despliegue de prueba: API + dashboard con bridge y escucha en vivo (9595ef6).
# Una sola llamada por pedido: retry worker apagado. Operador = 51992544801.
set -euo pipefail

TAG="9595ef6"

echo ">> Actualizando diana_api a ${TAG} (transfer=51992544801, retry OFF)..."
docker service update \
  --image "iamhuble/diana-api:${TAG}" \
  --env-add "TRANSFER_NUMBER=51992544801" \
  --env-add "OUTBOUND_RETRY_ENABLED=false" \
  diana_api

echo ">> Actualizando diana_dashboard a ${TAG}..."
docker service update \
  --image "iamhuble/diana-dashboard:${TAG}" \
  diana_dashboard

echo ">> Listo. API y dashboard desplegados en ${TAG}."
