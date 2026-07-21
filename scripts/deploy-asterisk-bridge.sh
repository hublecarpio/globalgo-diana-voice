#!/usr/bin/env bash
# Actualiza el servicio Asterisk con el dialplan [diana-transfer] y el numero
# de operador. OJO: reinicia Asterisk (la registracion SIP cae unos segundos y
# cualquier llamada activa se corta). Hacerlo sin llamadas reales en curso.
set -euo pipefail

echo ">> Actualizando diana_asterisk (dialplan de transferencia + operador 51992544801)..."
docker service update \
  --image "iamhuble/diana-asterisk:9595ef6" \
  --env-add "TRANSFER_NUMBER=51992544801" \
  diana_asterisk

echo ">> Listo. Asterisk desplegado con [diana-transfer]. Espera ~15s a que registre el trunk SIP."
