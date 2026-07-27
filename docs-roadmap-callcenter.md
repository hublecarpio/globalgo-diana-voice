# Roadmap Call Center DIANA — plan maestro (aprobado 2026-07-26)

Diseño escalable de la capa de "call center de operación" sobre el bot de voz DIANA
(ya funcionando: guion literal, validación de identidad, warm-transfer a operador,
bulk con puente, escucha en vivo, auditoría persistente, pool de DIDs).

## Decisiones transversales
- **Asterisk = verdad telefónica** (colas, MOH, media); Node orquesta y audita.
- **Redis = estado distribuido** (presencia de agentes, contadores de pacing, cache de KPIs, locks de líder) → habilita API multi-réplica.
- **Adapters por MODE** (como SMS/WhatsApp) para email y para el conector GlobalGo.
- Todo aditivo en Prisma; sin migración destructiva; cada fase despliega valor.

## Pista A — Operación de agentes
- A0 Fundaciones: estado en memoria → Redis; modelos Agent/AgentSession; parametrizar el puente (redirect → agente | cola | número externo).
- A1 Softphone WebRTC en la PC del agente (SIP.js + Asterisk WSS/TLS + coturn).
- A2 Cola con música en espera (app_queue).
- A3 Discador progresivo (1 llamada por agente libre).
- A4 Discador predictivo (pacing adaptativo AIMD, control de abandono).

Prerrequisitos duros: ampliar rango RTP (o network_mode: host) antes del softphone;
migrar estado en memoria a Redis; Asterisk única instancia = techo de escala (federación futura).

## Pista B — Analítica, costos y alertas
- B0 Fundaciones: rollups incrementales (MetricRollup/RollupCursor) + cache Redis → elimina el cuello de botella del dashboard actual.
- B1 KPIs en tiempo real (SSE): contacto, promesas, recuperación, cuelgues por franja.
- B2 Módulo de costos (tarifas por DID/destino, minutos, costo/llamada, proyección).
- B3 Alertas de uso y desempeño (motor de umbrales + badge de campana).

## Pista C — Email y cumplimiento (+ conector de pagos, al final)
- C1 Canal Email (tercer canal del fan-out).
- C2 Cumplimiento: inventario de grabaciones (CallRecording) → cifrado envelope → retención 2 años → consentimiento Ley 29733.
- C3 **Conector de pagos con el core de GlobalGo (NO pasarela)** — al final:
  - GlobalGo → DIANA: estado de pago/cuenta del cliente (pagó / al día) → DIANA valida y deja de llamar / marca promesa cumplida.
  - DIANA → GlobalGo: promesas y compromisos capturados en llamada.
  - DIANA consulta a GlobalGo: validar en vivo si el cliente está al día.
  - Adapter al core GlobalGo, idempotente, sobre el patrón outbox existente. GlobalGo valida el pago; DIANA solo intercambia el dato.

## Orden de ejecución aprobado
1. Fundaciones B0 + A0 (base + quick win dashboard).
2. A1 Softphone (prioridad del usuario) — requiere decisiones de infra (RTP/host, coturn).
3. B1 KPIs en paralelo.
4. A2 Cola → A3 Progresivo.
5. B2 Costos.
6. A4 Predictivo, B3 Alertas, C1 Email, C2 Cumplimiento.
7. C3 Conector de pagos GlobalGo (al final).

## Decisiones de infra pendientes (para la fase A1)
- Asterisk `network_mode: host` + rango RTP amplio.
- Montar coturn (TURN) en el stack para audio de agentes tras NAT.
- Objetivo de tasa de abandono para el predictivo (típico ≤3%).
