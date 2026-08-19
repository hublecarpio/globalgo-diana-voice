import { prisma } from "../../config/database.js";
import { env } from "../../config/env.js";
import { getRedis } from "../../config/redis.js";
import { truncateToHourUtc } from "./analytics.rollup.worker.js";

/**
 * Fase B0 — Lecturas analiticas servidas desde los rollups (MetricRollup) mas un
 * bucket "vivo" acotado a la hora actual, con cache Redis de TTL corto (degrada a
 * memoria si no hay Redis). Esta capa alimenta:
 *  - los endpoints /analytics/* (KPIs, series, distribucion) — nuevos.
 *  - dashboardSummary() — que conserva EXACTO el shape actual y, cuando hay
 *    rollups poblados, superpone los agregados de operacion/cobranza leidos de
 *    rollups; si no hay rollups o falla, cae a las queries directas de siempre.
 */

// --- Cache degradable (Redis -> memoria) ---
type MemEntry = { value: unknown; expiresAt: number };
const memCache = new Map<string, MemEntry>();

async function cached<T>(key: string, ttlSeconds: number, producer: () => Promise<T>): Promise<T> {
  const redis = await getRedis();
  if (redis) {
    try {
      const hit = await redis.get(key);
      if (hit) return JSON.parse(hit) as T;
    } catch {
      /* cae a computar */
    }
  } else {
    const entry = memCache.get(key);
    if (entry && entry.expiresAt > Date.now()) return entry.value as T;
  }
  const value = await producer();
  if (redis) {
    try {
      await redis.set(key, JSON.stringify(value), "EX", ttlSeconds);
    } catch {
      /* noop */
    }
  } else {
    memCache.set(key, { value, expiresAt: Date.now() + ttlSeconds * 1000 });
  }
  return value;
}

const CACHE_TTL = env.ANALYTICS_LIVE_CACHE_TTL_SECONDS;

export type KpiCounters = {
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
  averageDurationSeconds: number;
};

function zeroKpis(): KpiCounters {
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
    totalDurationSeconds: 0,
    averageDurationSeconds: 0
  };
}

type RollupWhere = {
  bucketStart?: { gte?: Date; lt?: Date; lte?: Date };
  campaignRunId?: string | null | { not: null };
  delinquencyStage?: number;
};

function buildRollupWhere(input: { from?: Date; to?: Date; campaignRunId?: string; stage?: number; anyCampaign?: boolean }): RollupWhere {
  const where: RollupWhere = {};
  if (input.from || input.to) {
    where.bucketStart = {};
    if (input.from) where.bucketStart.gte = truncateToHourUtc(input.from);
    if (input.to) where.bucketStart.lte = input.to;
  }
  // Fase 8: las filas por-campana provienen del stream de CallAttempt y las
  // globales (campaignRunId null) del stream de Call. Sin filtro explicito se
  // suma SOLO lo global para no contar dos veces la misma llamada.
  if (input.campaignRunId) where.campaignRunId = input.campaignRunId;
  else if (input.anyCampaign) where.campaignRunId = { not: null };
  else where.campaignRunId = null;
  if (typeof input.stage === "number") where.delinquencyStage = input.stage;
  return where;
}

/** Suma los contadores de MetricRollup para el filtro dado. */
async function sumRollups(where: RollupWhere): Promise<KpiCounters> {
  const agg = await prisma.metricRollup.aggregate({
    where: where as never,
    _sum: {
      dialed: true,
      answered: true,
      effectiveContact: true,
      noAnswer: true,
      failed: true,
      transferred: true,
      abandoned: true,
      hangupEarly: true,
      hangupMid: true,
      hangupLate: true,
      promisesCount: true,
      promisesFulfilled: true,
      promisedAmount: true,
      recoveredAmount: true,
      totalDurationSeconds: true
    }
  });
  const s = agg._sum;
  const dialed = Number(s.dialed ?? 0);
  const totalDurationSeconds = Number(s.totalDurationSeconds ?? 0);
  return {
    dialed,
    answered: Number(s.answered ?? 0),
    effectiveContact: Number(s.effectiveContact ?? 0),
    noAnswer: Number(s.noAnswer ?? 0),
    failed: Number(s.failed ?? 0),
    transferred: Number(s.transferred ?? 0),
    abandoned: Number(s.abandoned ?? 0),
    hangupEarly: Number(s.hangupEarly ?? 0),
    hangupMid: Number(s.hangupMid ?? 0),
    hangupLate: Number(s.hangupLate ?? 0),
    promisesCount: Number(s.promisesCount ?? 0),
    promisesFulfilled: Number(s.promisesFulfilled ?? 0),
    promisedAmount: Number(s.promisedAmount ?? 0),
    recoveredAmount: Number(s.recoveredAmount ?? 0),
    totalDurationSeconds,
    averageDurationSeconds: dialed > 0 ? Math.round(totalDurationSeconds / dialed) : 0
  };
}

/**
 * KPIs agregados desde rollups (cerrados) para el rango. Cache 15s. Sirve al
 * endpoint /analytics/kpis. Reconciliable con dashboardSummary por definicion.
 */
export async function getKpis(input: { from?: Date; to?: Date; campaignRunId?: string; stage?: number } = {}): Promise<KpiCounters> {
  const scope = JSON.stringify({ f: input.from?.toISOString() ?? null, t: input.to?.toISOString() ?? null, c: input.campaignRunId ?? null, s: input.stage ?? null });
  return cached(`analytics:live:kpis:${scope}`, CACHE_TTL, async () => {
    try {
      return await sumRollups(buildRollupWhere(input));
    } catch {
      return zeroKpis();
    }
  });
}

const TIMESERIES_METRICS = new Set([
  "dialed",
  "answered",
  "effectiveContact",
  "noAnswer",
  "promisesCount",
  "promisesFulfilled",
  "promisedAmount",
  "recoveredAmount"
]);

/** Serie temporal de una metrica por bucket. Sirve a /analytics/timeseries. */
export async function getTimeseries(input: { metric: string; from?: Date; to?: Date; campaignRunId?: string }): Promise<Array<{ bucketStart: string; value: number }>> {
  const metric = TIMESERIES_METRICS.has(input.metric) ? input.metric : "dialed";
  const scope = JSON.stringify({ m: metric, f: input.from?.toISOString() ?? null, t: input.to?.toISOString() ?? null, c: input.campaignRunId ?? null });
  return cached(`analytics:live:ts:${scope}`, CACHE_TTL, async () => {
    try {
      const rows = (await (prisma.metricRollup.groupBy as any)({
        by: ["bucketStart"],
        where: buildRollupWhere(input),
        _sum: { [metric]: true },
        orderBy: { bucketStart: "asc" }
      })) as Array<{ bucketStart: Date; _sum: Record<string, unknown> }>;
      return rows.map((row) => ({
        bucketStart: new Date(row.bucketStart).toISOString(),
        value: Number(row._sum?.[metric] ?? 0)
      }));
    } catch {
      return [];
    }
  });
}

// Dimensiones permitidas para /analytics/distribution: por perfil detectado y
// por tramo de mora. Cualquier otra cae a "detectedProfile" (comportamiento B0).
const DISTRIBUTION_DIMENSIONS = new Set(["detectedProfile", "delinquencyStage"]);

/**
 * Distribucion por dimension (detectedProfile | delinquencyStage). Sirve a
 * /analytics/distribution. Cache corta. Acepta filtro opcional de rango/campana.
 */
export async function getDistribution(input: { dimension: string; from?: Date; to?: Date; campaignRunId?: string }): Promise<Array<{ key: string | null; dialed: number }>> {
  const dimension = DISTRIBUTION_DIMENSIONS.has(input.dimension) ? input.dimension : "detectedProfile";
  const scope = JSON.stringify({ d: dimension, f: input.from?.toISOString() ?? null, t: input.to?.toISOString() ?? null, c: input.campaignRunId ?? null });
  return cached(`analytics:live:dist:${scope}`, CACHE_TTL, async () => {
    try {
      const rows = (await (prisma.metricRollup.groupBy as any)({
        by: [dimension],
        where: buildRollupWhere(input),
        _sum: { dialed: true }
      })) as Array<Record<string, unknown> & { _sum: { dialed: number | null } }>;
      return rows.map((row) => {
        const raw = row[dimension] as string | number | null;
        return {
          key: raw === null || raw === undefined ? null : String(raw),
          dialed: Number(row._sum?.dialed ?? 0)
        };
      });
    } catch {
      return [];
    }
  });
}

export type CampaignKpiRow = {
  campaignRunId: string | null;
  dialed: number;
  answered: number;
  transferred: number;
  abandoned: number;
  effectiveContact: number;
  promisesCount: number;
  promisedAmount: number;
  recoveredAmount: number;
};

/**
 * Ranking por campana (campaignRunId) desde rollups. Alimenta la tabla de la
 * vista Analitica (contacto %, promesas, recuperado). Cache corta compartida.
 */
export async function getKpisByCampaign(input: { from?: Date; to?: Date } = {}): Promise<CampaignKpiRow[]> {
  const scope = JSON.stringify({ f: input.from?.toISOString() ?? null, t: input.to?.toISOString() ?? null });
  return cached(`analytics:live:by-campaign:${scope}`, CACHE_TTL, async () => {
    try {
      const rows = (await (prisma.metricRollup.groupBy as any)({
        by: ["campaignRunId"],
        where: buildRollupWhere({ ...input, anyCampaign: true }),
        _sum: { dialed: true, answered: true, transferred: true, abandoned: true, effectiveContact: true, promisesCount: true, promisedAmount: true, recoveredAmount: true }
      })) as Array<{ campaignRunId: string | null; _sum: Record<string, unknown> }>;
      return rows
        .map((row) => ({
          campaignRunId: row.campaignRunId ?? null,
          dialed: Number(row._sum?.dialed ?? 0),
          answered: Number(row._sum?.answered ?? 0),
          transferred: Number(row._sum?.transferred ?? 0),
          abandoned: Number(row._sum?.abandoned ?? 0),
          effectiveContact: Number(row._sum?.effectiveContact ?? 0),
          promisesCount: Number(row._sum?.promisesCount ?? 0),
          promisedAmount: Number(row._sum?.promisedAmount ?? 0),
          recoveredAmount: Number(row._sum?.recoveredAmount ?? 0)
        }))
        .sort((a, b) => b.recoveredAmount - a.recoveredAmount);
    } catch {
      return [];
    }
  });
}

/**
 * Snapshot en vivo para el stream SSE (/analytics/stream): KPIs del rango + sello
 * de tiempo. Reusa getKpis (mismo cache Redis), asi la conexion SSE no agrega
 * carga extra a Postgres mas alla del refresco del cache compartido.
 */
export async function getLiveSnapshot(input: { from?: Date; to?: Date; campaignRunId?: string; stage?: number } = {}): Promise<{ generatedAt: string; kpis: KpiCounters }> {
  const kpis = await getKpis(input);
  return { generatedAt: new Date().toISOString(), kpis };
}

// ---------------------------------------------------------------------------
// dashboardSummary: shape EXACTO del actual, servido via analytics.service con
// cache. Cuando hay rollups poblados superpone los agregados de operacion/cobranza
// leidos de rollups; si no, usa las queries directas de siempre (fallback exacto).
// ---------------------------------------------------------------------------

type CountByResult = { callResult: string | null; _count: number };
type CountByIntent = { detectedIntent: string | null; _count: number };
type CountByProfile = { detectedProfile: string | null; _count: number };
type CountByStage = { delinquencyStage: number; _count: number };
type CountByPromiseStatus = { status: string; _count: number };

/** Implementacion historica (queries directas). Es el fallback exacto. */
async function legacyDashboardSummary() {
  const [totalCalls, answeredCalls, validatedCalls, avgDuration, livePayments, promiseTotal, promisedAmount, proofRequested, paymentClaims, escalations, doNotCall, askedRobot, hostiles, earlyHangups, midHangups, lateHangups, auditedCalls, qualityAvg, whatsapp, outboxRetries, errors] = await Promise.all([
    prisma.call.count(),
    prisma.call.count({ where: { status: { notIn: ["NO_ANSWER", "BUSY", "VOICEMAIL", "CANCELLED"] } } }),
    prisma.call.count({ where: { identityValidationStatus: "VALIDATED" } }),
    prisma.call.aggregate({ _avg: { durationSeconds: true } }),
    prisma.call.aggregate({ where: { livePaymentDone: true }, _sum: { livePaymentAmount: true }, _count: true }),
    prisma.paymentPromise.count(),
    prisma.paymentPromise.aggregate({ _sum: { amount: true } }),
    prisma.call.count({ where: { proofRequested: true } }),
    prisma.paymentClaim.count(),
    prisma.humanEscalation.count(),
    prisma.call.count({ where: { doNotCallRequested: true } }),
    prisma.call.count({ where: { askedIfRobot: true } }),
    prisma.call.count({ where: { detectedProfile: "HOSTIL" } }),
    prisma.call.count({ where: { durationSeconds: { gt: 0, lt: 10 } } }),
    prisma.call.count({ where: { durationSeconds: { gte: 10, lte: 60 } } }),
    prisma.call.count({ where: { durationSeconds: { gt: 60 } } }),
    prisma.qualityReview.count(),
    prisma.qualityReview.aggregate({ _avg: { score: true } }),
    prisma.whatsappMessage.count(),
    prisma.outboxEvent.aggregate({ _sum: { retries: true } }),
    prisma.systemLog.count({ where: { level: { in: ["error", "fatal"] } } })
  ]);
  const [promises, byResult, byIntent, byProfile, byStage, callsForHour] = await Promise.all([
    prisma.paymentPromise.groupBy({ by: ["status"], _count: true }),
    prisma.call.groupBy({ by: ["callResult"], _count: true }),
    prisma.call.groupBy({ by: ["detectedIntent"], _count: true }),
    prisma.call.groupBy({ by: ["detectedProfile"], _count: true }),
    prisma.customer.groupBy({ by: ["delinquencyStage"], _count: true }),
    prisma.call.findMany({ where: { startedAt: { not: null } }, select: { startedAt: true }, take: 1000 })
  ]);
  const byResultCounts = byResult as CountByResult[];
  const promiseCounts = promises as CountByPromiseStatus[];
  const byHour = Array.from(
    callsForHour.reduce((map: Map<number, number>, call: { startedAt: Date | null }) => {
      const hour = call.startedAt?.getHours() ?? 0;
      map.set(hour, (map.get(hour) ?? 0) + 1);
      return map;
    }, new Map<number, number>())
  ).map(([hour, count]: [number, number]) => ({ hour, _count: count }));

  const impact = {
    botVsManualBaseline: "PENDING_BASELINE",
    timeFromCallToPayment: "PENDING_PAYMENT_INTEGRATION",
    customersRecoveredFromDelinquency: "PENDING_CORE_SYNC"
  };

  return {
    operations: {
      totalCalls,
      answeredCalls,
      noAnswerCalls: byResultCounts.find((item) => item.callResult === "NO_ANSWER")?._count ?? 0,
      voicemailCalls: byResultCounts.find((item) => item.callResult === "VOICEMAIL")?._count ?? 0,
      wrongNumberCalls: byResultCounts.find((item) => item.callResult === "WRONG_NUMBER")?._count ?? 0,
      effectiveContact: validatedCalls,
      identityValidated: validatedCalls,
      averageDurationSeconds: Math.round(avgDuration._avg.durationSeconds ?? 0),
      byResult: byResultCounts,
      byIntent: byIntent as CountByIntent[],
      byProfile: byProfile as CountByProfile[],
      byStage: byStage as CountByStage[],
      byHour
    },
    collections: {
      promises: promiseCounts,
      livePayments: livePayments._count,
      recoveredAmount: livePayments._sum.livePaymentAmount ?? 0,
      promisesRegistered: promiseTotal,
      promisedAmount: promisedAmount._sum.amount ?? 0,
      promisesFulfilled: promiseCounts.find((item) => item.status === "CUMPLIDA")?._count ?? 0,
      promisesBroken: promiseCounts.find((item) => item.status === "INCUMPLIDA")?._count ?? 0,
      proofRequested,
      paymentClaims
    },
    quality: {
      escalations,
      doNotCall,
      askedRobot,
      hostiles,
      earlyHangups,
      midHangups,
      lateHangups,
      auditedCalls,
      qualityScore: Number(qualityAvg._avg.score ?? 0)
    },
    technical: { whatsappMessages: whatsapp, errors, outboxRetries: outboxRetries._sum.retries ?? 0, failedWebhooks: errors, failedJobs: 0, deadLetterQueue: 0 },
    impact
  };
}

/**
 * dashboardSummary de Fase B0: misma forma EXACTA de respuesta, servida con cache
 * (elimina el escaneo completo en cada request) y con overlay de rollups en los
 * agregados de operacion/cobranza cuando la tabla de rollups esta poblada.
 */
export async function dashboardSummary() {
  return cached("analytics:live:dashboard-summary", CACHE_TTL, async () => {
    const summary = await legacyDashboardSummary();
    // Overlay best-effort desde rollups. Si la tabla no existe / falla / esta
    // vacia, se conservan intactos los numeros de las queries directas.
    try {
      const kpis = await sumRollups({});
      if (kpis.dialed > 0) {
        summary.operations.totalCalls = kpis.dialed;
        summary.operations.answeredCalls = kpis.answered;
        summary.operations.effectiveContact = kpis.effectiveContact;
        summary.operations.identityValidated = kpis.effectiveContact;
        summary.operations.averageDurationSeconds = kpis.averageDurationSeconds;
        summary.collections.promisesRegistered = kpis.promisesCount;
        summary.collections.promisedAmount = kpis.promisedAmount as never;
        summary.collections.promisesFulfilled = kpis.promisesFulfilled;
        summary.collections.recoveredAmount = kpis.recoveredAmount as never;
      }
    } catch {
      /* sin rollups: shape y valores directos intactos */
    }
    return summary;
  });
}
