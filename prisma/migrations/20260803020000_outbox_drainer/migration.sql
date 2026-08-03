-- Fase 2B-3. Migracion ADITIVA: soporte del drainer distribuido del outbox.
-- processing_started_at -> reclamo seguro de PROCESSING huerfanos; last_error ->
-- observabilidad/dead-letter. Indice para el claim FOR UPDATE SKIP LOCKED.

-- AlterTable
ALTER TABLE "outbox_events" ADD COLUMN "processing_started_at" TIMESTAMP(3);
ALTER TABLE "outbox_events" ADD COLUMN "last_error" TEXT;

-- CreateIndex
CREATE INDEX "outbox_events_event_type_status_next_retry_at_idx" ON "outbox_events"("event_type", "status", "next_retry_at");
