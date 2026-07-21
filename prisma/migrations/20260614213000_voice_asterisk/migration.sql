-- CreateTable
CREATE TABLE "role_permissions" (
    "id" UUID NOT NULL,
    "role" "UserRole" NOT NULL,
    "permission" TEXT NOT NULL,
    "description" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "role_permissions_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "telephony_accounts" (
    "id" UUID NOT NULL,
    "alias" TEXT NOT NULL,
    "provider" TEXT NOT NULL DEFAULT 'ASTERISK',
    "account_number" TEXT NOT NULL,
    "sip_uri" TEXT NOT NULL,
    "caller_ids" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
    "password_secret" TEXT,
    "allow_sip" BOOLEAN NOT NULL DEFAULT true,
    "allow_interconnection" BOOLEAN NOT NULL DEFAULT true,
    "allow_pin_free" BOOLEAN NOT NULL DEFAULT false,
    "message_balance" BOOLEAN NOT NULL DEFAULT false,
    "message_timeout" BOOLEAN NOT NULL DEFAULT false,
    "active" BOOLEAN NOT NULL DEFAULT true,
    "audiosocket_host" TEXT NOT NULL DEFAULT '0.0.0.0',
    "audiosocket_port" INTEGER NOT NULL DEFAULT 9092,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "telephony_accounts_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "provider_configs" (
    "id" UUID NOT NULL,
    "provider" TEXT NOT NULL,
    "service" TEXT NOT NULL,
    "mode" TEXT NOT NULL DEFAULT 'mock',
    "settings" JSONB NOT NULL,
    "active" BOOLEAN NOT NULL DEFAULT true,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "provider_configs_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "voice_sessions" (
    "id" UUID NOT NULL,
    "call_id" UUID,
    "customer_id" UUID,
    "telephony_account_id" UUID,
    "channel_id" TEXT,
    "direction" TEXT NOT NULL DEFAULT 'OUTBOUND',
    "status" TEXT NOT NULL DEFAULT 'ACTIVE',
    "audio_codec" TEXT NOT NULL DEFAULT 'slin16',
    "stt_provider" TEXT NOT NULL DEFAULT 'openai',
    "llm_provider" TEXT NOT NULL DEFAULT 'openai',
    "tts_provider" TEXT NOT NULL DEFAULT 'openai',
    "started_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "ended_at" TIMESTAMP(3),
    "last_activity_at" TIMESTAMP(3) NOT NULL,
    "summary" TEXT,
    "metadata" JSONB,

    CONSTRAINT "voice_sessions_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "voice_turns" (
    "id" UUID NOT NULL,
    "session_id" UUID NOT NULL,
    "speaker" TEXT NOT NULL,
    "input_text" TEXT,
    "output_text" TEXT,
    "intent_detected" TEXT,
    "tool_name" TEXT,
    "tool_payload" JSONB,
    "latency_ms" INTEGER,
    "confidence" DECIMAL(5,4),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "voice_turns_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "role_permissions_role_permission_key" ON "role_permissions"("role", "permission");

-- CreateIndex
CREATE INDEX "role_permissions_role_idx" ON "role_permissions"("role");

-- CreateIndex
CREATE UNIQUE INDEX "telephony_accounts_alias_key" ON "telephony_accounts"("alias");

-- CreateIndex
CREATE INDEX "telephony_accounts_account_number_idx" ON "telephony_accounts"("account_number");

-- CreateIndex
CREATE INDEX "telephony_accounts_active_idx" ON "telephony_accounts"("active");

-- CreateIndex
CREATE UNIQUE INDEX "provider_configs_provider_service_key" ON "provider_configs"("provider", "service");

-- CreateIndex
CREATE INDEX "provider_configs_active_idx" ON "provider_configs"("active");

-- CreateIndex
CREATE INDEX "voice_sessions_call_id_idx" ON "voice_sessions"("call_id");

-- CreateIndex
CREATE INDEX "voice_sessions_customer_id_idx" ON "voice_sessions"("customer_id");

-- CreateIndex
CREATE INDEX "voice_sessions_channel_id_idx" ON "voice_sessions"("channel_id");

-- CreateIndex
CREATE INDEX "voice_sessions_status_idx" ON "voice_sessions"("status");

-- CreateIndex
CREATE INDEX "voice_turns_session_id_idx" ON "voice_turns"("session_id");

-- AddForeignKey
ALTER TABLE "voice_sessions" ADD CONSTRAINT "voice_sessions_call_id_fkey" FOREIGN KEY ("call_id") REFERENCES "calls"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "voice_sessions" ADD CONSTRAINT "voice_sessions_customer_id_fkey" FOREIGN KEY ("customer_id") REFERENCES "customers"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "voice_sessions" ADD CONSTRAINT "voice_sessions_telephony_account_id_fkey" FOREIGN KEY ("telephony_account_id") REFERENCES "telephony_accounts"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "voice_turns" ADD CONSTRAINT "voice_turns_session_id_fkey" FOREIGN KEY ("session_id") REFERENCES "voice_sessions"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
