-- CreateEnum
CREATE TYPE "UserRole" AS ENUM ('ADMIN', 'COBRANZA', 'SUPERVISOR', 'QA', 'SOLO_LECTURA');

-- CreateEnum
CREATE TYPE "CampaignStatus" AS ENUM ('BORRADOR', 'ACTIVA', 'PAUSADA', 'FINALIZADA');

-- CreateEnum
CREATE TYPE "PromiseStatus" AS ENUM ('PENDIENTE', 'CUMPLIDA', 'INCUMPLIDA', 'CANCELADA', 'VENCIDA');

-- CreateTable
CREATE TABLE "users" (
    "id" UUID NOT NULL,
    "name" TEXT NOT NULL,
    "email" TEXT NOT NULL,
    "password_hash" TEXT NOT NULL,
    "role" "UserRole" NOT NULL,
    "active" BOOLEAN NOT NULL DEFAULT true,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "users_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "customers" (
    "id" UUID NOT NULL,
    "external_id" TEXT,
    "dni" TEXT NOT NULL,
    "full_name" TEXT NOT NULL,
    "birth_date" DATE NOT NULL,
    "phone_primary" TEXT NOT NULL,
    "phone_secondary" TEXT,
    "phone_whatsapp" TEXT,
    "vehicle_model" TEXT,
    "current_overdue_installments" INTEGER NOT NULL DEFAULT 0,
    "weekly_installment_amount" DECIMAL(12,2) NOT NULL,
    "total_overdue_amount" DECIMAL(12,2) NOT NULL,
    "delinquency_stage" INTEGER NOT NULL,
    "last_payment_date" DATE,
    "broken_promises_count" INTEGER NOT NULL DEFAULT 0,
    "trust_vote_used" BOOLEAN NOT NULL DEFAULT false,
    "trust_vote_used_at" TIMESTAMP(3),
    "do_not_call" BOOLEAN NOT NULL DEFAULT false,
    "asked_if_robot" BOOLEAN NOT NULL DEFAULT false,
    "preferred_payment_frequency" TEXT,
    "contact_status" TEXT NOT NULL DEFAULT 'NUEVO',
    "collection_status" TEXT NOT NULL DEFAULT 'EN_MORA',
    "last_call_at" TIMESTAMP(3),
    "next_action" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "customers_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "campaigns" (
    "id" UUID NOT NULL,
    "name" TEXT NOT NULL,
    "description" TEXT,
    "stage_filter" INTEGER,
    "status" "CampaignStatus" NOT NULL DEFAULT 'BORRADOR',
    "start_date" DATE,
    "end_date" DATE,
    "allowed_start_time" TEXT NOT NULL DEFAULT '08:00',
    "allowed_end_time" TEXT NOT NULL DEFAULT '21:00',
    "max_attempts_per_day" INTEGER NOT NULL DEFAULT 2,
    "max_attempts_per_week" INTEGER NOT NULL DEFAULT 5,
    "randomize_call_time" BOOLEAN NOT NULL DEFAULT true,
    "created_by" UUID,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "campaigns_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "campaign_customers" (
    "id" UUID NOT NULL,
    "campaign_id" UUID NOT NULL,
    "customer_id" UUID NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'PENDIENTE',
    "attempts_count" INTEGER NOT NULL DEFAULT 0,
    "attempts_this_week" INTEGER NOT NULL DEFAULT 0,
    "last_attempt_at" TIMESTAMP(3),
    "next_attempt_at" TIMESTAMP(3),
    "excluded_reason" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "campaign_customers_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "calls" (
    "id" UUID NOT NULL,
    "retell_call_id" TEXT,
    "campaign_id" UUID,
    "customer_id" UUID NOT NULL,
    "phone_called" TEXT NOT NULL,
    "direction" TEXT NOT NULL DEFAULT 'OUTBOUND',
    "status" TEXT NOT NULL,
    "started_at" TIMESTAMP(3),
    "ended_at" TIMESTAMP(3),
    "duration_seconds" INTEGER,
    "call_result" TEXT,
    "identity_validation_status" TEXT,
    "detected_profile" TEXT,
    "detected_intent" TEXT,
    "non_payment_reason" TEXT,
    "live_payment_done" BOOLEAN NOT NULL DEFAULT false,
    "live_payment_amount" DECIMAL(12,2),
    "promise_id" UUID,
    "proof_requested" BOOLEAN NOT NULL DEFAULT false,
    "proof_phone" TEXT,
    "transferred_to_human" BOOLEAN NOT NULL DEFAULT false,
    "do_not_call_requested" BOOLEAN NOT NULL DEFAULT false,
    "asked_if_robot" BOOLEAN NOT NULL DEFAULT false,
    "emotional_state" TEXT,
    "hangup_type" TEXT,
    "next_action" TEXT,
    "recording_url" TEXT,
    "transcript" TEXT,
    "summary" TEXT,
    "retell_raw_payload" JSONB,
    "debug_trace_id" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "calls_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "call_events" (
    "id" UUID NOT NULL,
    "call_id" UUID,
    "retell_call_id" TEXT,
    "event_type" TEXT NOT NULL,
    "event_payload" JSONB NOT NULL,
    "idempotency_key" TEXT NOT NULL,
    "received_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "processed_at" TIMESTAMP(3),
    "processing_status" TEXT NOT NULL DEFAULT 'RECEIVED',
    "error_message" TEXT,

    CONSTRAINT "call_events_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "call_turns" (
    "id" UUID NOT NULL,
    "call_id" UUID NOT NULL,
    "speaker" TEXT NOT NULL,
    "message" TEXT NOT NULL,
    "timestamp_ms" INTEGER,
    "intent_detected" TEXT,
    "confidence" DECIMAL(5,4),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "call_turns_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "promises" (
    "id" UUID NOT NULL,
    "customer_id" UUID NOT NULL,
    "call_id" UUID,
    "amount" DECIMAL(12,2) NOT NULL,
    "promised_date" DATE NOT NULL,
    "status" "PromiseStatus" NOT NULL DEFAULT 'PENDIENTE',
    "reminder_day_before_sent" BOOLEAN NOT NULL DEFAULT false,
    "reminder_same_day_sent" BOOLEAN NOT NULL DEFAULT false,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "fulfilled_at" TIMESTAMP(3),
    "broken_at" TIMESTAMP(3),
    "notes" TEXT,

    CONSTRAINT "promises_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "payment_claims" (
    "id" UUID NOT NULL,
    "customer_id" UUID NOT NULL,
    "call_id" UUID NOT NULL,
    "claim_date" DATE NOT NULL,
    "proof_received" BOOLEAN NOT NULL DEFAULT false,
    "proof_received_at" TIMESTAMP(3),
    "status" TEXT NOT NULL,
    "notes" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "payment_claims_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "whatsapp_messages" (
    "id" UUID NOT NULL,
    "customer_id" UUID NOT NULL,
    "call_id" UUID,
    "promise_id" UUID,
    "template_name" TEXT NOT NULL,
    "phone_to" TEXT NOT NULL,
    "payload" JSONB NOT NULL,
    "status" TEXT NOT NULL,
    "provider_message_id" TEXT,
    "sent_at" TIMESTAMP(3),
    "error_message" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "whatsapp_messages_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "human_escalations" (
    "id" UUID NOT NULL,
    "customer_id" UUID NOT NULL,
    "call_id" UUID,
    "reason" TEXT NOT NULL,
    "priority" TEXT NOT NULL,
    "assigned_to" UUID,
    "status" TEXT NOT NULL,
    "scheduled_at" TIMESTAMP(3),
    "preferred_channel" TEXT,
    "notes" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "human_escalations_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "audit_logs" (
    "id" UUID NOT NULL,
    "actor_type" TEXT NOT NULL,
    "actor_id" TEXT,
    "action" TEXT NOT NULL,
    "entity_type" TEXT NOT NULL,
    "entity_id" TEXT NOT NULL,
    "before" JSONB,
    "after" JSONB,
    "metadata" JSONB,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "audit_logs_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "system_logs" (
    "id" UUID NOT NULL,
    "level" TEXT NOT NULL,
    "service" TEXT NOT NULL,
    "trace_id" TEXT NOT NULL,
    "customer_id" TEXT,
    "call_id" TEXT,
    "retell_call_id" TEXT,
    "action" TEXT NOT NULL,
    "message" TEXT NOT NULL,
    "context" JSONB,
    "error_stack" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "system_logs_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "outbox_events" (
    "id" UUID NOT NULL,
    "event_type" TEXT NOT NULL,
    "payload" JSONB NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'PENDING',
    "retries" INTEGER NOT NULL DEFAULT 0,
    "next_retry_at" TIMESTAMP(3),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "processed_at" TIMESTAMP(3),

    CONSTRAINT "outbox_events_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "holidays" (
    "id" UUID NOT NULL,
    "date" DATE NOT NULL,
    "name" TEXT NOT NULL,
    "active" BOOLEAN NOT NULL DEFAULT true,

    CONSTRAINT "holidays_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "quality_reviews" (
    "id" UUID NOT NULL,
    "call_id" UUID NOT NULL,
    "reviewer_id" UUID NOT NULL,
    "score" DECIMAL(5,2) NOT NULL,
    "sounded_human" BOOLEAN NOT NULL,
    "legal_compliance_ok" BOOLEAN NOT NULL,
    "identity_validation_ok" BOOLEAN NOT NULL,
    "notes" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "quality_reviews_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "users_email_key" ON "users"("email");

-- CreateIndex
CREATE INDEX "customers_dni_idx" ON "customers"("dni");

-- CreateIndex
CREATE INDEX "customers_phone_primary_idx" ON "customers"("phone_primary");

-- CreateIndex
CREATE INDEX "customers_phone_whatsapp_idx" ON "customers"("phone_whatsapp");

-- CreateIndex
CREATE INDEX "customers_delinquency_stage_idx" ON "customers"("delinquency_stage");

-- CreateIndex
CREATE INDEX "customers_do_not_call_idx" ON "customers"("do_not_call");

-- CreateIndex
CREATE INDEX "customers_asked_if_robot_idx" ON "customers"("asked_if_robot");

-- CreateIndex
CREATE UNIQUE INDEX "campaign_customers_campaign_id_customer_id_key" ON "campaign_customers"("campaign_id", "customer_id");

-- CreateIndex
CREATE UNIQUE INDEX "calls_retell_call_id_key" ON "calls"("retell_call_id");

-- CreateIndex
CREATE INDEX "calls_retell_call_id_idx" ON "calls"("retell_call_id");

-- CreateIndex
CREATE INDEX "calls_customer_id_idx" ON "calls"("customer_id");

-- CreateIndex
CREATE INDEX "calls_started_at_idx" ON "calls"("started_at");

-- CreateIndex
CREATE INDEX "calls_detected_intent_idx" ON "calls"("detected_intent");

-- CreateIndex
CREATE INDEX "calls_detected_profile_idx" ON "calls"("detected_profile");

-- CreateIndex
CREATE INDEX "calls_call_result_idx" ON "calls"("call_result");

-- CreateIndex
CREATE UNIQUE INDEX "call_events_idempotency_key_key" ON "call_events"("idempotency_key");

-- CreateIndex
CREATE INDEX "call_events_idempotency_key_idx" ON "call_events"("idempotency_key");

-- CreateIndex
CREATE INDEX "promises_customer_id_idx" ON "promises"("customer_id");

-- CreateIndex
CREATE INDEX "promises_status_idx" ON "promises"("status");

-- CreateIndex
CREATE INDEX "promises_promised_date_idx" ON "promises"("promised_date");

-- CreateIndex
CREATE INDEX "whatsapp_messages_customer_id_idx" ON "whatsapp_messages"("customer_id");

-- CreateIndex
CREATE INDEX "human_escalations_status_idx" ON "human_escalations"("status");

-- CreateIndex
CREATE INDEX "system_logs_trace_id_idx" ON "system_logs"("trace_id");

-- AddForeignKey
ALTER TABLE "campaigns" ADD CONSTRAINT "campaigns_created_by_fkey" FOREIGN KEY ("created_by") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "campaign_customers" ADD CONSTRAINT "campaign_customers_campaign_id_fkey" FOREIGN KEY ("campaign_id") REFERENCES "campaigns"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "campaign_customers" ADD CONSTRAINT "campaign_customers_customer_id_fkey" FOREIGN KEY ("customer_id") REFERENCES "customers"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "calls" ADD CONSTRAINT "calls_campaign_id_fkey" FOREIGN KEY ("campaign_id") REFERENCES "campaigns"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "calls" ADD CONSTRAINT "calls_customer_id_fkey" FOREIGN KEY ("customer_id") REFERENCES "customers"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "call_events" ADD CONSTRAINT "call_events_call_id_fkey" FOREIGN KEY ("call_id") REFERENCES "calls"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "call_turns" ADD CONSTRAINT "call_turns_call_id_fkey" FOREIGN KEY ("call_id") REFERENCES "calls"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "promises" ADD CONSTRAINT "promises_customer_id_fkey" FOREIGN KEY ("customer_id") REFERENCES "customers"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "promises" ADD CONSTRAINT "promises_call_id_fkey" FOREIGN KEY ("call_id") REFERENCES "calls"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "payment_claims" ADD CONSTRAINT "payment_claims_customer_id_fkey" FOREIGN KEY ("customer_id") REFERENCES "customers"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "payment_claims" ADD CONSTRAINT "payment_claims_call_id_fkey" FOREIGN KEY ("call_id") REFERENCES "calls"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "whatsapp_messages" ADD CONSTRAINT "whatsapp_messages_customer_id_fkey" FOREIGN KEY ("customer_id") REFERENCES "customers"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "whatsapp_messages" ADD CONSTRAINT "whatsapp_messages_call_id_fkey" FOREIGN KEY ("call_id") REFERENCES "calls"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "whatsapp_messages" ADD CONSTRAINT "whatsapp_messages_promise_id_fkey" FOREIGN KEY ("promise_id") REFERENCES "promises"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "human_escalations" ADD CONSTRAINT "human_escalations_customer_id_fkey" FOREIGN KEY ("customer_id") REFERENCES "customers"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "human_escalations" ADD CONSTRAINT "human_escalations_call_id_fkey" FOREIGN KEY ("call_id") REFERENCES "calls"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "quality_reviews" ADD CONSTRAINT "quality_reviews_call_id_fkey" FOREIGN KEY ("call_id") REFERENCES "calls"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "quality_reviews" ADD CONSTRAINT "quality_reviews_reviewer_id_fkey" FOREIGN KEY ("reviewer_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

