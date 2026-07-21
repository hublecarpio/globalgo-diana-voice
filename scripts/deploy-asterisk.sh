#!/usr/bin/env bash
# Actualiza el servicio Asterisk a la imagen indicada (arg 1) con el numero de
# operador. Reinicia Asterisk (registro SIP cae ~15s). Sin llamadas en curso.
set -euo pipefail
TAG="${1:?uso: deploy-asterisk.sh <tag>}"
echo ">> Actualizando diana_asterisk a ${TAG}..."
docker service update \
  --image "iamhuble/diana-asterisk:${TAG}" \
  --env-add "TRANSFER_NUMBER=51992544801" \
  diana_asterisk
echo ">> Listo. Espera ~15s a que registre el trunk SIP."
