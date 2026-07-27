#!/bin/sh
set -e

: "${ASTERISK_ACCOUNT:?ASTERISK_ACCOUNT is required}"
: "${ASTERISK_SIP_PASSWORD:?ASTERISK_SIP_PASSWORD is required}"
: "${ASTERISK_URI:?ASTERISK_URI is required}"
: "${ASTERISK_AMI_USERNAME:=diana}"
: "${ASTERISK_AMI_PASSWORD:=diana-ami-secret}"
: "${ASTERISK_AUDIOSOCKET_TARGET:=api:9092}"
: "${ASTERISK_TRUNK_ENDPOINT:=globalgo-trunk}"
: "${ASTERISK_CALLER_ID:=$ASTERISK_ACCOUNT}"
: "${ASTERISK_RTP_START:=10000}"
: "${ASTERISK_RTP_END:=10100}"
: "${ASTERISK_LOCAL_NET:=172.16.0.0/12}"
: "${TRANSFER_NUMBER:=}"

if [ -z "${ASTERISK_EXTERNAL_IP:-}" ]; then
  ASTERISK_EXTERNAL_IP="$(wget -qO- --timeout=5 https://api.ipify.org 2>/dev/null || true)"
fi
if [ -z "${ASTERISK_EXTERNAL_IP:-}" ]; then
  ASTERISK_EXTERNAL_IP="$(wget -qO- --timeout=5 https://ifconfig.me/ip 2>/dev/null || true)"
fi
if [ -z "${ASTERISK_EXTERNAL_IP:-}" ]; then
  ASTERISK_EXTERNAL_IP="127.0.0.1"
fi

export ASTERISK_ACCOUNT
export ASTERISK_SIP_PASSWORD
export ASTERISK_URI
export ASTERISK_AMI_USERNAME
export ASTERISK_AMI_PASSWORD
export ASTERISK_AUDIOSOCKET_TARGET
export ASTERISK_TRUNK_ENDPOINT
export ASTERISK_CALLER_ID
export ASTERISK_RTP_START
export ASTERISK_RTP_END
export ASTERISK_EXTERNAL_IP
export ASTERISK_LOCAL_NET
export TRANSFER_NUMBER

envsubst '${ASTERISK_ACCOUNT} ${ASTERISK_SIP_PASSWORD} ${ASTERISK_URI} ${ASTERISK_TRUNK_ENDPOINT} ${ASTERISK_CALLER_ID} ${ASTERISK_EXTERNAL_IP} ${ASTERISK_LOCAL_NET}' < /templates/pjsip.conf.template > /etc/asterisk/pjsip.conf
envsubst '${ASTERISK_AUDIOSOCKET_TARGET} ${ASTERISK_TRUNK_ENDPOINT} ${TRANSFER_NUMBER}' < /templates/extensions.conf.template > /etc/asterisk/extensions.conf
envsubst '${ASTERISK_AMI_USERNAME} ${ASTERISK_AMI_PASSWORD}' < /templates/manager.conf.template > /etc/asterisk/manager.conf
envsubst '${ASTERISK_RTP_START} ${ASTERISK_RTP_END}' < /templates/rtp.conf.template > /etc/asterisk/rtp.conf
# Fase A2: cola con espera (app_queue). El miembro operador se marca por el trunk
# via canal Local, por eso sustituimos TRANSFER_NUMBER y el endpoint del trunk.
envsubst '${TRANSFER_NUMBER} ${ASTERISK_TRUNK_ENDPOINT}' < /templates/queues.conf.template > /etc/asterisk/queues.conf
cp /templates/modules.conf.template /etc/asterisk/modules.conf

# Grabacion universal del puente: MixMonitor escribe aqui y la API (mismo volumen
# diana-storage montado en /app/storage) lo lee. Aseguramos el directorio padre;
# MixMonitor crea el subdir por fecha si el padre existe. Asterisk corre como root
# en este contenedor, asi que no hace falta chown.
mkdir -p /app/storage/recordings/bridge

exec asterisk -f -vvv
