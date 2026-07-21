# DIANA - Arquitectura

DIANA usa Clean Architecture y arquitectura hexagonal.

Capas:

- `shared/domain`: enums, value objects y reglas puras.
- `modules/*`: casos de uso, contratos y servicios por modulo.
- `infrastructure/*`: Prisma, BullMQ, Redis, storage, observabilidad.
- `app.ts`: composicion API, middleware, REST, webhooks y custom functions.

Patrones incluidos:

- Repository Pattern mediante Prisma y servicios por modulo.
- Adapter Pattern en Retell y WhatsApp.
- Strategy Pattern en reglas por tramo.
- Factory Pattern en `buildRetellPrompt`.
- Outbox Pattern con tabla `outbox_events`.
- Idempotency Pattern en `/webhooks/retell`.
- Circuit Breaker simple en infraestructura.
- Audit/debug trace con `debug_trace_id` y `system_logs`.

Regla critica: DIANA no debe revelar deuda ni cuotas antes de validar identidad por fecha de nacimiento.
