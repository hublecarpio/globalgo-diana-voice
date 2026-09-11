-- Voice API (espacio white-label estilo Retell). Aditivo: 3 tablas nuevas,
-- ninguna toca el modelo de cobranzas.

CREATE TABLE IF NOT EXISTS "api_keys" (
    "id" UUID NOT NULL,
    "name" TEXT NOT NULL,
    "prefix" TEXT NOT NULL,
    "token_hash" TEXT NOT NULL,
    "active" BOOLEAN NOT NULL DEFAULT true,
    "created_by" UUID,
    "last_used_at" TIMESTAMP(3),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "api_keys_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX IF NOT EXISTS "api_keys_token_hash_key" ON "api_keys"("token_hash");

CREATE TABLE IF NOT EXISTS "api_agents" (
    "id" UUID NOT NULL,
    "name" TEXT NOT NULL,
    "prompt" TEXT NOT NULL,
    "language" TEXT NOT NULL DEFAULT 'es',
    "voice" JSONB,
    "webhook_url" TEXT,
    "webhook_secret" TEXT,
    "active" BOOLEAN NOT NULL DEFAULT true,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "api_agents_pkey" PRIMARY KEY ("id")
);
CREATE INDEX IF NOT EXISTS "api_agents_active_idx" ON "api_agents"("active");

CREATE TABLE IF NOT EXISTS "api_calls" (
    "id" UUID NOT NULL,
    "agent_id" UUID NOT NULL,
    "session_id" UUID,
    "to_number" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'registered',
    "metadata" JSONB,
    "dynamic_variables" JSONB,
    "duration_seconds" INTEGER,
    "disconnection_reason" TEXT,
    "summary" TEXT,
    "started_at" TIMESTAMP(3),
    "ended_at" TIMESTAMP(3),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "api_calls_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX IF NOT EXISTS "api_calls_session_id_key" ON "api_calls"("session_id");
CREATE INDEX IF NOT EXISTS "api_calls_agent_id_created_at_idx" ON "api_calls"("agent_id", "created_at");
CREATE INDEX IF NOT EXISTS "api_calls_status_idx" ON "api_calls"("status");
ALTER TABLE "api_calls" ADD CONSTRAINT "api_calls_agent_id_fkey"
    FOREIGN KEY ("agent_id") REFERENCES "api_agents"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
