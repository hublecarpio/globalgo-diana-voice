# DIANA — Auditoría técnica AS-IS (audio/RTP/OpenAI Realtime/transferencia/observabilidad)

> Auditoría de **solo lectura**, basada 100% en evidencia del código (`archivo:línea`).
> Realizada por 4 inspecciones especializadas en paralelo. **No se modificó código.**
> Fecha: 2026-07-30. Cuando algo no es demostrable con el código, se indica explícitamente.

---

## 0. Respuesta directa a la sospecha principal

**"Los frames se envían más rápido que tiempo real / audio acelerado / metálico" → REFUTADO por el código.**
El `PacedPlayer` (realtime) y el `sendSpeech` legacy pacean contra **reloj de pared** (`Date.now()`),
no contra un contador de frames libre. El total escrito por época está acotado por
`floor((now−clockStart)/20)` → es imposible adelantarse al tiempo real (evidencia: `realtime-session.ts:100-143`,
`audio-processing.ts:85-88`; legacy `audiosocket.server.ts:115-131`). El `BURST_CAP=5` solo permite
*ponerse al día* tras un stall del event loop. **No hay ningún bug de calidad de audio CRÍTICO demostrable.**
La cadena está coherente a **8 kHz de extremo a extremo** en producción (`VOICE_REALTIME_OUTPUT_FORMAT=pcmu`,
trunk `allow=alaw,ulaw`); el resampler 24k→8k está **inactivo** (solo corre si se usa `pcm16`).

**Los problemas reales están en otra parte:** barge-in del modo `flow`, doble `failover`, fugas de
descriptores AMI, split-brain Redis↔memoria, y ceguera de observabilidad. Detalle abajo.

---

## 1. ARQUITECTURA REAL (AS-IS)

### 1.1 Componentes y transporte

```
   PSTN / SIP trunk (ia.conecta-bit.com, alaw/ulaw 8kHz)
        │  SIP/RTP
        ▼
   ┌─────────────────────── Asterisk 20 (1 instancia, pin a nodo) ───────────────────────┐
   │  PJSIP (5060/UDP, RTP 10000-10010)  ·  AMI (5038)  ·  AudioSocket app                 │
   │  Dialplan: [from-provider] [diana-local] [diana-transfer] [diana-agent-dial]         │
   │            [diana-queue]  ·  app_queue (MOH default)  ·  MixMonitor (grabación puente)│
   └───────────┬───────────────────────────────┬───────────────────────────┬─────────────┘
     AudioSocket TCP (slin 8kHz,               │ AMI (Originate/Redirect/    │ AMI eventos
     320B/20ms) :9092                          │ Getvar/CoreShowChannels)    │ (Events:on)
        ▼                                       ▼                             ▼
   ┌────────────────────────── API Node/Fastify (escala horizontal) ──────────────────────┐
   │ audiosocket.server ─ RealtimeCallSession ─ PacedPlayer                                 │
   │        │                    │  (μ-law/pcm ↔ PCM16, gate, prebuffer, barge-in)          │
   │        │                    └── WebSocket ──► OpenAI Realtime API (gpt-realtime-2)      │
   │        │  flow: realtime-router (clasificar) + flow-engine (FSM) + bloques Cartesia    │
   │  ami.client · ami-events · bulk-dialer · callcenter.service · voice-orchestrator       │
   │  workers (setInterval): outbound-retry (outbox), analytics-rollup                      │
   └───────────┬───────────────────────┬──────────────────────────┬────────────────────────┘
               ▼                        ▼                          ▼
         PostgreSQL 16            Redis 7 (estado bulk,      Volumen diana-storage
         (Prisma)                 cache KPIs, locks)         (grabaciones, compartido)
```
Nota: **BullMQ está declarado pero es código muerto** (ver B-1); el "worker" real de reintentos es
un `setInterval` sobre `OutboxEvent` en DB.

### 1.2 Ciclo de vida de una llamada (secuencia real, con file:line)

```
originate (voice-orchestrator:170) ──AMI Originate Async:false (ami.client:188)──► Asterisk
   Local/<n>@diana-local  →  Dial(PJSIP/<n>@trunk)   [__DIANA_SESSION_ID heredable]
        │ (opcional) prepareRealtimeSession: WS OpenAI durante el ring
Asterisk contesta ──► AudioSocket TCP a :9092 (audiosocket.server:382)
   frame 0x01 (UUID) → attachAudioSocketToSession (:265) → RealtimeCallSession
   [bulk] notifyBulkSessionAttached (bulk-dialer:115): HSETNX winner → transfer|queue|hangup
   ── AUDIO ──
   cliente→ frame 0x10 → pushCallerAudio (realtime-session:321) → gate(signal) → μ-law → WS OpenAI
   OpenAI→ audio.delta → decode → PacedPlayer.enqueue (:80) → tick 20ms → socket.write (:134) →cliente
   barge-in: speech_started → (generative) truncate+flush+cancel (:504) | (flow) solo flush (:759)
   ── TRANSFERENCIA ──
   redirectSessionToTarget (ami.client:346) → findChannelForSession (Getvar serial, :264) →
   AMI Redirect del canal PJSIP real → [diana-transfer] (Dial operador) | [diana-queue] (Queue+MOH)
   MixMonitor graba el puente a /app/storage/recordings/bridge/<fecha>/<sessionId>.wav
   ── CIERRE ──
   0x00 recibido | socket close → end() (realtime-session:675) → finishVoiceSession → dispose recursos
   ami-events aplica desenlaces (DialEnd/Hangup/BridgeEnter) a CallAttempt/CampaignRun
```

Flujos reconstruidos en detalle en los reportes fuente:
`scratchpad/audit-audio-rtp.md`, `audit-openai-lifecycle.md`, `audit-transfer-leaks.md`, `audit-observability-latency.md`.

---

## 2. TABLA CONSOLIDADA DE HALLAZGOS

| ID | Prioridad | Componente | Archivo:Línea | Síntesis |
|---|---|---|---|---|
| **R-1** | 🔴 CRÍTICO | AMI/fugas | ami.client.ts:117,199 | Socket AMI no se cierra si `readAmiResponse` timeout/error (sin `finally`) → fuga de FDs |
| **T-1** | 🔴 CRÍTICO | Transferencia | bulk-dialer.ts:62,78,139 | Split-brain Redis↔memoria: la sesión no se registra → el bot atiende en vez de transferir |
| **T-2** | 🔴 CRÍTICO | Transferencia | audiosocket.server.ts:297-312 | Si el Redirect falla tras ganar la carrera, la campaña pierde su único puente al operador |
| **C-1** | 🔴 CRÍTICO | Concurrencia | bulk-dialer.ts:128 | La atomicidad del ganador (HSETNX) se pierde si una réplica degrada a memoria → doble/ningún puente |
| **H1** | 🔴 CRÍTICO | OpenAI/lifecycle | realtime-session.ts:353-365,621-636 | Doble `failover()` (handshakeTimeout + timer manual, sin guarda) → follow-up WhatsApp/SMS DUPLICADO al cliente |
| **H2** | 🔴 CRÍTICO | Barge-in (flow) | realtime-router.ts:550-608,759-781 | Audio de "generación vieja" se reproduce tras el barge-in (enqueue tardío sin token de generación) |
| **OBS-01** | 🔴 CRÍTICO | Observabilidad | realtime-session.ts:449-452 | En modo flow (el que sirve audio real) el TTFB nunca se mide → `ttfb.count=0` siempre |
| **OBS-02** | 🔴 CRÍTICO | Observabilidad | logger.ts:4-6 | Sin exportador de métricas (Prom/OTel); telemetría de voz = pino a stdout, efímera, no persistida |
| **R-5** | 🟠 IMPORTANTE¹ | Redis | config/redis.ts:31,46 | ioredis abandona reconexión tras 5 intentos → fallback a memoria PERMANENTE (raíz de C-1/T-1) |
| **B-2** | 🟠 IMPORTANTE | Distribuido | voice-orchestrator.ts:768-824 | Poller de reintentos sin claim atómico → llamadas duplicadas en multi-réplica |
| **B-1** | 🟠 IMPORTANTE | Infra | infrastructure/queue/queues.ts | BullMQ es código muerto (0 imports, 0 workers) — falsa "cola con reintentos" |
| **H3** | 🟠 IMPORTANTE | Concurrencia (flow) | realtime-router.ts:789-835 | Doble procesamiento de clasificación con `call_id` null → FSM avanza 2×, tools duplicados |
| **H4** | 🟠 IMPORTANTE | OpenAI/lifecycle | realtime-session.ts:606-619 | `afterFarewell` sin guarda → múltiples `setInterval` concurrentes |
| **H6** | 🟠 IMPORTANTE | OpenAI/lifecycle | realtime-session.ts:350-384 | Sin heartbeat/ping ni idle-timeout del WS → TCP half-open deja la llamada colgada |
| **H7** | 🟠 IMPORTANTE | OpenAI/lifecycle | realtime-session.ts:373-383 | Sin reconexión a OpenAI: un blip de red corta la llamada |
| **T-3** | 🟠 IMPORTANTE | Transferencia | audiosocket.server.ts:243-376 | Audio cruzado (STT/TTS) entre el attach 0x01 y el Redirect efectivo |
| **T-4** | 🟠 IMPORTANTE | Transferencia | ami.client.ts:264-294 | Detección de canal por Getvar serial: lenta/frágil, escala mal, puede no hallar el canal |
| **R-2** | 🟠 IMPORTANTE | Fugas | ami-events.ts:65,109 | Map `channelToSession` sin cota si se pierden `Hangup` (reconexión) → fuga de memoria |
| **R-3** | 🟠 IMPORTANTE | Fugas | main.ts (ausencia) | Sin shutdown ordenado (SIGTERM): no se cierran AMI/AudioSocket/Redis/timers en redeploy |
| **C-2** | 🟠 IMPORTANTE | Distribuido | callcenter.service.ts:71 | Estado de campaña en Map por-réplica: reconciliación solo en la réplica dueña |
| **C-3** | 🟠 IMPORTANTE | Distribuido | bulk-dialer.ts:35,82 | TTL de claves bulk (15 min) vs esperas largas en cola → cliente cae al bot |
| **OBS-03** | 🟠 IMPORTANTE | Observabilidad | realtime-session.ts:437,446 | Línea de tiempo incompleta: sin anclas de primer audio usuario, speech_started, STT, primer frame |
| **OBS-04** | 🟠 IMPORTANTE | Observabilidad | voice-orchestrator.ts:141,268 | `startedAt`/`connectedAt` existen pero nunca se diferencian: sin latencia de establecimiento |
| **OBS-05** | 🟠 IMPORTANTE | Observabilidad | openai-audio.service.ts | STT/TTS legacy sin desglose por etapa (solo `latencyMs` combinado) |
| **OBS-06** | 🟠 IMPORTANTE | Observabilidad | realtime-session.ts:60-189 | Sin jitter/packet-loss del audio entrante ni muestreo de profundidad de cola |
| **OBS-10** | 🟠 IMPORTANTE | Observabilidad | (proceso) | Sin muestreo memoria/CPU/event-loop; un event-loop saturado degrada el pacing 20ms sin señal |
| **F1** | 🟡 MENOR | Audio | realtime-session.ts:126-142 | `tick` padea con silencio un frame parcial <320B en underrun → posible microcorte ~20ms |
| **F2/H8** | 🟡 MENOR | Audio/OpenAI | audio-processing.ts:69-76 | `computeAudioEndMs` mezcla baseline encolado vs escrito → `audio_end_ms=0` en solape de items |
| **F3** | 🟡 MENOR (inactivo) | Audio | audio-processing.ts:27-51 | `resamplePcm16` es filtro de caja (anti-alias pobre); solo si se usa `pcm16` |
| **F5** | 🟡 CONDICIONAL | Config | audiosocket.server.ts:243-250 | No valida `length==320` ni sample rate; si se habilita códec wideband → audio 2× acelerado/metálico |
| **H5** | 🟡 MENOR | OpenAI/lifecycle | realtime-session.ts:615-617 | `setTimeout(500)` final de `afterFarewell` no rastreado (fuga ≤500ms) |
| **H9** | 🟡 MENOR | OpenAI/lifecycle | realtime-session.ts:592-604 | Audio ya escrito al socket suena tras barge-in (~100-200ms, límite inherente de AudioSocket) |
| **H10** | 🟡 MENOR | Concurrencia | realtime-session.ts:372 | `onMessage` no serializa handlers async (bajo riesgo salvo burst con H3) |
| **H11** | 🟡 MENOR | OpenAI/lifecycle | realtime-session.ts:592-604 | `pendingEnd` acoplado a recibir otro `response.done` → cuelgue diferido si el modelo no responde |
| **T-5** | 🟡 MENOR | Transferencia | audiosocket.server.ts:297-311 | Sin `socket.end()` explícito en transfer/queue (depende de que Asterisk cierre) |
| **R-4** | 🟡 MENOR | Métrica | audiosocket.server.ts:385 | `connections` se incrementa pero nunca decrementa → gauge engañoso |
| **R-6** | 🟡 MENOR | Higiene | src/modules/voice/*.bak* | 5 archivos `.bak` versionados (código muerto) |
| **OBS-07/08/09** | 🟡 MENOR | Observabilidad | varios | Sin duración/handshake de WS; `SessionRecorder` sin duración; doble clave de correlación sessionId↔traceId |

¹ R-5 lo marcó el auditor como MENOR, pero es la **causa raíz** de C-1 y T-1 (CRÍTICOS); lo elevo a IMPORTANTE-alto en el plan.

---

## 3. PROBLEMAS CRÍTICOS (formato completo)

### R-1 — Fuga de descriptores AMI en timeout/error
- **Archivo:Línea:** ami.client.ts:117 (`connectAmi`), :199 (`originateAsteriskCall`) · **Función:** connectAmi / originateAsteriskCall
- **Descripción:** `await readAmiResponse(socket)` sin `try/finally`; si rechaza (timeout/err), no se ejecutan `Logoff`+`socket.end()`.
- **Por qué:** los `socket.end()` están en el happy-path, no en `finally`.
- **Consecuencias:** con `Async:false` y timeouts de hasta 55s, bajo carga bulk o trunk lento se acumulan sockets `ESTABLISHED` hasta agotar FDs → el proceso deja de originar/redirigir.
- **Cómo corregir:** envolver en `try { … } finally { socket.destroy() }` en ambas funciones.
- **Riesgo de modificar:** bajo (solo garantiza cierre en error).
- **Pruebas:** mock de socket que no responde → assert `destroy` llamado; prueba de estrés contando FDs.

### T-1 — Split-brain Redis↔memoria: el bot atiende en vez de transferir
- **Archivo:Línea:** bulk-dialer.ts:62 (`createBulkGroup`), :78 (`registerBulkSession`), :139 (`notifyBulkSessionAttached`)
- **Descripción:** si el grupo se creó en Redis y luego `getRedis()` cae a memoria, `groups.get(groupId)` es `undefined` → no registra la sesión → `notify` devuelve `null` → no hay transferencia.
- **Consecuencias:** el cliente que contesta una campaña es atendido por DIANA (o cae) en vez de pasar al operador, **silenciosamente**. Sin reintento ni alarma.
- **Cómo corregir:** fuente única de verdad — Redis obligatorio (fail-fast) para campañas, o auto-heal (crear grupo en memoria si falta). Ligado a R-5.
- **Riesgo:** medio (cambia la semántica de degradación).
- **Pruebas:** `getRedis` que devuelve cliente en create y null en notify → la decisión no debe perderse.

### T-2 — Redirect fallido pierde el puente de toda la campaña
- **Archivo:Línea:** audiosocket.server.ts:297-312 · bulk-dialer.ts:128-130
- **Descripción:** el ganador se fija (`winner`+`done=1`) ANTES del redirect; si `redirectSessionToOperator` devuelve `ok:false`, los demás reciben `hangup` y nadie reemplaza al ganador fallido.
- **Consecuencias:** el ganador queda con el bot/cortado y ningún otro cliente llega al operador → se pierde la "llamada buena" de la campaña.
- **Cómo corregir:** tratar el fallo como no-ganador (HDEL winner/done para permitir otro), o reintentar con backoff, o colgar limpio + alarma.
- **Riesgo:** medio (revertir ganador introduce segunda carrera; requiere idempotencia).
- **Pruebas:** mock redirect→ok:false; otro miembro debe poder ganar o el cliente se cuelga.

### C-1 — Atomicidad del ganador condicionada a Redis
- **Archivo:Línea:** bulk-dialer.ts:128 · **Descripción:** `HSETNX winner` es atómico SOLO si todas las réplicas usan Redis; si una degrada a memoria (R-5), cada una tiene su "ganador" → 2 transferencias o ninguna.
- **Consecuencias:** doble puente al operador o pérdida del puente (split-brain).
- **Cómo corregir:** Redis obligatorio para `transfer_first_answer` en producción multi-réplica; nunca mezclar memoria y Redis en una campaña.
- **Riesgo:** medio. **Pruebas:** dos "réplicas" (una Redis, otra memoria), mismo grupo → un solo winner.

### H1 — Doble `failover()` → follow-up multicanal duplicado al cliente
- **Archivo:Línea:** realtime-session.ts:353-365 (handshakeTimeout + timer manual, mismo valor) + :373-377 (on error) + :621-636 (`failover` sin guarda)
- **Descripción:** en un timeout/caída del WS, el `handshakeTimeout` del `ws`, el `setTimeout` manual y el evento `error` disparan `failover()` 2-3 veces; `failover` no verifica reentrancia y ejecuta `runFailedOutboundFollowUp` (WhatsApp/SMS + marca `TECHNICAL_ERROR`) **sin idempotencia** (voice-orchestrator.ts:637-662).
- **Consecuencias:** el cliente recibe mensajes duplicados y corren 2 flujos de DB en carrera.
- **Cómo corregir:** guarda `if (this.failingOver||this.closed) return; this.failingOver=true;`; eliminar el `setTimeout` manual redundante (usar solo `handshakeTimeout`); `clearTimeout` en `close`.
- **Riesgo:** bajo. **Pruebas:** WS que nunca abre + error/close consecutivos → `runFailedOutboundFollowUp` UNA vez.

### H2 — Barge-in en flow no detiene TODO (audio de generación vieja)
- **Archivo:Línea:** realtime-router.ts:550-608 (`applyFlowActions`: `await getActiveBlock`/`synthesize` → `enqueuePcm`), :759-781 (`onSpeechStarted` solo `flushPlayback`)
- **Descripción:** el barge-in en flow solo vacía la cola; pero `dispatch()` tiene promesas en vuelo (DB/TTS) que al resolver encolan PCM sin comprobar si hubo barge-in. No hay token de generación.
- **Consecuencias:** 100-1500 ms después del barge-in arranca el bloque cancelado, pisando al cliente.
- **Cómo corregir:** `epoch`/`generationId`: `flushPlayback()` incrementa el epoch; `dispatch` captura el epoch y `enqueuePcm` descarta si cambió (o `shouldAbort()` tras cada `await`).
- **Riesgo:** medio (propagar epoch a `applyFlowActions` sin romper sus tests puros).
- **Pruebas:** `getActiveBlock`/`synthesize` con delay; `onSpeechStarted` durante el await → `enqueuePcm` NO se invoca.

### OBS-01 — TTFB no se mide en modo flow (el modo de producción)
- **Archivo:Línea:** realtime-session.ts:449-452 (`if(!flowMode)` descarta deltas), :491-493 (TTFB)
- **Descripción:** el TTFB solo se calcula en `onAudioDelta`, que no corre en flow (los deltas se descartan; el audio sale de bloques). `ttfb.count=0` siempre en flow.
- **Consecuencias:** el modo que sirve audio real al cliente no tiene ninguna métrica de latencia percibida.
- **Cómo corregir:** sellar en el primer `enqueuePcm` tras `turnStartedAt` (realtime-router.ts:571,591,603) y registrarlo como TTFB de flow.
- **Riesgo:** bajo. **Pruebas:** router simulando speech_stopped→enqueue; sample>0.

### OBS-02 — Sin exportador de métricas; telemetría efímera
- **Archivo:Línea:** config/logger.ts:4-6 · realtime-session.ts:689-697
- **Descripción:** pino desnudo a stdout; el pipeline de voz nunca escribe a `systemLog`; toda la telemetría (fluency/flow/playback/TTFB) es una línea al cierre. Sin Prom/OTel/statsd.
- **Consecuencias:** imposible alertar, percentiles agregados, dashboards de latencia, o reconstruir una llamada por `traceId`.
- **Cómo corregir:** registry `prom-client` (histogramas ttfb/turn/playback, counters barge-in/underrun) + endpoint `/metrics`; emitir en `fluencySummary()`. Mínimo: volcar `fluency`/`flow` a `systemLog` con el `debugTraceId`.
- **Riesgo:** bajo/medio. **Pruebas:** `/metrics` expone las series tras una sesión simulada.

---

## 4. PROBLEMAS IMPORTANTES (resumen; detalle completo en scratchpad/audit-*.md)

- **R-5** (redis.ts:31,46): reconexión abandonada tras 5 intentos → fallback a memoria permanente. **Raíz de C-1/T-1.** Fix: reconexión indefinida con backoff, o re-`connect()` en `getRedis` si status `end/close`.
- **B-2** (voice-orchestrator.ts:768-824): poller de reintentos sin claim atómico → duplicados multi-réplica. Fix: `updateMany where status=PENDING set PROCESSING` y procesar solo filas afectadas, o `FOR UPDATE SKIP LOCKED`.
- **B-1** (queues.ts): BullMQ dead code. Fix: eliminarlo, o cablearlo con Workers + cierre.
- **H3** (realtime-router.ts:789-835): doble clasificación con `call_id` null. Fix: dedupe por `response.id` aunque no haya `call_id`.
- **H4** (realtime-session.ts:606-619): `afterFarewell` múltiples `setInterval`. Fix: guarda `if(this.farewellPoll) return;` + limpiar en `end()`.
- **H6/H7** (realtime-session.ts:350-384): sin heartbeat ni reconexión al WS de OpenAI. Fix: `ws.ping()` con timeout de pong; reconexión con backoff si `attached && !closed`.
- **T-3** (audiosocket.server.ts:243-376): audio cruzado antes del transfer. Fix: bandera "transfiriendo" al recibir 0x01 de sesión bulk, ignorar 0x10 hasta resolver.
- **T-4** (ami.client.ts:264-294): detección de canal por Getvar serial. Fix: índice inverso `session→channel` desde el listener AMI (ami-events.ts:65).
- **R-2** (ami-events.ts:65,109): Map sin cota. Fix: TTL/LRU + limpieza al reconectar.
- **R-3** (main.ts): sin shutdown ordenado. Fix: handler SIGTERM que cierre Fastify (drenaje), AudioSocket, AMI listener, Redis.
- **C-2** (callcenter.service.ts:71): estado de campaña en memoria por-réplica. Fix: reconciliación idempotente desde Redis+DB.
- **C-3** (bulk-dialer.ts:35): TTL 15min vs esperas largas. Fix: TTL configurable coherente con ring+cola; refrescar en eventos.
- **OBS-03/04/05/06/10**: línea de tiempo incompleta, sin latencia de establecimiento, STT/TTS legacy sin desglose, sin jitter/packet-loss/cola, sin memoria/CPU/event-loop. Fix: sellar timestamps en los puntos indicados + sampler global.

---

## 5. PROBLEMAS MENORES

F1 (padding en underrun), F2/H8 (`audio_end_ms` baseline mixto), F3 (resample box filter, inactivo),
H5 (timeout no rastreado), H9 (residual de socket inherente), H10 (onMessage no serializado),
H11 (pendingEnd acoplado), T-5 (sin socket.end en transfer), R-4 (contador connections),
R-6 (.bak versionados), OBS-07/08/09 (WS sin duración, recorder sin duración, doble clave de correlación).
Detalle con Cómo/Riesgo/Pruebas en los reportes fuente.

**F5 (condicional, importante de vigilar):** el código asume slin 8 kHz sin validar `length==320`. Hoy es
seguro (trunk narrowband). Si algún día se habilita G.722/Opus 16 kHz en `pjsip.conf`, AudioSocket
entregaría 640B/20ms tratados como 8 kHz → **audio 2× acelerado/metálico**. Es la única causa plausible
del síntoma reportado — verificar en el PBX real que el códec negociado sea alaw/ulaw y alertar si
`length !== 320`.

---

## 6. PLAN DE CORRECCIÓN PRIORIZADO + ORDEN + IMPACTO

**Fase 1 — Estabilidad y fugas (bajo riesgo, alto impacto):**
1. R-1 (try/finally sockets AMI) — *impacto: elimina agotamiento de FDs bajo carga.* Riesgo regresión: muy bajo.
2. H1 (guarda en failover + quitar timeout duplicado) — *impacto: no más mensajes duplicados al cliente.* Muy bajo.
3. H4 + H5 (guardas de timers en afterFarewell) — *impacto: sin timers colgados.* Muy bajo.
4. R-6 (borrar .bak), R-4 (gauge connections) — higiene. Nulo.

**Fase 2 — Barge-in y experiencia de audio flow (medio riesgo, alto impacto UX):**
5. H2 (epoch de generación en el router) — *impacto: barge-in real en flow, no pisa al cliente.* Riesgo: medio (tests de `applyFlowActions`).
6. H3 (dedupe sin call_id) — *impacto: sin tools/audio duplicados.* Bajo.
7. F1 + F2/H8 (padding/underrun y baseline de audio_end_ms) — *impacto: menos microcortes; truncate correcto.* Bajo-medio.

**Fase 3 — Resiliencia distribuida (medio riesgo, alto impacto en fiabilidad):**
8. R-5 (reconexión Redis indefinida) — *raíz de C-1/T-1.* Medio.
9. C-1 + T-1 (Redis obligatorio/fail-fast por campaña) — *impacto: sin split-brain de transferencia.* Medio.
10. T-2 (redirect fallido no mata la campaña) — *impacto: no se pierde el puente.* Medio.
11. B-2 (claim atómico del outbox) — *impacto: sin reintentos duplicados multi-réplica.* Medio.
12. R-3 (shutdown ordenado) — *impacto: redeploys limpios.* Bajo-medio.

**Fase 4 — Robustez telefonía/red (medio riesgo):**
13. T-3 (bloquear audio antes del transfer), T-4 (índice inverso de canal), H6 (heartbeat WS), C-3 (TTL cola).
14. H7 (reconexión OpenAI) — *impacto alto en resiliencia, riesgo medio-alto* → evaluar costo/beneficio.

**Fase 5 — Observabilidad (bajo riesgo, habilitador de todo lo demás):**
15. OBS-01 (TTFB en flow), OBS-03/04 (anclas de línea de tiempo), OBS-06/10 (jitter/cola/proceso).
16. OBS-02 (exportador Prometheus + `/metrics`) + OBS-09 (traceId en logs de voz).
17. B-1 (eliminar BullMQ o cablearlo).

**Fase 6 — Higiene condicional:** F5 (validar `length==320` + alerta), F3 (mejor resampler si se migra a pcm16), H10/H11.

---

## 7. ARCHIVOS A MODIFICAR (por fase)

- **Fase 1:** `src/modules/asterisk/ami.client.ts`, `src/modules/voice/realtime-session.ts`, `src/modules/audiosocket.server.ts`, borrar `src/modules/voice/*.bak*`.
- **Fase 2:** `src/modules/voice/realtime-router.ts`, `src/modules/voice/flow.types.ts` (deps con `shouldAbort`), `src/modules/voice/audio-processing.ts`, `realtime-session.ts`.
- **Fase 3:** `src/config/redis.ts`, `src/modules/voice/bulk-dialer.ts`, `src/modules/asterisk/audiosocket.server.ts`, `src/modules/voice/voice-orchestrator.service.ts`, `src/main.ts`.
- **Fase 4:** `src/modules/asterisk/audiosocket.server.ts`, `ami.client.ts`, `ami-events.ts`, `realtime-session.ts`.
- **Fase 5:** `src/config/logger.ts` (o nuevo `src/config/metrics.ts`), `realtime-session.ts`, `realtime-router.ts`, `openai-audio.service.ts`, `voice-orchestrator.service.ts`, `src/app.ts` (`/metrics`).
- **Fase 6:** `asterisk/templates/*`, `audio-processing.ts`.

---

## 8. RIESGO DE REGRESIÓN

- **Ruta caliente de audio** (`PacedPlayer.tick`, `pushCallerAudio`): cualquier cambio (F1, OBS-06) debe usar acumuladores O(1), NUNCA logs por frame; cubrir con tests de invariante `writtenBytes`/`audio_end_ms`.
- **Barge-in flow (H2):** el epoch debe propagarse a `applyFlowActions` (hoy función pura testeada) vía callback `shouldAbort()` para no romper sus 40+ tests.
- **Redis fail-fast (C-1/T-1/R-5):** cambia el contrato de degradación; puede romper dev/tests que asumen fallback a memoria — gatear por env `NODE_ENV`.
- **Reconexión OpenAI (H7):** re-sincronizar `session.update`/`currentItemId`/greeting es delicado; mayor riesgo de la lista.
- **Shutdown ordenado (R-3):** ordenar el drenaje para no cortar llamadas activas de golpe.
- Todo lo demás (guardas, dedupe, timestamps, /metrics) es aditivo y de bajo riesgo.

---

## 9. ESTRATEGIA DE PRUEBAS

- **Unit** (vitest, ya hay 329): guardas de reentrancia (failover/afterFarewell una sola vez); dedupe con call_id null; epoch de barge-in (enqueue no se llama tras flush); `computeAudioEndMs` con solape; `pickCallerId`/pacing con clock fake y deltas no alineados a 320; claim atómico del outbox con 2 pollers.
- **Integración** (app.inject + mocks prisma/redis): split-brain (create Redis / notify null); redirect→ok:false; `/metrics` expone series; shutdown SIGTERM cierra sockets.
- **Carga/estrés** (fuera de CI): campaña bulk con trunk lento contando FDs (R-1); N canales para latencia de `findChannelForSession` (T-4); event-loop bajo carga vs underruns (OBS-10).
- **PBX real (staging):** F5 (assert `length==320` del primer 0x10); barge-in en flow con bloque en vuelo; transferencia con Redirect fallido; half-open del WS (H6).
- **Regresión de audio:** grabar 10 llamadas antes/después y comparar espectro/SNR + escucha ciega (ya definido en el brief §16).

---

## 10. CHECKLIST PARA PRODUCCIÓN

- [ ] R-1 corregido (sockets AMI en `finally`) + prueba de FDs bajo carga.
- [ ] H1 corregido (failover idempotente, un solo timeout) — verificado follow-up único.
- [ ] Redis **obligatorio** para campañas en multi-réplica (C-1/T-1/R-5) o documentado mono-réplica.
- [ ] B-2 con claim atómico (o confirmado single-worker) — sin reintentos duplicados.
- [ ] H2 epoch de barge-in en flow — barge-in real verificado en PBX.
- [ ] Shutdown SIGTERM ordenado (R-3) para rolling updates sin cortar llamadas.
- [ ] Códec del trunk confirmado narrowband (alaw/ulaw) + alerta si `length!=320` (F5).
- [ ] Heartbeat del WS OpenAI (H6) o watchdog de inactividad.
- [ ] `/metrics` (Prometheus) con TTFB (incl. flow), turn, playback, barge-in, underrun, jitter (OBS-01/02/03/06).
- [ ] `traceId` en logs de voz (OBS-09) → reconstrucción por `/debug/trace`.
- [ ] BullMQ eliminado o cableado (B-1).
- [ ] Imágenes en registry privado + shutdown/health probados.
- [ ] `.bak` eliminados del repo (R-6).

---

## 11. Lo que se verificó CORRECTO (no tocar)

Pacing contra reloj de pared (no acelera) · coherencia 8 kHz e2e en producción · silencio μ-law 0xff ·
gate modo `signal` no altera el audio al modelo · barge-in **generative** sí detiene todo (suppress+flush+truncate+cancel) ·
`flush()` resincroniza `enqueued=written` · listeners `ws.on` una sola vez · `end()`/`disposePrepared` idempotentes ·
`maybeGreet` una vez · `preparedSessions` Map+TTL sin fuga · dedupe call_id con cap FIFO 200 ·
watchdog de silencio con `unref`+stop · pool de workers acotado con chequeo de `done` · `flow-engine` lógica pura sin recursos ·
claves bulk con TTL · TTFB generative correcto.

---

*Reportes fuente completos (evidencia línea por línea):*
`scratchpad/audit-audio-rtp.md` · `audit-openai-lifecycle.md` · `audit-transfer-leaks.md` · `audit-observability-latency.md`
