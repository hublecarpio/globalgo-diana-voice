-- Fase 2B-2 (Opcion B). Migracion ADITIVA: intencion durable idempotente de
-- efectos externos fail-closed. Columnas opcionales sobre outbox_events; las
-- filas historicas quedan con dedupe_key NULL (NULLs distintos en Postgres).
-- NO se implementa drainer aqui (eso es 2B-3).

-- AlterTable
ALTER TABLE "outbox_events" ADD COLUMN "dedupe_key" TEXT;
ALTER TABLE "outbox_events" ADD COLUMN "external_message_id" TEXT;

-- CreateIndex (unico): un doble-defer con la misma dedupeKey no duplica intencion.
CREATE UNIQUE INDEX "outbox_events_dedupe_key_key" ON "outbox_events"("dedupe_key");
