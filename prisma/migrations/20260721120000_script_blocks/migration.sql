-- CreateTable
CREATE TABLE "script_blocks" (
    "id" UUID NOT NULL,
    "key" TEXT NOT NULL,
    "stage" INTEGER,
    "etapa" TEXT NOT NULL,
    "variant" INTEGER NOT NULL DEFAULT 1,
    "text" TEXT NOT NULL,
    "audio_path" TEXT,
    "audio_status" TEXT NOT NULL DEFAULT 'PENDING',
    "voice_id" TEXT,
    "active" BOOLEAN NOT NULL DEFAULT true,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "script_blocks_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "script_usages" (
    "id" UUID NOT NULL,
    "customer_id" TEXT,
    "block_key" TEXT NOT NULL,
    "variant" INTEGER NOT NULL,
    "used_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "script_usages_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "script_blocks_key_variant_key" ON "script_blocks"("key", "variant");

-- CreateIndex
CREATE INDEX "script_blocks_key_active_idx" ON "script_blocks"("key", "active");

-- CreateIndex
CREATE INDEX "script_usages_customer_id_block_key_used_at_idx" ON "script_usages"("customer_id", "block_key", "used_at");
