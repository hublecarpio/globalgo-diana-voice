-- Fase 7 WhatsApp entrante (aditiva): direccion del mensaje + remitente + texto.
-- Todo lo existente era saliente: el default OUTBOUND es correcto para el historico.

ALTER TABLE "whatsapp_messages" ADD COLUMN IF NOT EXISTS "direction" TEXT NOT NULL DEFAULT 'OUTBOUND';
ALTER TABLE "whatsapp_messages" ADD COLUMN IF NOT EXISTS "phone_from" TEXT;
ALTER TABLE "whatsapp_messages" ADD COLUMN IF NOT EXISTS "body" TEXT;

-- Consulta tipica: "¿este cliente respondio?" -> filtra por cliente+direccion.
CREATE INDEX IF NOT EXISTS "whatsapp_messages_customer_id_direction_idx" ON "whatsapp_messages"("customer_id", "direction");
