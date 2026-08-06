-- Feature: call center multioperador (operador por telefono).
-- Aditivo: nuevo rol OPERADOR + telefono por agente; SIP pasa a opcional
-- (softphone es via alternativa, aun no usada). No hay filas de agents aun.

-- Nuevo valor de rol. ADD VALUE fuera de uso en esta misma migracion (seguro en tx).
ALTER TYPE "UserRole" ADD VALUE IF NOT EXISTS 'OPERADOR';

-- Telefono del operador (la cola lo marca por el trunk).
ALTER TABLE "agents" ADD COLUMN IF NOT EXISTS "phone_number" TEXT;

-- SIP deja de ser obligatorio: un operador por telefono no tiene endpoint SIP.
ALTER TABLE "agents" ALTER COLUMN "sip_endpoint" DROP NOT NULL;
ALTER TABLE "agents" ALTER COLUMN "sip_password" DROP NOT NULL;

-- Unicidad del telefono (multiples NULL permitidos en Postgres).
CREATE UNIQUE INDEX IF NOT EXISTS "agents_phone_number_key" ON "agents"("phone_number");
