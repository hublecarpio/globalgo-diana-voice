-- Idempotencia de POST /v1/calls. Migracion ADITIVA: 2 columnas opcionales sobre
-- api_calls + 1 indice unico. Ninguna fila existente cambia: quedan con
-- idempotency_key NULL y en Postgres los NULL son distintos entre si, asi que
-- las llamadas historicas (y las nuevas sin clave) nunca colisionan.
-- La unicidad de idempotency_key es la AUTORIDAD de "una sola marcacion":
-- la fila de api_calls se inserta ANTES del Originate, asi que un reintento
-- del consumidor choca contra el indice y se responde con la llamada ya creada.
-- Mismo criterio que outbox_events.dedupe_key (20260803010000_outbox_dedupe_key).

-- AlterTable
ALTER TABLE "api_calls" ADD COLUMN "idempotency_key" TEXT;
ALTER TABLE "api_calls" ADD COLUMN "request_fingerprint" TEXT;

-- CreateIndex (unico): reintento con la misma clave no origina una segunda llamada.
CREATE UNIQUE INDEX "api_calls_idempotency_key_key" ON "api_calls"("idempotency_key");
