-- Modulo PROMOS: aislado, sin FK hacia cobranzas. Se puede eliminar entero
-- (DROP TABLE promo_visits, promo_coupons) sin afectar al resto del sistema.
CREATE TABLE IF NOT EXISTS "promo_coupons" (
    "id" UUID NOT NULL,
    "token" TEXT NOT NULL,
    "customer_id" UUID,
    "customer_name" TEXT,
    "amount" DECIMAL(12,2) NOT NULL,
    "currency" TEXT NOT NULL DEFAULT 'PEN',
    "condition" TEXT NOT NULL,
    "expires_at" TIMESTAMP(3),
    "status" TEXT NOT NULL DEFAULT 'issued',
    "first_viewed_at" TIMESTAMP(3),
    "redeemed_at" TIMESTAMP(3),
    "created_by" UUID,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "promo_coupons_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX IF NOT EXISTS "promo_coupons_token_key" ON "promo_coupons"("token");
CREATE INDEX IF NOT EXISTS "promo_coupons_customer_id_idx" ON "promo_coupons"("customer_id");
CREATE INDEX IF NOT EXISTS "promo_coupons_status_idx" ON "promo_coupons"("status");

CREATE TABLE IF NOT EXISTS "promo_visits" (
    "id" UUID NOT NULL,
    "coupon_id" UUID NOT NULL,
    "ip_address" TEXT,
    "user_agent" TEXT,
    "referrer" TEXT,
    "language" TEXT,
    "device_type" TEXT,
    "os" TEXT,
    "browser" TEXT,
    "client_meta" JSONB,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "promo_visits_pkey" PRIMARY KEY ("id")
);
CREATE INDEX IF NOT EXISTS "promo_visits_coupon_id_created_at_idx" ON "promo_visits"("coupon_id", "created_at");
ALTER TABLE "promo_visits" ADD CONSTRAINT "promo_visits_coupon_id_fkey"
    FOREIGN KEY ("coupon_id") REFERENCES "promo_coupons"("id") ON DELETE CASCADE ON UPDATE CASCADE;
