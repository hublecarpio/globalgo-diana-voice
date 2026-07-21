# Cobertura DOCX vs prompt tecnico

Documento revisado: `Cobranzas GO bot DIANA.docx`.

Resultado: el prompt tecnico esta alineado en arquitectura, stack, Retell, PostgreSQL, dashboard, webhooks, promesas, WhatsApp mock, reglas de identidad, tramos, perfiles, objeciones, auditoria y trazabilidad. No es una copia literal del DOCX: es una ampliacion tecnica. Por eso una comparacion caracter por caracter no da igualdad.

## Diferencias funcionales encontradas

- El DOCX exige guiones palabra por palabra por tramo; el prompt original solo traia ganchos y reglas resumidas.
- El DOCX incluye SMS de respaldo junto con WhatsApp; el prompt original modelaba WhatsApp, no SMS.
- El DOCX pide discurso diferenciado por avance del credito: primeras cuotas, mitad del cronograma y ultimas cuotas.
- El DOCX pide manejo tecnico de llamadas trancadas: latencia maxima 1.5s, frases de relleno, silencio prolongado, reconexion en menos de 30s, A/B testing de ganchos y tracking por tipo de cuelgue.
- El DOCX pide metricas de impacto: bot vs cobranza manual, tiempo llamada-pago y clientes que salieron de mora.
- El DOCX pide piloto controlado de 100-200 clientes por 2 semanas con umbrales minimos.
- El DOCX menciona stack sugerido de voz/STT/NLU: ElevenLabs, Whisper/OpenAI o Deepgram, Wati/Chatwoot, Twilio/Infobip.
- Hay una diferencia de negocio: el prompt prohibe descuentos/condonaciones; el DOCX permite como ultima opcion pagar sin mora y pasar mora al final. Esto requiere validacion legal/negocio antes de automatizarse.

## Ajustes aplicados

- Se enriquecio `buildRetellPrompt` con el flujo de 8 pasos, guiones base por tramo, discurso por avance del credito y reglas de llamada trancada.
- Se agrego adapter mock de SMS y endpoint `/retell/functions/send-sms`.
- Se agregaron metricas de impacto como placeholders explicitos en dashboard hasta integrar core/pagos/manual baseline.
- Se documento la contradiccion de mora para que no se automatice sin autorizacion.

## Pendientes para produccion real

- Integrar Retell real y configurar voz/STT/NLU del proveedor.
- Configurar SMS real con Twilio o Infobip.
- Implementar workers BullMQ persistentes para reintentos, recordatorios y reconexion automatica.
- Integrar core de Global Go para cuotas pagadas/totales, pagos, comprobantes y salida de mora.
- Validar legalmente guiones, retencion de datos y politica de transparencia del bot.
