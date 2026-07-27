import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import { env } from "../../config/env.js";
import { getDistribution, getKpis, getKpisByCampaign, getLiveSnapshot, getTimeseries } from "./analytics.service.js";

/**
 * Fase B1 — Plugin de rutas /analytics: lecturas servidas desde rollups + cache,
 * mas un stream SSE (/analytics/stream) para KPIs en tiempo real. El SSE lee de
 * analytics.service (que cachea en Redis con TTL corto), por lo que N conexiones
 * comparten el mismo snapshot y no agregan carga extra a Postgres.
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
    const query = z.object({
      dimension: z.enum(["detectedProfile", "delinquencyStage"]).default("detectedProfile"),
      from: z.coerce.date().optional(),
      to: z.coerce.date().optional(),
      campaignRunId: z.string().min(1).optional()
    }).parse(request.query);
    return { dimension: query.dimension, buckets: await getDistribution(query) };
  });

  app.get("/analytics/kpis-by-campaign", async (request) => {
    const query = z.object({ from: z.coerce.date().optional(), to: z.coerce.date().optional() }).parse(request.query);
    return { rows: await getKpisByCampaign(query) };
  });

  // --- SSE en vivo de KPIs -------------------------------------------------
  // Cada ANALYTICS_LIVE_CACHE_TTL_SECONDS empuja el snapshot de KPIs del scope
  // pedido. EventSource reconecta solo. Los intervalos se registran para poder
  // cerrarlos de forma limpia en onClose de la app (evita colgar los tests).
  const liveTimers = new Set<NodeJS.Timeout>();

  app.get("/analytics/stream", async (request: FastifyRequest, reply: FastifyReply) => {
    const scope = rangeSchema.parse(request.query);
    // Tomamos control del socket crudo: Fastify no envia la respuesta por su cuenta.
    reply.hijack();
    const raw = reply.raw;
    raw.writeHead(200, {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no"
    });
    // Sugerencia de reconexion al cliente EventSource (ms).
    raw.write(`retry: ${env.ANALYTICS_LIVE_CACHE_TTL_SECONDS * 1000}\n\n`);

    let closed = false;
    const push = async () => {
      if (closed) return;
      try {
        const snapshot = await getLiveSnapshot(scope);
        if (!closed) raw.write(`event: kpis\ndata: ${JSON.stringify(snapshot)}\n\n`);
      } catch {
        if (!closed) raw.write(`event: error\ndata: {}\n\n`);
      }
    };

    // Snapshot inicial inmediato.
    await push();

    // En test no arrancamos el intervalo (no debe quedar abierto ni colgar los
    // tests de integracion). Cerramos el stream tras el snapshot inicial.
    if (env.NODE_ENV === "test") {
      closed = true;
      raw.end();
      return;
    }

    const timer = setInterval(() => {
      void push();
    }, env.ANALYTICS_LIVE_CACHE_TTL_SECONDS * 1000);
    liveTimers.add(timer);

    const teardown = () => {
      if (closed) return;
      closed = true;
      clearInterval(timer);
      liveTimers.delete(timer);
      try { raw.end(); } catch { /* socket ya cerrado */ }
    };
    request.raw.on("close", teardown);
    request.raw.on("error", teardown);
  });

  app.addHook("onClose", async () => {
    for (const timer of liveTimers) clearInterval(timer);
    liveTimers.clear();
  });
}
