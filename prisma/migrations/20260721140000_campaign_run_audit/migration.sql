-- CreateTable
CREATE TABLE "campaign_runs" (
    "id" TEXT NOT NULL,
    "name" TEXT,
    "mode" TEXT NOT NULL DEFAULT 'transfer_first_answer',
    "operator_number" TEXT,
    "requested_by" TEXT,
    "status" TEXT NOT NULL DEFAULT 'RUNNING',
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "campaign_runs_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "call_attempts" (
    "id" UUID NOT NULL,
    "campaign_run_id" TEXT,
    "customer_id" UUID,
    "session_id" TEXT,
    "call_id" UUID,
    "phone" TEXT NOT NULL,
    "dial_result" TEXT NOT NULL DEFAULT 'QUEUED',
    "answered" BOOLEAN NOT NULL DEFAULT false,
    "answered_at" TIMESTAMP(3),
    "transferred" BOOLEAN NOT NULL DEFAULT false,
    "transferred_at" TIMESTAMP(3),
    "transfer_result" TEXT,
    "operator_answered" BOOLEAN NOT NULL DEFAULT false,
    "hangup_cause" TEXT,
    "ring_started_at" TIMESTAMP(3),
    "ended_at" TIMESTAMP(3),
    "duration_seconds" INTEGER,
    "reason" TEXT,
    "meta" JSONB,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "call_attempts_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "campaign_runs_status_idx" ON "campaign_runs"("status");

-- CreateIndex
CREATE INDEX "call_attempts_campaign_run_id_idx" ON "call_attempts"("campaign_run_id");

-- CreateIndex
CREATE INDEX "call_attempts_session_id_idx" ON "call_attempts"("session_id");

-- CreateIndex
CREATE INDEX "call_attempts_dial_result_idx" ON "call_attempts"("dial_result");

-- AddForeignKey
ALTER TABLE "call_attempts" ADD CONSTRAINT "call_attempts_campaign_run_id_fkey" FOREIGN KEY ("campaign_run_id") REFERENCES "campaign_runs"("id") ON DELETE SET NULL ON UPDATE CASCADE;
