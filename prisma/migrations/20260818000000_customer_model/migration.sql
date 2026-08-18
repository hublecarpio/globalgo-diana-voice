-- Fase 2 modelo de datos (aditiva):
-- customers: financiamiento (id/desembolso/cronograma) + compromisos desnormalizados.
-- customer_notes: comentarios de gestion. customer_status_history: transiciones de estado.

ALTER TABLE "customers" ADD COLUMN IF NOT EXISTS "financing_id" TEXT;
ALTER TABLE "customers" ADD COLUMN IF NOT EXISTS "disbursement_date" DATE;
ALTER TABLE "customers" ADD COLUMN IF NOT EXISTS "total_financed_amount" DECIMAL(12,2);
ALTER TABLE "customers" ADD COLUMN IF NOT EXISTS "installments_total" INTEGER;
ALTER TABLE "customers" ADD COLUMN IF NOT EXISTS "installments_paid" INTEGER;
ALTER TABLE "customers" ADD COLUMN IF NOT EXISTS "last_promise_date" DATE;
ALTER TABLE "customers" ADD COLUMN IF NOT EXISTS "next_promise_date" DATE;

CREATE UNIQUE INDEX IF NOT EXISTS "customers_financing_id_key" ON "customers"("financing_id");

CREATE TABLE IF NOT EXISTS "customer_notes" (
    "id" UUID NOT NULL,
    "customer_id" UUID NOT NULL,
    "author_id" UUID,
    "body" TEXT NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "customer_notes_pkey" PRIMARY KEY ("id")
);
CREATE INDEX IF NOT EXISTS "customer_notes_customer_id_created_at_idx" ON "customer_notes"("customer_id", "created_at");
ALTER TABLE "customer_notes" ADD CONSTRAINT "customer_notes_customer_id_fkey"
    FOREIGN KEY ("customer_id") REFERENCES "customers"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

CREATE TABLE IF NOT EXISTS "customer_status_history" (
    "id" UUID NOT NULL,
    "customer_id" UUID NOT NULL,
    "field" TEXT NOT NULL,
    "old_value" TEXT,
    "new_value" TEXT NOT NULL,
    "changed_by" UUID,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "customer_status_history_pkey" PRIMARY KEY ("id")
);
CREATE INDEX IF NOT EXISTS "customer_status_history_customer_id_created_at_idx" ON "customer_status_history"("customer_id", "created_at");
ALTER TABLE "customer_status_history" ADD CONSTRAINT "customer_status_history_customer_id_fkey"
    FOREIGN KEY ("customer_id") REFERENCES "customers"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
