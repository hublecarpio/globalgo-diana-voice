-- Fase 1 (Fundaciones A0 + B0). Migracion ADITIVA: nuevas tablas y columnas
-- opcionales. No altera datos ni comportamiento existente.

-- AlterTable: CampaignRun -> parametros del discador (A0)
ALTER TABLE "campaign_runs" ADD COLUMN "dial_mode" TEXT NOT NULL DEFAULT 'transfer_first_answer';
ALTER TABLE "campaign_runs" ADD COLUMN "target_abandon_rate" DECIMAL(5,4);
ALTER TABLE "campaign_runs" ADD COLUMN "max_pacing_ratio" DECIMAL(5,2);

-- AlterTable: CallAttempt -> cola de agentes (A0)
ALTER TABLE "call_attempts" ADD COLUMN "assigned_agent_id" UUID;
ALTER TABLE "call_attempts" ADD COLUMN "queued_at" TIMESTAMP(3);
ALTER TABLE "call_attempts" ADD COLUMN "queue_wait_seconds" INTEGER;
ALTER TABLE "call_attempts" ADD COLUMN "agent_connected_at" TIMESTAMP(3);
ALTER TABLE "call_attempts" ADD COLUMN "talk_seconds" INTEGER;
ALTER TABLE "call_attempts" ADD COLUMN "wrap_up_seconds" INTEGER;
ALTER TABLE "call_attempts" ADD COLUMN "abandoned" BOOLEAN NOT NULL DEFAULT false;

-- CreateTable: Agent (A0)
CREATE TABLE "agents" (
    "id" UUID NOT NULL,
    "user_id" UUID NOT NULL,
    "sip_endpoint" TEXT NOT NULL,
    "sip_password" TEXT NOT NULL,
    "max_concurrent" INTEGER NOT NULL DEFAULT 1,
    "active" BOOLEAN NOT NULL DEFAULT true,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "agents_pkey" PRIMARY KEY ("id")
);

-- CreateTable: AgentSession (A0)
CREATE TABLE "agent_sessions" (
    "id" UUID NOT NULL,
    "agent_id" UUID NOT NULL,
    "state" TEXT NOT NULL DEFAULT 'READY',
    "pause_reason" TEXT,
    "login_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "logout_at" TIMESTAMP(3),
    "node_id" TEXT,

    CONSTRAINT "agent_sessions_pkey" PRIMARY KEY ("id")
);

-- CreateTable: MetricRollup (B0)
CREATE TABLE "metric_rollups" (
    "id" UUID NOT NULL,
    "bucket_start" TIMESTAMP(3) NOT NULL,
    "granularity" TEXT NOT NULL DEFAULT 'HOUR',
    "campaign_run_id" TEXT,
    "delinquency_stage" INTEGER,
    "detected_profile" TEXT,
    "agent_id" UUID,
    "dialed" INTEGER NOT NULL DEFAULT 0,
    "answered" INTEGER NOT NULL DEFAULT 0,
    "effective_contact" INTEGER NOT NULL DEFAULT 0,
    "no_answer" INTEGER NOT NULL DEFAULT 0,
    "failed" INTEGER NOT NULL DEFAULT 0,
    "hangup_early" INTEGER NOT NULL DEFAULT 0,
    "hangup_mid" INTEGER NOT NULL DEFAULT 0,
    "hangup_late" INTEGER NOT NULL DEFAULT 0,
    "promises_count" INTEGER NOT NULL DEFAULT 0,
    "promises_fulfilled" INTEGER NOT NULL DEFAULT 0,
    "promised_amount" DECIMAL(14,2) NOT NULL DEFAULT 0,
    "recovered_amount" DECIMAL(14,2) NOT NULL DEFAULT 0,
    "total_duration_seconds" INTEGER NOT NULL DEFAULT 0,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "metric_rollups_pkey" PRIMARY KEY ("id")
);

-- CreateTable: RollupCursor (B0)
CREATE TABLE "rollup_cursors" (
    "id" UUID NOT NULL,
    "stream_name" TEXT NOT NULL,
    "last_processed_at" TIMESTAMP(3) NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "rollup_cursors_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "call_attempts_assigned_agent_id_idx" ON "call_attempts"("assigned_agent_id");
CREATE UNIQUE INDEX "agents_user_id_key" ON "agents"("user_id");
CREATE UNIQUE INDEX "agents_sip_endpoint_key" ON "agents"("sip_endpoint");
CREATE INDEX "agents_active_idx" ON "agents"("active");
CREATE INDEX "agent_sessions_agent_id_idx" ON "agent_sessions"("agent_id");
CREATE INDEX "agent_sessions_state_idx" ON "agent_sessions"("state");
CREATE UNIQUE INDEX "metric_rollups_bucket_start_granularity_campaign_run_id_deli_key" ON "metric_rollups"("bucket_start", "granularity", "campaign_run_id", "delinquency_stage", "detected_profile", "agent_id");
CREATE INDEX "metric_rollups_bucket_start_idx" ON "metric_rollups"("bucket_start");
CREATE UNIQUE INDEX "rollup_cursors_stream_name_key" ON "rollup_cursors"("stream_name");

-- AddForeignKey
ALTER TABLE "call_attempts" ADD CONSTRAINT "call_attempts_assigned_agent_id_fkey" FOREIGN KEY ("assigned_agent_id") REFERENCES "agents"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "agents" ADD CONSTRAINT "agents_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "agent_sessions" ADD CONSTRAINT "agent_sessions_agent_id_fkey" FOREIGN KEY ("agent_id") REFERENCES "agents"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
