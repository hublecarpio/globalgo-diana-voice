-- Fase 2B-1. Migracion ADITIVA: nueva tabla de idempotencia persistente de
-- efectos durables de tools (autoridad DB-first, espejo de call_events.idempotency_key).
-- No altera datos ni tablas existentes.

-- CreateTable: ToolExecution
CREATE TABLE "tool_executions" (
    "id" UUID NOT NULL,
    "idempotency_key" TEXT NOT NULL,
    "tool_name" TEXT NOT NULL,
    "session_id" TEXT,
    "status" TEXT NOT NULL DEFAULT 'PROCESSING',
    "result" JSONB,
    "attempts" INTEGER NOT NULL DEFAULT 1,
    "started_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "completed_at" TIMESTAMP(3),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "tool_executions_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "tool_executions_idempotency_key_key" ON "tool_executions"("idempotency_key");

-- CreateIndex
CREATE INDEX "tool_executions_status_started_at_idx" ON "tool_executions"("status", "started_at");
