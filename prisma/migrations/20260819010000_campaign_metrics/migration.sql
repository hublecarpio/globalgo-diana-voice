-- Fase 8 metricas de campana (aditiva): transferidas y abandonadas en el rollup.
ALTER TABLE "metric_rollups" ADD COLUMN IF NOT EXISTS "transferred" INTEGER NOT NULL DEFAULT 0;
ALTER TABLE "metric_rollups" ADD COLUMN IF NOT EXISTS "abandoned" INTEGER NOT NULL DEFAULT 0;
