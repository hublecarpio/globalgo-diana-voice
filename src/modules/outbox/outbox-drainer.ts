// Fase 2B-3: drainer del Outbox. Consume las intenciones durables de efectos
// externos (creadas por createDeferredEffect en fail-closed) con PostgreSQL como
// autoridad y FOR UPDATE SKIP LOCKED, de modo que varias replicas NO procesen la
// misma fila. Garantiza: reconciliacion-primero (si hay externalMessageId),
// NO-resend-a-ciegas de estados ambiguos (UNKNOWN), retries con backoff+jitter y
// dead-letter. La logica es testeable con un claim store en memoria; el SKIP
// LOCKED real vive en prismaOutboxClaimStore.
import { Prisma } from "@prisma/client";
import { prisma } from "../../config/database.js";
import { env } from "../../config/env.js";
import { logger } from "../../config/logger.js";

export type OutboxRow = {
  id: string;
  eventType: string;
  dedupeKey: string | null;
  payload: Record<string, unknown>;
  retries: number;
  externalMessageId: string | null;
};

/** Estado observado al reconciliar un efecto ya despachado (tiene externalMessageId). */
export type ReconStatus = "SENT" | "FAILED" | "PENDING_STILL" | "UNKNOWN";

export interface OutboxClaimStore {
  /** Reclama atomicamente hasta `limit` filas elegibles -> PROCESSING. SKIP LOCKED en prod. */
  claimBatch(handledTypes: string[], nowMs: number, staleMs: number, limit: number): Promise<OutboxRow[]>;
  markSent(id: string, externalMessageId: string | null): Promise<void>;
  /** Ambiguo tras despacho: NO se reintenta automaticamente. */
  markUnknown(id: string, error: string): Promise<void>;
  scheduleRetry(id: string, nextAttempts: number, nextRetryAtMs: number, error: string): Promise<void>;
  markDead(id: string, error: string): Promise<void>;
  recordExternalId(id: string, externalMessageId: string): Promise<void>;
  /** Reprograma una reconciliacion (efecto aun en vuelo en el proveedor). */
  scheduleReconcile(id: string, nextRetryAtMs: number): Promise<void>;
}

export type DeferredHandler = {
  /** Re-despacha el efecto. Lanza PreDispatchError (reintentable) o throw ambiguo (UNKNOWN). */
  dispatch: (payload: Record<string, unknown>) => Promise<{ externalMessageId?: string | null }>;
  /** Consulta el estado real por externalMessageId (reconciliacion). Opcional. */
  reconcile?: (externalMessageId: string) => Promise<ReconStatus>;
};

export type DrainStats = {
  claimed: number;
  sent: number;
  unknown: number;
  retried: number;
  dead: number;
  reconciled: number;
};

/** Backoff exponencial acotado con jitter. `rand` inyectable para tests deterministas. */
export function computeBackoffMs(
  attempts: number,
  baseMs = env.OUTBOX_BACKOFF_BASE_MS,
  maxMs = env.OUTBOX_BACKOFF_MAX_MS,
  rand: () => number = Math.random
): number {
  const exp = Math.min(baseMs * 2 ** Math.max(0, attempts - 1), maxMs);
  const jitter = exp * 0.2 * rand(); // 0..20% de jitter aditivo
  return Math.round(Math.min(exp + jitter, maxMs));
}

export type DrainDeps = {
  store: OutboxClaimStore;
  handlers: Record<string, DeferredHandler>;
  nowMs?: number;
  rand?: () => number;
  maxAttempts?: number;
  staleMs?: number;
  limit?: number;
};

// PreDispatchError se importa perezosamente para no acoplar el modulo de outbox
// con el de voz en el arbol de tipos; se detecta por nombre.
function isPreDispatch(error: unknown): boolean {
  return error instanceof Error && error.name === "PreDispatchError";
}

/** Procesa un lote. Devuelve estadisticas. NUNCA relanza: cada fila se resuelve a un estado. */
export async function drainOnce(deps: DrainDeps): Promise<DrainStats> {
  const now = deps.nowMs ?? Date.now();
  const rand = deps.rand ?? Math.random;
  const maxAttempts = deps.maxAttempts ?? env.OUTBOX_MAX_ATTEMPTS;
  const staleMs = deps.staleMs ?? env.OUTBOX_PROCESSING_STALE_MS;
  const limit = deps.limit ?? env.OUTBOX_DRAINER_BATCH;
  const handledTypes = Object.keys(deps.handlers);
  const stats: DrainStats = { claimed: 0, sent: 0, unknown: 0, retried: 0, dead: 0, reconciled: 0 };
  if (handledTypes.length === 0) return stats;

  const rows = await deps.store.claimBatch(handledTypes, now, staleMs, limit);
  stats.claimed = rows.length;

  for (const row of rows) {
    const handler = deps.handlers[row.eventType];
    if (!handler) {
      await deps.store.markDead(row.id, "sin handler para el eventType");
      stats.dead += 1;
      continue;
    }

    // RECONCILIACION PRIMERO: si ya hay externalMessageId, un intento previo llego
    // (al menos) a despachar. Nunca reenviar a ciegas.
    if (row.externalMessageId && !handler.reconcile) {
      // No hay forma de verificar (p.ej. WhatsApp sin webhook de status): NO
      // reenviar; queda UNKNOWN a la espera de reconciliacion externa.
      await deps.store.markUnknown(row.id, "tiene externalMessageId pero el handler no reconcilia");
      stats.unknown += 1;
      continue;
    }
    if (row.externalMessageId && handler.reconcile) {
      try {
        const st = await handler.reconcile(row.externalMessageId);
        stats.reconciled += 1;
        if (st === "SENT") { await deps.store.markSent(row.id, row.externalMessageId); stats.sent += 1; continue; }
        if (st === "PENDING_STILL") { await deps.store.scheduleReconcile(row.id, now + computeBackoffMs(row.retries + 1, undefined, undefined, rand)); continue; }
        if (st === "FAILED") {
          // El proveedor reporto fallo del envio: se puede reintentar con un envio
          // NUEVO. Limpiar el id para que el proximo intento redispatche.
          const nextAttempts = row.retries + 1;
          if (nextAttempts >= maxAttempts) { await deps.store.markDead(row.id, "reconcile=failed y max intentos"); stats.dead += 1; continue; }
          await deps.store.recordExternalId(row.id, ""); // limpiar id
          await deps.store.scheduleRetry(row.id, nextAttempts, now + computeBackoffMs(nextAttempts, undefined, undefined, rand), "reconcile=failed; reintento");
          stats.retried += 1;
          continue;
        }
        // UNKNOWN: el proveedor no resuelve -> queda para conciliar de nuevo, sin resend.
        await deps.store.markUnknown(row.id, "reconcile=unknown");
        stats.unknown += 1;
        continue;
      } catch (error) {
        await deps.store.markUnknown(row.id, `reconcile lanzo: ${(error as Error).message}`);
        stats.unknown += 1;
        continue;
      }
    }

    // SIN externalMessageId: despachar el efecto por primera (o nueva) vez.
    try {
      const result = await handler.dispatch(row.payload);
      const extId = result.externalMessageId ?? null;
      if (extId) await deps.store.recordExternalId(row.id, extId);
      await deps.store.markSent(row.id, extId);
      stats.sent += 1;
    } catch (error) {
      if (isPreDispatch(error)) {
        // Fallo ANTES de enviar: no salio nada -> reintentable con backoff.
        const nextAttempts = row.retries + 1;
        if (nextAttempts >= maxAttempts) { await deps.store.markDead(row.id, `pre-dispatch, max intentos: ${(error as Error).message}`); stats.dead += 1; }
        else { await deps.store.scheduleRetry(row.id, nextAttempts, now + computeBackoffMs(nextAttempts, undefined, undefined, rand), (error as Error).message); stats.retried += 1; }
        continue;
      }
      // Ambiguo TRAS despacho y SIN id: no sabemos si el proveedor proceso.
      // NO reintentar automaticamente -> UNKNOWN / NEEDS_RECONCILIATION.
      await deps.store.markUnknown(row.id, `ambiguo sin id: ${(error as Error).message}`);
      stats.unknown += 1;
    }
  }

  logger.info({ event: "outbox_drain", ...stats }, "outbox-drainer: lote procesado");
  return stats;
}

// ---------------------------------------------------------------------------
// Store de produccion: PostgreSQL con FOR UPDATE SKIP LOCKED (autoridad distribuida).
// ---------------------------------------------------------------------------
export const prismaOutboxClaimStore: OutboxClaimStore = {
  async claimBatch(handledTypes, nowMs, staleMs, limit) {
    const now = new Date(nowMs);
    const staleCutoff = new Date(nowMs - staleMs);
    // Claim atomico: mueve a PROCESSING solo filas elegibles no bloqueadas por otra
    // replica (SKIP LOCKED). PENDING vencidas o PROCESSING huerfanas (stale).
    const rows = await prisma.$queryRaw<Array<{
      id: string; event_type: string; dedupe_key: string | null; payload: unknown; retries: number; external_message_id: string | null;
    }>>(Prisma.sql`
      UPDATE "outbox_events" SET status = 'PROCESSING', processing_started_at = ${now}
      WHERE id IN (
        SELECT id FROM "outbox_events"
        WHERE "event_type" IN (${Prisma.join(handledTypes)})
          AND (
            ("status" = 'PENDING' AND ("next_retry_at" IS NULL OR "next_retry_at" <= ${now}))
            OR ("status" = 'PROCESSING' AND "processing_started_at" < ${staleCutoff})
          )
        ORDER BY "created_at" ASC
        LIMIT ${limit}
        FOR UPDATE SKIP LOCKED
      )
      RETURNING id, "event_type", "dedupe_key", payload, retries, "external_message_id"
    `);
    return rows.map((r) => ({
      id: r.id,
      eventType: r.event_type,
      dedupeKey: r.dedupe_key,
      payload: (r.payload && typeof r.payload === "object" ? r.payload : {}) as Record<string, unknown>,
      retries: Number(r.retries) || 0,
      externalMessageId: r.external_message_id
    }));
  },
  async markSent(id, externalMessageId) {
    await prisma.outboxEvent.update({ where: { id }, data: { status: "SENT", externalMessageId: externalMessageId ?? undefined, processedAt: new Date(), lastError: null } });
  },
  async markUnknown(id, error) {
    await prisma.outboxEvent.update({ where: { id }, data: { status: "UNKNOWN", lastError: error.slice(0, 500) } });
  },
  async scheduleRetry(id, nextAttempts, nextRetryAtMs, error) {
    await prisma.outboxEvent.update({ where: { id }, data: { status: "PENDING", retries: nextAttempts, nextRetryAt: new Date(nextRetryAtMs), lastError: error.slice(0, 500) } });
  },
  async markDead(id, error) {
    await prisma.outboxEvent.update({ where: { id }, data: { status: "DEAD", lastError: error.slice(0, 500) } });
  },
  async recordExternalId(id, externalMessageId) {
    await prisma.outboxEvent.update({ where: { id }, data: { externalMessageId: externalMessageId || null } });
  },
  async scheduleReconcile(id, nextRetryAtMs) {
    await prisma.outboxEvent.update({ where: { id }, data: { status: "PENDING", nextRetryAt: new Date(nextRetryAtMs) } });
  }
};
