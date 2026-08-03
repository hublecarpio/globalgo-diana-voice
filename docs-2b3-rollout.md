# Fase 2B-3 — Rollout de garantías distribuidas

Orden seguro para activar. Todo arranca **OFF**; el código está cableado pero inerte
hasta que se activan los flags. No hay deploy automático.

## Flags y variables (todas en `.env`)

| Variable | Default | Qué hace |
|---|---|---|
| `DISTRIBUTED_EXTERNAL_LOCKS_ENABLED` | `false` | ON: `runExternalEffect` aplica lock + política fail-closed. OFF: passthrough (envía directo, como hoy). |
| `LOCK_TTL_{DB,WHATSAPP,SMS,FOLLOWUP}_MS` | 5000/20000/20000/30000 | TTL de los locks por tipo de operación. |
| `OUTBOX_DRAINER_ENABLED` | `false` | ON: arranca el drainer que entrega las intenciones diferidas. |
| `OUTBOX_DRAINER_INTERVAL_MS` | 10000 | Cadencia del drainer. |
| `OUTBOX_DRAINER_BATCH` | 10 | Filas por lote (claim SKIP LOCKED). |
| `OUTBOX_MAX_ATTEMPTS` | 6 | Reintentos antes de DEAD (dead-letter). |
| `OUTBOX_BACKOFF_BASE_MS` / `OUTBOX_BACKOFF_MAX_MS` | 15000 / 3600000 | Backoff exponencial acotado (con jitter). |
| `OUTBOX_PROCESSING_STALE_MS` | 120000 | Un PROCESSING más viejo que esto es huérfano y reclamable. |
| `SMS_MODE` | `mock` | `sim7600` (principal) \| `twilio` (fallback) \| `mock`. |
| `SIM7600_BASE_URL` / `SIM7600_API_KEY` / `SIM7600_TIMEOUT_MS` | — | Gateway SMS propio. **URL y KEY son secretos: solo en `.env`.** |

## Prerrequisitos
- `REDIS_URL` alcanzable (para los locks). Si Redis no está: DEGRADE_SAFE ejecuta; FAIL_CLOSED **difiere** (no envía).
- Migraciones aplicadas: `npx prisma migrate deploy` (crea `tool_executions`, columnas de `outbox_events`).

## Orden de activación recomendado
1. **Migrar DB**: `npx prisma migrate deploy`. (Aditivo, sin downtime.)
2. **Configurar SIM7600**: `SMS_MODE=sim7600` + `SIM7600_BASE_URL`/`SIM7600_API_KEY`. Verificar `GET /health` del gateway.
3. **Activar drainer**: `OUTBOX_DRAINER_ENABLED=true` en **una** réplica primero; validar logs `outbox_drain`. Es seguro en varias réplicas (SKIP LOCKED), pero conviene observar primero.
4. **Activar enforcement**: `DISTRIBUTED_EXTERNAL_LOCKS_ENABLED=true`. A partir de aquí los envíos externos toman lock; con Redis caído se difieren al outbox (que el drainer entrega).
5. Ajustar TTLs/backoff con métricas.

## Observabilidad (logs estructurados, sin secretos)
- `outbox_drain` con `{claimed, sent, unknown, retried, dead, reconciled}`.
- `external-effect`: `DEFERRED` / `SKIPPED` / `UNKNOWN` con `lockKey`/`dedupeKey` (no contenido).
- `redis-lock: backend no disponible`.
- SIM7600: `SMS_SENT_SIM7600` con `providerMessageId` (id del gateway), sin la key.

## Garantías por capa
- **DB `ToolExecution`** → effectively-once de la operación lógica (2B-1).
- **Redis lock** → exclusión mutua (evita doble ejecución/envío concurrente).
- **Outbox + drainer** → intención durable + entrega con reintentos; **no** promete exactly-once del envío externo (los proveedores no tienen idempotencia).
- **Reconciliación** → SIM7600 por `GET /sms/:id`; WhatsApp por webhook (contrato preparado, ver riesgos).

## Rollback
Poner los flags en `false`. Los call-sites vuelven a passthrough; las filas de outbox quedan como registro (no se pierden). Las columnas nuevas son aditivas.
