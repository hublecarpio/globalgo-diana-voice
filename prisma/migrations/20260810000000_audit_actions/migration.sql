-- Fase 1 auditoria de acciones (aditiva, sin datos que migrar):
-- audit_logs gana usuario autenticado, IP y user-agent + indices de consulta;
-- customers gana "creado por / ultima edicion por".

ALTER TABLE "audit_logs" ADD COLUMN IF NOT EXISTS "user_id" UUID;
ALTER TABLE "audit_logs" ADD COLUMN IF NOT EXISTS "ip_address" TEXT;
ALTER TABLE "audit_logs" ADD COLUMN IF NOT EXISTS "user_agent" TEXT;

CREATE INDEX IF NOT EXISTS "audit_logs_entity_type_entity_id_idx" ON "audit_logs"("entity_type", "entity_id");
CREATE INDEX IF NOT EXISTS "audit_logs_user_id_created_at_idx" ON "audit_logs"("user_id", "created_at");
CREATE INDEX IF NOT EXISTS "audit_logs_created_at_idx" ON "audit_logs"("created_at");

ALTER TABLE "customers" ADD COLUMN IF NOT EXISTS "created_by" UUID;
ALTER TABLE "customers" ADD COLUMN IF NOT EXISTS "updated_by" UUID;
