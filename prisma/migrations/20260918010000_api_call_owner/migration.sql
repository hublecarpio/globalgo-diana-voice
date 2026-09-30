-- Aislamiento por consumidor en la Voice API: cada llamada recuerda que API key
-- la creo, para que una key no pueda leer transcripciones ni grabaciones de otra.
-- Aditiva: columna nullable (las llamadas historicas quedan NULL).
ALTER TABLE "api_calls" ADD COLUMN IF NOT EXISTS "api_key_id" UUID;
CREATE INDEX IF NOT EXISTS "api_calls_api_key_id_created_at_idx" ON "api_calls"("api_key_id", "created_at");
