#!/usr/bin/env bash
# Genera el bloque YAML de puertos RTP para el servicio asterisk de
# docker-stack.yml. Se usa porque Swarm SOLO admite mode:host con la sintaxis
# larga (una entrada por puerto): un rango corto tipo "10000-10159:.../udp"
# saldria por la routing mesh (ingress), que rompe el IP de origen y no sirve
# para media.
#
# Uso:  bash scripts/gen-rtp-ports.sh 10000 10159 > /tmp/rtp-ports.yml
#
# Regla de dimensionamiento (ver docs/plan-concurrencia.md):
#   Asterisk asigna los puertos en PARES (par=RTP, impar=RTCP).
#   pares = (fin - inicio + 1) / 2
#   llamada 100% IA  -> 1 par     llamada puenteada a operador -> 2 pares
#   inicio debe ser PAR y fin IMPAR, o se pierde un par en cada extremo.
set -euo pipefail

INICIO="${1:-10000}"
FIN="${2:-10159}"

if (( INICIO % 2 != 0 )); then echo "ERROR: el inicio ($INICIO) debe ser PAR" >&2; exit 1; fi
if (( FIN % 2 == 0 )); then echo "ERROR: el fin ($FIN) debe ser IMPAR" >&2; exit 1; fi
if (( FIN <= INICIO )); then echo "ERROR: fin debe ser mayor que inicio" >&2; exit 1; fi

PARES=$(( (FIN - INICIO + 1) / 2 ))
echo "      # --- RTP ${INICIO}-${FIN}: ${PARES} pares = ${PARES} llamadas IA simultaneas"
echo "      # (o $(( PARES / 2 )) puenteadas a operador). Generado con scripts/gen-rtp-ports.sh"
for ((p = INICIO; p <= FIN; p++)); do
  echo "      - target: ${p}"
  echo "        published: ${p}"
  echo "        protocol: udp"
  echo "        mode: host"
done
