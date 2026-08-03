// Fase 2B-1: idempotencia PERSISTENTE (DB-first) de efectos durables de tools.
// La unicidad de tool_executions.idempotency_key es la AUTORIDAD "effectively
// once" (espejo de call_events.idempotency_key), independiente de Redis. El Map
// local de runToolOnce (Fase 2A) sigue como fast-path intra-proceso; esta capa es
// la autoridad. Locks distribuidos (Redis) y drainer son 2B-2/2B-3, no aqui.
import { createHash } from "node:crypto";
import { prisma } from "../../config/database.js";
import { env } from "../../config/env.js";
import { logger } from "../../config/logger.js";
import type { RealtimeToolResult } from "./realtime-tools.js";

/** Un PROCESSING mas viejo que esto es reclamable (lease DB, sin Redis). > cualquier tool. */
export const TOOL_EXECUTION_STALE_MS = 30_000;

export type ToolExecutionMeta = { toolName: string; sessionId: string | null };

/**
 * Resultado de reclamar una clave:
 *  - "fresh":    el llamador es el dueño; DEBE ejecutar el efecto y luego markDone/markFailed.
 *  - "done":     ya ejecutado; se devuelve el resultado cacheado (NO ejecutar).
 *  - "inflight": otra ejecucion viva tiene la clave (no stale); NO ejecutar (coordinacion real -> 2B-2).
 *  - "degraded": el store no esta disponible (DB caida / test); ejecutar best-effort SIN persistir.
 */
export type ToolClaim =
  | { state: "fresh" }
  | { state: "done"; result: RealtimeToolResult }
  | { state: "inflight" }
  | { state: "degraded" };

/** Puerto del almacen de idempotencia (permite un fake en memoria para tests). */
export interface ToolExecutionStore {
  claim(key: string, meta: ToolExecutionMeta, staleMs: number): Promise<ToolClaim>;
  markDone(key: string, result: RealtimeToolResult): Promise<void>;
  markFailed(key: string): Promise<void>;
}

export type IdempotentToolOutcome = { result: RealtimeToolResult; replayed: boolean };

/** Clave determinista: <tool>:<sessionId|nosession>:t<turn>:<sha256_16(argsEstables)>. */
export function buildToolIdempotencyKey(
  toolName: string,
  sessionId: string | null | undefined,
  logicalTurn: number,
  stableArgs: string
): string {
  const hash = createHash("sha256").update(stableArgs).digest("hex").slice(0, 16);
  return `${toolName}:${sessionId ?? "nosession"}:t${logicalTurn}:${hash}`;
}

/**
 * Ejecuta `run` a lo sumo una vez por `key` con la DB como autoridad. Ver ToolClaim
 * para las 4 ramas. En "fresh" corre el efecto y persiste DONE/FAILED; si el efecto
 * lanza, marca FAILED y re-lanza (la proxima invocacion con la misma clave reintenta).
 */
export async function runWithToolIdempotency(
  store: ToolExecutionStore,
  key: string,
  meta: ToolExecutionMeta,
  run: () => Promise<RealtimeToolResult>,
  opts: { staleMs?: number } = {}
): Promise<IdempotentToolOutcome> {
  const claim = await store.claim(key, meta, opts.staleMs ?? TOOL_EXECUTION_STALE_MS);
  switch (claim.state) {
    case "done":
      logger.debug({ key, tool: meta.toolName }, "tool-idempotency: efecto ya ejecutado (DONE); se reusa el resultado");
      return { result: claim.result, replayed: true };
    case "inflight":
      // Otra ejecucion viva tiene la clave: NO duplicar el efecto. 2B-1 no espera
      // el resultado (eso exige lock/senal -> 2B-2 Redis); se devuelve un marcador.
      logger.warn({ key, tool: meta.toolName }, "tool-idempotency: clave en vuelo en otra ejecucion; se omite el efecto (coordinacion real -> 2B-2)");
      return { result: { output: JSON.stringify({ ok: true, idempotent: true, inflight: true }) }, replayed: true };
    case "degraded":
      // Store no disponible: correr best-effort. El Map local sigue evitando el
      // doble efecto dentro del proceso; la autoridad distribuida vuelve con la DB.
      return { result: await run(), replayed: false };
    case "fresh": {
      try {
        const result = await run();
        await store.markDone(key, result);
        return { result, replayed: false };
      } catch (error) {
        await store.markFailed(key).catch(() => undefined);
        throw error;
      }
    }
  }
}

/**
 * Store de produccion respaldado por Prisma. Degrada a "degraded" en NODE_ENV=test
 * y ante CUALQUIER error de DB (mismo patron resiliente que getRedis()->null): el
 * efecto corre sin persistencia y nada se cuelga si la DB no esta.
 */
export const prismaToolExecutionStore: ToolExecutionStore = {
  async claim(key, meta, staleMs) {
    if (env.NODE_ENV === "test") return { state: "degraded" };
    try {
      try {
        await prisma.toolExecution.create({
          data: { idempotencyKey: key, toolName: meta.toolName, sessionId: meta.sessionId, status: "PROCESSING" }
        });
        return { state: "fresh" };
      } catch (error: any) {
        if (error?.code !== "P2002") throw error; // no es conflicto de unicidad
      }
      // Conflicto: inspeccionar el estado existente.
      const row = await prisma.toolExecution.findUnique({ where: { idempotencyKey: key } });
      if (!row) return { state: "fresh" }; // carrera rarisima (fila borrada); tratar como fresh
      if (row.status === "DONE") {
        return { state: "done", result: (row.result as RealtimeToolResult | null) ?? { output: "{}" } };
      }
      if (row.status === "FAILED") {
        const reclaimed = await prisma.toolExecution.updateMany({
          where: { idempotencyKey: key, status: "FAILED" },
          data: { status: "PROCESSING", attempts: { increment: 1 }, startedAt: new Date() }
        });
        return reclaimed.count > 0 ? { state: "fresh" } : { state: "inflight" };
      }
      // PROCESSING: reclamar solo si esta stale (dueno probablemente muerto).
      const cutoff = new Date(Date.now() - staleMs);
      const reclaimed = await prisma.toolExecution.updateMany({
        where: { idempotencyKey: key, status: "PROCESSING", startedAt: { lt: cutoff } },
        data: { attempts: { increment: 1 }, startedAt: new Date() }
      });
      return reclaimed.count > 0 ? { state: "fresh" } : { state: "inflight" };
    } catch (error) {
      logger.warn({ error, key }, "tool-idempotency: store DB no disponible; degradando a best-effort");
      return { state: "degraded" };
    }
  },
  async markDone(key, result) {
    if (env.NODE_ENV === "test") return;
    try {
      await prisma.toolExecution.update({
        where: { idempotencyKey: key },
        data: { status: "DONE", result: result as any, completedAt: new Date() }
      });
    } catch (error) {
      logger.warn({ error, key }, "tool-idempotency: no se pudo marcar DONE (best-effort)");
    }
  },
  async markFailed(key) {
    if (env.NODE_ENV === "test") return;
    try {
      await prisma.toolExecution.update({
        where: { idempotencyKey: key },
        data: { status: "FAILED", completedAt: new Date() }
      });
    } catch (error) {
      logger.warn({ error, key }, "tool-idempotency: no se pudo marcar FAILED (best-effort)");
    }
  }
};

/** Store por defecto que usa el router (inyectable en tests via RouterOverrides). */
export const defaultToolExecutionStore = prismaToolExecutionStore;
