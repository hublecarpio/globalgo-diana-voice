import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { getDistribution, getKpis, getTimeseries } from "./analytics.service.js";

/**
 * Fase B0 — Plugin de rutas /analytics: lecturas servidas desde rollups + cache.
 * (SSE en vivo y pantallas quedan para B1.) Se registra en app.ts con prefijo.
 */
export async function analyticsRoutes(app: FastifyInstance) {
  const rangeSchema = z.object({
    from: z.coerce.date().optional(),
    to: z.coerce.date().optional(),
    campaignRunId: z.string().min(1).optional(),
    stage: z.coerce.number().int().min(1).max(4).optional()
  });

  app.get("/analytics/kpis", async (request) => {
    const query = rangeSchema.parse(request.query);
    return getKpis(query);
  });

  app.get("/analytics/timeseries", async (request) => {
    const query = z.object({
      metric: z.string().default("dialed"),
      granularity: z.enum(["HOUR"]).default("HOUR"),
      from: z.coerce.date().optional(),
      to: z.coerce.date().optional(),
      campaignRunId: z.string().min(1).optional()
    }).parse(request.query);
    return { metric: query.metric, granularity: query.granularity, points: await getTimeseries(query) };
  });

  app.get("/analytics/distribution", async (request) => {
    const query = z.object({ dimension: z.string().default("detectedProfile") }).parse(request.query);
    return { dimension: query.dimension, buckets: await getDistribution(query) };
  });
}
