import type { Prisma } from "@prisma/client";
import { prisma } from "../../config/database.js";
import { env } from "../../config/env.js";
import { logger } from "../../config/logger.js";

/**
 * Fase B0 — Worker de rollup incremental. Cada ANALYTICS_ROLLUP_INTERVAL_MS lee
 * Call / PaymentPromise con updatedAt > cursor, agrupa por (hora UTC truncada,
 * dimensiones) y hace upsert incremental sobre MetricRollup; avanza el cursor por
 * stream. Reconstruible via rebuildRollups(fromDate) (backfill idempotente:
 * borra el rango y lo recalcula a valores absolutos).
 *
 * Gateado por env: NO arranca en tests (NODE_ENV=test) ni si
 * ANALYTICS_ROLLUP_ENABLED=false. Mismo patron que startOutboundRetryWorker.
 */

// --- Estados de llamada considerados "contestada" (mirror EXACTO del dashboard) ---
const NON_ANSWERED_STATUSES = new Set(["NO_ANSWER", "BUSY", "VOICEMAIL", "CANCELLED"]);

export function isAnsweredStatus(status: string | null | undefined): boolean {
  if (!status) return true; // el dashboard cuenta como contestada todo lo que no sea NO_ANSWER/BUSY/VOICEMAIL/CANCELLED
  return !NON_ANSWERED_STATUSES.has(status);
}

/** Trunca una fecha al inicio de su hora en UTC. */
export function truncateToHourUtc(date: Date): Date {
  const d = new Date(date);
  d.setUTCMinutes(0, 0, 0);
  return d;
}

/** Franja de duracion: early (<10s), mid (10-60s), late (>60s), null si <=0. */
export function classifyDuration(seconds: number | null | undefined): "early" | "mid" | "late" | null {
  if (seconds == null || seconds <= 0) return null;
  if (seconds < 10) return "early";
  if (seconds <= 60) return "mid";
  return "late";
}

export type RollupCounters = {
  dialed: number;
  answered: number;
  effectiveContact: number;
  noAnswer: number;
  failed: number;
  transferred: number;
  abandoned: number;
  hangupEarly: number;
  hangupMid: number;
  hangupLate: number;
  promisesCount: number;
  promisesFulfilled: number;
  promisedAmount: number;
  recoveredAmount: number;
  totalDurationSeconds: number;
};

export type RollupDims = {
  bucketStart: Date;
  granularity: string;
  campaignRunId: string | null;
  delinquencyStage: number | null;
  detectedProfile: string | null;
  agentId: string | null;
};

function emptyCounters(): RollupCounters {
  return {
    dialed: 0,
    answered: 0,
    effectiveContact: 0,
    noAnswer: 0,
    failed: 0,
    transferred: 0,
    abandoned: 0,
    hangupEarly: 0,
    hangupMid: 0,
    hangupLate: 0,
    promisesCount: 0,
    promisesFulfilled: 0,
    promisedAmount: 0,
    recoveredAmount: 0,
    totalDurationSeconds: 0
  };
}

type CallRow = {
  startedAt: Date | null;
  createdAt: Date;
  status: string;
  callResult: string | null;
  identityValidationStatus: string | null;
  detectedProfile: string | null;
  durationSeconds: number | null;
  livePaymentDone: boolean;
  livePaymentAmount: Prisma.Decimal | null;
};

type PromiseRow = {
  createdAt: Date;
  status: string;
  amount: Prisma.Decimal;
};

/**
 * Convierte filas de Call en deltas de rollup agrupados por (hora UTC, perfil).
 * Puro: sin DB. Usado por el tick incremental y por rebuildRollups.
 */
export function aggregateCalls(rows: CallRow[]): Array<{ dims: RollupDims; counters: RollupCounters }> {
  const map = new Map<string, { dims: RollupDims; counters: RollupCounters }>();
  for (const row of rows) {
    const bucketStart = truncateToHourUtc(row.startedAt ?? row.createdAt);
    const detectedProfile = row.detectedProfile ?? null;
    const key = `${bucketStart.toISOString()}|${detectedProfile ?? ""}`;
    let entry = map.get(key);
    if (!entry) {
      entry = {
        dims: { bucketStart, granularity: "HOUR", campaignRunId: null, delinquencyStage: null, detectedProfile, agentId: null },
        counters: emptyCounters()
      };
      map.set(key, entry);
    }
    const c = entry.counters;
    c.dialed += 1;
    if (isAnsweredStatus(row.status)) c.answered += 1;
    if (row.identityValidationStatus === "VALIDATED") c.effectiveContact += 1;
    if (row.callResult === "NO_ANSWER") c.noAnswer += 1;
    if (row.callResult === "WRONG_NUMBER" || row.status === "TECHNICAL_ERROR") c.failed += 1;
    const franja = classifyDuration(row.durationSeconds);
    if (franja === "early") c.hangupEarly += 1;
    else if (franja === "mid") c.hangupMid += 1;
    else if (franja === "late") c.hangupLate += 1;
    c.totalDurationSeconds += row.durationSeconds ?? 0;
    if (row.livePaymentDone) c.recoveredAmount += Number(row.livePaymentAmount ?? 0);
  }
  return [...map.values()];
}

/** Convierte filas de PaymentPromise en deltas de rollup agrupados por hora UTC. */
export function aggregatePromises(rows: PromiseRow[]): Array<{ dims: RollupDims; counters: RollupCounters }> {
  const map = new Map<string, { dims: RollupDims; counters: RollupCounters }>();
  for (const row of rows) {
    const bucketStart = truncateToHourUtc(row.createdAt);
    const key = bucketStart.toISOString();
    let entry = map.get(key);
    if (!entry) {
      entry = {
        dims: { bucketStart, granularity: "HOUR", campaignRunId: null, delinquencyStage: null, detectedProfile: null, agentId: null },
        counters: emptyCounters()
      };
      map.set(key, entry);
    }
    const c = entry.counters;
    c.promisesCount += 1;
    if (row.status === "CUMPLIDA") c.promisesFulfilled += 1;
    c.promisedAmount += Number(row.amount ?? 0);
  }
  return [...map.values()];
}

type AttemptRow = {
  createdAt: Date;
  campaignRunId: string | null;
  dialResult: string;
  answered: boolean;
  transferred: boolean;
  abandoned: boolean;
  durationSeconds: number | null;
};

/**
 * Fase 8: filas de CallAttempt -> deltas por (hora UTC, campaignRunId). Es el
 * stream que por fin llena la dimension campaignRunId (el rollup de Call escribe
 * campaignRunId=null, asi que NO hay doble conteo: las consultas globales filtran
 * campaignRunId null y el ranking por campana agrupa el resto).
 */
export function aggregateAttempts(rows: AttemptRow[]): Array<{ dims: RollupDims; counters: RollupCounters }> {
  const map = new Map<string, { dims: RollupDims; counters: RollupCounters }>();
  for (const row of rows) {
    if (!row.campaignRunId) continue; // sin campana no aporta a esta dimension
    const bucketStart = truncateToHourUtc(row.createdAt);
    const key = `${bucketStart.toISOString()}|${row.campaignRunId}`;
    let entry = map.get(key);
    if (!entry) {
      entry = {
        dims: { bucketStart, granularity: "HOUR", campaignRunId: row.campaignRunId, delinquencyStage: null, detectedProfile: null, agentId: null },
        counters: emptyCounters()
      };
      map.set(key, entry);
    }
    const c = entry.counters;
    c.dialed += 1;
    if (row.answered) c.answered += 1;
    if (row.transferred) c.transferred += 1;
    if (row.abandoned) c.abandoned += 1;
    if (row.dialResult === "NO_ANSWER") c.noAnswer += 1;
    if (row.dialResult === "FAILED" || row.dialResult === "BUSY") c.failed += 1;
    c.totalDurationSeconds += row.durationSeconds ?? 0;
  }
  return [...map.values()];
}

const ATTEMPT_SELECT = {
  createdAt: true,
  campaignRunId: true,
  dialResult: true,
  answered: true,
  transferred: true,
  abandoned: true,
  durationSeconds: true
} as const;

const CALL_SELECT = {
  startedAt: true,
  createdAt: true,
  status: true,
  callResult: true,
  identityValidationStatus: true,
  detectedProfile: true,
  durationSeconds: true,
  livePaymentDone: true,
  livePaymentAmount: true
} as const;

const PROMISE_SELECT = { createdAt: true, status: true, amount: true } as const;

/** Localiza (o crea via null-safe findFirst) la fila de rollup del bucket e incrementa. */
async function applyDelta(dims: RollupDims, counters: RollupCounters, mode: "increment" | "set") {
  const where = {
    bucketStart: dims.bucketStart,
    granularity: dims.granularity,
    campaignRunId: dims.campaignRunId,
    delinquencyStage: dims.delinquencyStage,
    detectedProfile: dims.detectedProfile,
    agentId: dims.agentId
  };
  const existing = await prisma.metricRollup.findFirst({ where });
  if (!existing) {
    await prisma.metricRollup.create({ data: { ...where, ...counters } });
    return;
  }
  if (mode === "set") {
    await prisma.metricRollup.update({ where: { id: existing.id }, data: { ...counters } });
    return;
  }
  await prisma.metricRollup.update({
    where: { id: existing.id },
    data: {
      dialed: { increment: counters.dialed },
      answered: { increment: counters.answered },
      effectiveContact: { increment: counters.effectiveContact },
      noAnswer: { increment: counters.noAnswer },
      failed: { increment: counters.failed },
      transferred: { increment: counters.transferred },
      abandoned: { increment: counters.abandoned },
      hangupEarly: { increment: counters.hangupEarly },
      hangupMid: { increment: counters.hangupMid },
      hangupLate: { increment: counters.hangupLate },
      promisesCount: { increment: counters.promisesCount },
      promisesFulfilled: { increment: counters.promisesFulfilled },
      promisedAmount: { increment: counters.promisedAmount },
      recoveredAmount: { increment: counters.recoveredAmount },
      totalDurationSeconds: { increment: counters.totalDurationSeconds }
    }
  });
}

async function getCursor(streamName: string): Promise<Date> {
  const cursor = await prisma.rollupCursor.findUnique({ where: { streamName } });
  return cursor?.lastProcessedAt ?? new Date(0);
}

async function setCursor(streamName: string, at: Date): Promise<void> {
  await prisma.rollupCursor.upsert({
    where: { streamName },
    create: { streamName, lastProcessedAt: at },
    update: { lastProcessedAt: at }
  });
}

const ROLLUP_BATCH = 2_000;

/** Un ciclo del rollup incremental: procesa lo nuevo desde el cursor por stream. */
export async function runRollupTick(): Promise<{ calls: number; promises: number }> {
  let callsProcessed = 0;
  let promisesProcessed = 0;

  const callCursor = await getCursor("calls");
  const calls = await prisma.call.findMany({
    where: { updatedAt: { gt: callCursor } },
    orderBy: { updatedAt: "asc" },
    take: ROLLUP_BATCH,
    select: { ...CALL_SELECT, updatedAt: true }
  });
  if (calls.length > 0) {
    for (const { dims, counters } of aggregateCalls(calls as unknown as CallRow[])) {
      await applyDelta(dims, counters, "increment");
    }
    await setCursor("calls", calls[calls.length - 1].updatedAt);
    callsProcessed = calls.length;
  }

  const promiseCursor = await getCursor("promises");
  const promises = await prisma.paymentPromise.findMany({
    where: { createdAt: { gt: promiseCursor } },
    orderBy: { createdAt: "asc" },
    take: ROLLUP_BATCH,
    select: { ...PROMISE_SELECT }
  });
  if (promises.length > 0) {
    for (const { dims, counters } of aggregatePromises(promises as unknown as PromiseRow[])) {
      await applyDelta(dims, counters, "increment");
    }
    await setCursor("promises", promises[promises.length - 1].createdAt);
    promisesProcessed = promises.length;
  }

  // Fase 8 — attempts: un intento se ACTUALIZA varias veces (RINGING -> ANSWERED
  // -> fin), asi que el delta incremental duplicaria conteos. En su lugar: se
  // detectan los buckets (hora, campana) tocados desde el cursor y se RECOMPUTAN
  // absolutos (mode "set"). Seguro: las filas con campaignRunId solo las escribe
  // este stream (calls/promises escriben campaignRunId=null).
  const attemptCursor = await getCursor("attempts");
  const changed = await prisma.callAttempt.findMany({
    where: { updatedAt: { gt: attemptCursor }, campaignRunId: { not: null } },
    orderBy: { updatedAt: "asc" },
    take: ROLLUP_BATCH,
    select: { createdAt: true, campaignRunId: true, updatedAt: true }
  });
  if (changed.length > 0) {
    const buckets = new Map<string, { bucketStart: Date; campaignRunId: string }>();
    for (const row of changed) {
      const bucketStart = truncateToHourUtc(row.createdAt);
      buckets.set(`${bucketStart.toISOString()}|${row.campaignRunId}`, { bucketStart, campaignRunId: row.campaignRunId as string });
    }
    for (const { bucketStart, campaignRunId } of buckets.values()) {
      const bucketEnd = new Date(bucketStart.getTime() + 3_600_000);
      const rows = await prisma.callAttempt.findMany({
        where: { campaignRunId, createdAt: { gte: bucketStart, lt: bucketEnd } },
        select: { ...ATTEMPT_SELECT }
      });
      for (const { dims, counters } of aggregateAttempts(rows as unknown as AttemptRow[])) {
        await applyDelta(dims, counters, "set");
      }
    }
    await setCursor("attempts", changed[changed.length - 1].updatedAt);
  }

  return { calls: callsProcessed, promises: promisesProcessed };
}

/**
 * Backfill / reconstruccion idempotente: borra los rollups del rango y los
 * recalcula a valores absolutos desde Call/PaymentPromise. Reposiciona cursores.
 */
export async function rebuildRollups(fromDate?: Date): Promise<{ buckets: number }> {
  const rangeFilter = fromDate ? { gte: fromDate } : undefined;
  await prisma.metricRollup.deleteMany({ where: rangeFilter ? { bucketStart: rangeFilter } : {} });

  const [calls, promises] = await Promise.all([
    prisma.call.findMany({
      where: rangeFilter ? { OR: [{ startedAt: rangeFilter }, { startedAt: null, createdAt: rangeFilter }] } : undefined,
      select: { ...CALL_SELECT }
    }),
    prisma.paymentPromise.findMany({
      where: rangeFilter ? { createdAt: rangeFilter } : undefined,
      select: { ...PROMISE_SELECT }
    })
  ]);

  // Fusionar deltas de ambos streams por bucket+dims antes de escribir, para que
  // un mismo bucket (misma hora/perfil) quede en UNA fila absoluta.
  const merged = new Map<string, { dims: RollupDims; counters: RollupCounters }>();
  const mergeInto = (parts: Array<{ dims: RollupDims; counters: RollupCounters }>) => {
    for (const part of parts) {
      const d = part.dims;
      const key = `${d.bucketStart.toISOString()}|${d.granularity}|${d.campaignRunId ?? ""}|${d.delinquencyStage ?? ""}|${d.detectedProfile ?? ""}|${d.agentId ?? ""}`;
      const existing = merged.get(key);
      if (!existing) {
        merged.set(key, { dims: d, counters: { ...part.counters } });
        continue;
      }
      for (const k of Object.keys(part.counters) as Array<keyof RollupCounters>) {
        existing.counters[k] += part.counters[k];
      }
    }
  };
  mergeInto(aggregateCalls(calls as unknown as CallRow[]));
  mergeInto(aggregatePromises(promises as unknown as PromiseRow[]));

  for (const { dims, counters } of merged.values()) {
    await applyDelta(dims, counters, "set");
  }

  const now = new Date();
  await setCursor("calls", now);
  await setCursor("promises", now);
  return { buckets: merged.size };
}

let rollupWorkerStarted = false;

export function startAnalyticsRollupWorker() {
  if (rollupWorkerStarted) return;
  if (env.NODE_ENV === "test") return; // nunca en tests
  if (!env.ANALYTICS_ROLLUP_ENABLED) return;
  rollupWorkerStarted = true;

  const tick = async () => {
    try {
      const result = await runRollupTick();
      if (result.calls || result.promises) {
        logger.debug({ result }, "analytics rollup tick");
      }
    } catch (error) {
      logger.warn({ error }, "analytics rollup tick fallo");
    }
  };

  // Backfill inicial best-effort si la tabla esta vacia (arranque en frio).
  (async () => {
    try {
      const any = await prisma.metricRollup.findFirst({ select: { id: true } });
      if (!any) {
        const { buckets } = await rebuildRollups();
        logger.info({ buckets }, "analytics rollup: backfill inicial completado");
      }
    } catch (error) {
      logger.warn({ error }, "analytics rollup: backfill inicial fallo (se reintentara por ticks)");
    }
  })();

  setInterval(() => tick().catch(() => undefined), env.ANALYTICS_ROLLUP_INTERVAL_MS).unref();
  tick().catch(() => undefined);
}
