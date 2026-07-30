# Integración: motor de voz realtime sobre DIANA

Este proyecto = **DIANA** (flujo de cobranzas de Global Go: tramos, identidad,
promesas, WhatsApp/SMS/Chatwoot, RBAC, compliance) **+ motor de voz realtime**
(OpenAI Realtime, speech-to-speech) que reemplaza el loop de voz original que
solo procesaba texto y caía a WhatsApp/SMS.

## Qué cambió respecto a DIANA original

| Antes (DIANA) | Ahora |
|---|---|
| AudioSocket solo procesaba **texto**; en llamada real solo saludaba y mandaba WhatsApp/SMS | AudioSocket **conversa en vivo**: audio bidireccional real |
| STT/LLM/TTS por turnos discretos (Edge/OpenAI) | **OpenAI Realtime** (un solo socket, streaming, barge-in) |
| Sin VAD ni reducción de ruido | VAD semántico + `noise_reduction near_field` |

**Todo lo demás de DIANA se conserva intacto**: Prisma, reglas de marcado,
tramos 1-4, validación de identidad, promesas, multicanal, auditoría, dashboard,
y el modo legacy (texto) sigue disponible con `VOICE_REALTIME_ENABLED=false`.

## Archivos nuevos / modificados

- `src/modules/voice/ulaw.ts` — codec G.711 μ-law ↔ slin (puente AudioSocket↔Realtime).
- `src/modules/voice/realtime-tools.ts` — instrucciones (usa `buildRetellPrompt` de DIANA),
  definición de tools y ejecución contra la lógica de negocio (`executeToolAction`),
  validación de identidad por fecha de nacimiento, persistencia de turnos.
- `src/modules/voice/realtime-session.ts` — puente OpenAI Realtime ↔ AudioSocket
  (barge-in, paced player, function-calls, transferencia, colgado).
- `src/modules/asterisk/audiosocket.server.ts` — enruta a realtime (o legacy si está apagado).
- `src/config/env.ts` + `.env.example` — variables del motor realtime.
- `src/modules/voice/voice-orchestrator.service.ts` — `executeToolAction` exportado.
- `docker-stack.yml` — despliegue Swarm.

## Cómo funciona en una llamada

1. `POST /voice/calls/originate` crea la `VoiceSession` y hace AMI Originate con
   `Application: AudioSocket, Data: <sessionId>,api:9092`.
2. Al contestar, Asterisk conecta el audio al servidor AudioSocket y envía el
   `sessionId` como UUID.
3. El servidor carga la sesión (cliente, tramo, llamada) y abre **OpenAI Realtime**
   con el prompt de cobranza de DIANA + las tools.
4. Audio del cliente (slin) → μ-law → Realtime; respuesta (μ-law) → slin → Asterisk.
5. Las function-calls de Realtime ejecutan acciones reales de DIANA:
   `validate_identity`, `register_promise`, `register_payment_claim`,
   `send_payment_link`, `mark_do_not_call`, `escalate_human`, `transferir_humano`,
   `finalizar_llamada`.
6. Si OpenAI no está disponible, cae al **seguimiento multicanal** de DIANA
   (`runFailedOutboundFollowUp`: WhatsApp + SMS + Chatwoot).

## Verificado

- `npm run build` → OK (sin errores TS).
- `npm test` → **33 tests** en verde.
- Pendiente: prueba de llamada real en el servidor (requiere SIP/OpenAI con cuota).

## Despliegue Swarm

Ver cabecera de `docker-stack.yml`. Resumen: build+push de las 3 imágenes a
`iamhuble`, etiquetar nodo `asterisk=true`, cargar `.env`, `docker stack deploy`.
