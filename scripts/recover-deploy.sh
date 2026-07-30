#!/usr/bin/env bash
# Recupera el despliegue: reconstruye las 3 imagenes desde el codigo actual,
# las sube al registry iamhuble y actualiza los servicios. Un solo comando.
# El build de Asterisk tarda unos minutos (compila desde fuente).
set -euo pipefail
cd /root/APP_DIANA
TAG=$(git rev-parse --short HEAD)
echo ">> Construyendo imagenes tag ${TAG} ..."
docker build -t "iamhuble/diana-api:${TAG}" -t iamhuble/diana-api:prod .
docker build -t "iamhuble/diana-dashboard:${TAG}" -t iamhuble/diana-dashboard:prod \
  --build-arg VITE_API_URL=https://dianaapi.globalgo.site ./dashboard
docker build -t "iamhuble/diana-asterisk:${TAG}" -t iamhuble/diana-asterisk:prod ./asterisk

echo ">> Subiendo al registry iamhuble ..."
docker push "iamhuble/diana-api:${TAG}"
docker push "iamhuble/diana-dashboard:${TAG}"
docker push "iamhuble/diana-asterisk:${TAG}"

echo ">> Desplegando servicios ${TAG} ..."
docker service update --image "iamhuble/diana-api:${TAG}" \
  --env-add "TRANSFER_NUMBER=51992544801" --env-add "OUTBOUND_RETRY_ENABLED=false" diana_api
docker service update --image "iamhuble/diana-dashboard:${TAG}" diana_dashboard
docker service update --image "iamhuble/diana-asterisk:${TAG}" \
  --env-add "TRANSFER_NUMBER=51992544801" \
  --mount-add "type=volume,source=diana-storage,target=/app/storage" diana_asterisk

echo ">> Listo. Tag ${TAG} construido, en el registry y desplegado. Espera ~15s al trunk SIP."
