#!/usr/bin/env bash
# Sube las imagenes de DIANA al registry de Docker Hub (iamhuble).
# Uso: bash push-images.sh <tag>   (por defecto d6ee49e)
# Requiere estar logueado: docker login  (usuario iamhuble)
set -euo pipefail
TAG="${1:-d6ee49e}"

echo ">> Verificando login en Docker Hub..."
docker info 2>/dev/null | grep -i "Username:" || {
  echo "!! No hay sesion en Docker Hub. Corre:  docker login  (usuario iamhuble)"; exit 1;
}

for svc in api dashboard asterisk; do
  echo ">> push iamhuble/diana-${svc}:${TAG} ..."
  docker push "iamhuble/diana-${svc}:${TAG}"
done

echo ">> Listo. Imagenes ${TAG} en el registry iamhuble."
