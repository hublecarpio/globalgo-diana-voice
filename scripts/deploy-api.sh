#!/usr/bin/env bash
# Actualiza solo el servicio API a la imagen indicada (arg 1), manteniendo
# operador y retry apagado para pruebas de una sola llamada.
set -euo pipefail
TAG="${1:?uso: deploy-api.sh <tag>}"
echo ">> Actualizando diana_api a ${TAG}..."
docker service update \
  --image "iamhuble/diana-api:${TAG}" \
  --env-add "TRANSFER_NUMBER=51992544801" \
  --env-add "OUTBOUND_RETRY_ENABLED=false" \
  diana_api
echo ">> Listo. diana_api en ${TAG}."
