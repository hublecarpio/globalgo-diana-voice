# DIANA — Arquitectura de punta a punta (informe técnico)

> Sistema de cobranza por voz con IA de **Global Go** (financiera peruana de créditos
> vehiculares). Bot telefónico + call center con transferencia a asesor humano,
> grabación, analítica y auditoría. Documento para revisión y propuesta de mejoras.
> Fecha: 2026-07-29.

---

## 1. Visión general

DIANA llama a clientes en mora, sostiene una conversación humana en español peruano
(guion por tramo de mora), valida identidad, captura compromisos de pago, y puede
**transferir la llamada a un asesor humano** (warm transfer) o encolar contactos en un
**call center** (marcación masiva → el primero que contesta pasa a un operador; el resto
espera con música). Todo queda **grabado, transcrito y auditado**.

Dos "cerebros" de conversación seleccionables por flag `VOICE_ORCHESTRATION_MODE`:
- **`generative`**: el modelo realtime de OpenAI conversa libremente siguiendo el prompt.
- **`flow`** (determinístico): el LLM solo **escucha y clasifica intención**; una máquina
  de estados decide qué **bloque de audio pre-renderizado** (voz clonada) se reproduce.
  Garantiza el guion "al pie de la letra".

---

## 2. Stack tecnológico

| Capa | Tecnología |
|---|---|
| API / backend | Node.js 20 (ESM, TypeScript), **Fastify 4** |
| ORM / DB | **Prisma 5** + **PostgreSQL 16** |
| Estado distribuido / cache / colas | **Redis 7** (ioredis) + **BullMQ** |
| Telefonía | **Asterisk 20** (PJSIP, AMI, AudioSocket, app_queue, MixMonitor, MOH) sobre trunk SIP |
| Voz IA (STT+LLM+TTS realtime) | **OpenAI Realtime API** (`gpt-realtime-2`, μ-law/pcm) por WebSocket |
| TTS de bloques / voz clonada | **Cartesia** (sonic); fallback OpenAI TTS / **edge-tts** |
| STT (pipeline legacy) | OpenAI `gpt-4o-mini-transcribe` / Deepgram nova-3 |
| Transcodificación audio | **ffmpeg-static** (WAV→MP3) |
| Mensajería | WhatsApp Cloud API / Twilio SMS (adapters por modo; email pendiente) |
| Dashboard | **React + Vite + TypeScript**, Design System GlobalGo, tiempo real por **SSE** |
| Contenedores | **Docker Swarm** + **Traefik** (TLS Let's Encrypt) |
| Auth | JWT (@fastify/jwt), bcrypt; RBAC por rol |

Dominios: dashboard `diana.globalgo.site`, API `dianaapi.globalgo.site`.
Registry de imágenes: Docker Hub `iamhuble` (`diana-api`, `diana-dashboard`, `diana-asterisk`).

---

## 3. Servicios (Docker Swarm — `docker-stack.yml`)

- **postgres** — datos persistentes (volumen `postgres-data`).
- **redis** — estado del bulk, presencia, cache de KPIs, locks, colas BullMQ (volumen `redis-data`).
- **api** — Fastify; expone REST + WS; corre el AudioSocket server (puerto 9092) y los workers
  (retry outbound, listener de eventos AMI, rollup de analítica). Volumen `diana-storage:/app/storage`.
  Traefik → `dianaapi.globalgo.site`.
- **asterisk** — central telefónica (PJSIP UDP 5060, RTP 10000–10010, AMI 5038). Monta
  `diana-storage:/app/storage` (compartido con api para grabaciones). Pinneado a un nodo.
- **dashboard** — nginx sirviendo el SPA React. Traefik → `diana.globalgo.site`.
- Redes: `diana` (interna overlay) y `web` (externa, Traefik).

---

## 4. Recorrido de una llamada de cobranza (punta a punta)

### 4.1 Originación
1. Se dispara una llamada (`POST /voice/calls/originate` o campaña bulk `POST /callcenter/campaigns`).
2. `voice-orchestrator.service` crea `VoiceSession` + `Call` (Prisma), elige **caller ID del pool
   de DIDs** (rotación round-robin / sticky-customer, para no quemar un número), y si el flag lo
   permite **pre-conecta** el WebSocket a OpenAI durante el ring (saludo casi instantáneo).
3. `ami.client.originateAsteriskCall` envía `Originate` por **AMI** a Asterisk. Canal:
   `Local/<num>@diana-local` que marca `PJSIP/<num>@globalgo-trunk`. Variable heredable
   `__DIANA_SESSION_ID` viaja al canal real del cliente (clave para la transferencia).
4. La app de Asterisk es **`AudioSocket(<sessionId>, api:9092)`** → abre un socket TCP hacia la API.

### 4.2 Conversación (audio bidireccional)
5. `asterisk/audiosocket.server.ts` recibe el socket, vincula el UUID→sesión, y crea una
   `RealtimeCallSession`.
6. **Audio del cliente** (μ-law 8 kHz, frames 20 ms) → gate de ruido (modo *signal*: pasa el audio
   íntegro, la limpieza la hace `far_field` de OpenAI) → se envía al **WebSocket de OpenAI Realtime**.
7. **Audio de DIANA**: OpenAI devuelve deltas de audio → `PacedPlayer` (prebuffer + reloj absoluto,
   evita cortes) → se escribe al socket de Asterisk → al cliente.
8. **Turn-taking**: `semantic_vad`; barge-in con `conversation.item.truncate` (si el cliente
   interrumpe, el modelo sabe cuánto se escuchó realmente).
9. **Modo flow**: OpenAI corre como *router* (solo tool `clasificar` → intent + slots). El
   `flow-engine` (máquina de estados: GANCHO→VALIDACIÓN→SITUACIÓN→ESCUCHA→¿SABES PAGAR?→PAGO
   VIVO→CIERRE) decide la acción; los bloques de guion se reproducen **pre-renderizados con la
   voz clonada** (tabla `ScriptBlock`, plantillas con placeholders materializadas por cliente).

### 4.3 Reglas de negocio en la llamada (validaciones)
- **Identidad por fecha de nacimiento antes de revelar deuda** (parser de fechas habladas + juez
  LLM de respaldo). Guion literal por tramo (1–4). Voto de confianza (1 vez). Manejo de "no me
  llamen", "¿eres robot?", enfermedad/desempleo, buzón. Herramientas: `validate_identity`,
  `register_promise`, `register_payment_claim`, `send_payment_link`, `escalate_human`,
  `transferir_humano`, `finalizar_llamada`, etc.

### 4.4 Transferencia / call center
- **Warm transfer** (`transferir_humano` o modo `screen_transfer`): DIANA valida y dice "te
  comunico con un asesor" → `redirectSessionToTarget` hace **AMI Redirect** del **canal real del
  cliente** (por `DIANA_SESSION_ID`) al contexto `[diana-transfer]` → `Dial(PJSIP/<operador>@trunk)`.
- **Call center bulk** (`transfer_first_answer` | `queue`): marca varios; el ganador (HSETNX
  atómico en Redis) o **todos** (modo queue) entran a `[diana-queue]` → **`Queue(diana-cobranza)`**
  con **música en espera**; el operador es **miembro** de la cola (`Local/<operador>@diana-agent-dial`).

### 4.5 Grabación y cierre
- **MixMonitor** en `[diana-transfer]` y `[diana-queue]` graba la conversación **asesor↔cliente**
  a `/app/storage/recordings/bridge/<fecha>/<sessionId>.wav` (volumen compartido). La parte de
  DIANA se graba aparte (`SessionRecorder`: inbound-raw / inbound-fed / outbound).
- Al finalizar: `finishVoiceSession` persiste resultado, duración, causa de colgado; los turnos
  quedan en `VoiceTurn`/`CallTurn` (transcripción).
- **Seguimiento multicanal**: si falla, dispara WhatsApp/SMS (patrón outbox con reintentos).

### 4.6 Auditoría y analítica
- `ami-events.ts` (listener AMI read-only) correlaciona canal→sesión y registra desenlaces reales
  (`DialEnd`, `Hangup` + causa, `BridgeEnter`) en `CallAttempt`/`CampaignRun`.
- Worker de **rollups incrementales** (`MetricRollup`) alimenta el dashboard de KPIs (cache Redis,
  SSE) sin golpear Postgres por request.

---

## 5. Mapa de rutas (API)

**Voz / llamada:** `POST /voice/calls/originate`, `/voice/calls/bulk`, `GET /voice/calls/bulk/:id`,
`/voice/sessions[/demo|/:id/turn|/:id/finish]`, `/voice/transcribe`, `/voice/synthesize`,
`/voice/config`, `/voice/*/status`.
**Grabación/transcripción:** `GET /voice/sessions/:id/recordings`, `/recording?kind=&format=wav|mp3`,
`/transcript?format=json|txt`.
**Call center:** `POST /callcenter/campaigns`, `/callcenter/test-bridge`, `/callcenter/warm-transfer`,
`GET /callcenter/campaigns[/:id]`, `/callcenter/calls`, WS `GET /voice/listen/:sessionId` (escucha en vivo).
**Analítica (plugin):** `GET /analytics/kpis`, `/timeseries`, `/distribution`, `/kpis-by-campaign`,
`/stream` (SSE).
**CRM/gestión:** `/customers*`, `/campaigns*` (batch dialer), `/promises*`, `/payment-claims`,
`/escalations*`, `/quality/reviews`, `/scripts*` (editor de guiones + audio), `/telephony/accounts`,
`/dashboard/*` (summary/operations/collections/quality/export CSV), `/logs/system`, `/outbox`,
`/portfolio/external` (cartera n8n), `/roles/permissions`, `/settings/holidays`.
**Integración IVR/herramientas:** `POST /retell/functions/*` (validate-identity, register-promise,
send-whatsapp/sms, escalate-human, get-payment-link, …), `POST /webhooks/retell`.
**Auth/health:** `POST /auth/login`, `GET /auth/me`, `/health`, `/ready`.

---

## 6. Modelo de datos (Prisma — tablas principales)

- **Cartera/CRM:** `Customer`, `TelephonyAccount`, `ProviderConfig`, `Holiday`, `User`, `RolePermission`.
- **Llamadas:** `Call`, `CallTurn`, `CallEvent`, `VoiceSession`, `VoiceTurn`.
- **Campañas/dialer:** `Campaign`, `CampaignCustomer` (batch dialer legacy), `CampaignRun`,
  `CallAttempt` (auditoría call center), `Agent`, `AgentSession` (base softphone).
- **Cobranza:** `PaymentPromise`, `PaymentClaim`, `HumanEscalation`.
- **Guiones:** `ScriptBlock`, `ScriptUsage`.
- **Analítica:** `MetricRollup`, `RollupCursor`.
- **Infra/traza:** `OutboxEvent`, `SystemLog`, `AuditLog`, `QualityReview`.
- Migraciones: init → voice_asterisk → campaign_batch_dialer → script_blocks →
  campaign_run_audit → callcenter_foundations.

---

## 7. Patrones y decisiones de arquitectura

- **Adapter por `MODE`** (SMS/WhatsApp/TTS/STT/AMI): cambiar proveedor sin tocar el resto.
- **Outbox + idempotencia** para efectos externos (WhatsApp/SMS, reintentos).
- **Redis como plano de estado** (ganador de carrera con HSETNX, presencia, cache, locks) → API
  multi-réplica.
- **Rollups incrementales + cache** en vez de queries directas → escala a alto volumen.
- **Asterisk = verdad telefónica**; la app orquesta y audita, no reimplementa telefonía.
- **Grabación no intrusiva** (MixMonitor es un tap; media G.711 sin transcodificar).
- **Feature flags** en `env` para todo lo sensible (orquestación, preconnect, gate, rollups, bulk mode).

---

## 8. Estado actual (implementado y validado en vivo)

✅ Bot de voz realtime (guion literal por tramo + validación de identidad + entendimiento LLM) ·
warm-transfer a operador (validado) · marcador bulk con carrera "primer contestado" ·
**cola con música en espera** · **grabación universal (DIANA + puente) descargable + transcripción
en CRM** · escucha en vivo (SSE/WS) · auditoría persistente · pool de DIDs con rotación ·
dashboard con KPIs en tiempo real · rebrand Design System GlobalGo.

## 9. Roadmap / pendientes (para cruzar y mejorar)

- **Softphone del agente** (WebRTC/SIP.js sobre Asterisk WSS + coturn) → discador **progresivo** y
  **predictivo** real (hoy el operador es un número externo). Requiere ampliar rango RTP / `network_mode: host`.
- **Conector con el core de GlobalGo** (no pasarela): sincronizar estado de deuda/pago del cliente
  (cuotas vencidas, pagó/al día) por API o feed n8n + webhook de pago.
- **Email** (Microsoft Graph / 365) como tercer canal de mensajería.
- **Cumplimiento**: cifrado de grabaciones en reposo + retención 2 años + consentimiento (Ley 29733).
- **Alertas** de uso/desempeño sobre los rollups.
- **Registry privado** (los repos de imágenes deben ser privados; código propietario).
- Módulo de **costos** descartado (lo maneja GlobalGo internamente).

## 10. Límites conocidos

- **Asterisk es instancia única** (pin a un nodo): la API escala horizontal, Asterisk no sin
  federación (Kamailio/OpenSIPS) — techo de escala de media/colas.
- Grabación del puente depende de volumen compartido en el mismo nodo (api+asterisk co-ubicados).
- Rango RTP actual (10000–10010) limita llamadas WebRTC simultáneas hasta ampliarlo.
