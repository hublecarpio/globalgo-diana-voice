import { beforeEach, describe, expect, it, vi } from "vitest";

// Mock de prisma: delegados con defaults inocuos + metricRollup con sumas.
const prismaMock = vi.hoisted(() => {
  const delegate = () => ({
    count: vi.fn(async (): Promise<any> => 0),
    aggregate: vi.fn(async (): Promise<any> => ({ _avg: { durationSeconds: 0, score: 0 }, _sum: { livePaymentAmount: 0, amount: 0, retries: 0 }, _count: 0 })),
    groupBy: vi.fn(async (): Promise<any> => []),
    findMany: vi.fn(async (): Promise<any> => []),
    findFirst: vi.fn(async (): Promise<any> => null)
  });
  return {
    call: delegate(),
    paymentPromise: delegate(),
    paymentClaim: delegate(),
    humanEscalation: delegate(),
    qualityReview: delegate(),
    whatsappMessage: delegate(),
    outboxEvent: delegate(),
    systemLog: delegate(),
    customer: delegate(),
    metricRollup: delegate(),
    rollupCursor: delegate()
  };
});
vi.mock("../../src/config/database.js", () => ({ prisma: prismaMock }));

import { dashboardSummary, getDistribution, getKpis, getLiveSnapshot } from "../../src/modules/analytics/analytics.service.js";

const ROLLUP_SUM = {
  _sum: {
    dialed: 10,
    answered: 7,
    effectiveContact: 4,
    noAnswer: 3,
    failed: 1,
    hangupEarly: 2,
    hangupMid: 3,
    hangupLate: 2,
    promisesCount: 5,
    promisesFulfilled: 2,
    promisedAmount: 1500,
    recoveredAmount: 800,
    totalDurationSeconds: 700
  }
};

beforeEach(() => {
  prismaMock.metricRollup.aggregate.mockResolvedValue(ROLLUP_SUM);
});

describe("analytics.service getKpis", () => {
  it("suma contadores de rollups y calcula la duracion promedio", async () => {
    const kpis = await getKpis({ from: new Date("2026-06-01T00:00:00Z") });
    expect(kpis.dialed).toBe(10);
    expect(kpis.answered).toBe(7);
    expect(kpis.promisedAmount).toBe(1500);
    expect(kpis.averageDurationSeconds).toBe(70); // 700 / 10
  });
});

describe("analytics.service getDistribution", () => {
  it("agrupa por tramo de mora devolviendo la clave como texto", async () => {
    prismaMock.metricRollup.groupBy.mockResolvedValue([
      { delinquencyStage: 1, _sum: { dialed: 12 } },
      { delinquencyStage: 4, _sum: { dialed: 5 } },
      { delinquencyStage: null, _sum: { dialed: 2 } }
    ]);
    const buckets = await getDistribution({ dimension: "delinquencyStage" });
    expect(buckets).toEqual([
      { key: "1", dialed: 12 },
      { key: "4", dialed: 5 },
      { key: null, dialed: 2 }
    ]);
    expect(prismaMock.metricRollup.groupBy).toHaveBeenCalledWith(expect.objectContaining({ by: ["delinquencyStage"] }));
  });
});

describe("analytics.service getLiveSnapshot", () => {
  it("devuelve KPIs del rango con sello de tiempo para el stream SSE", async () => {
    const snapshot = await getLiveSnapshot({ from: new Date("2026-06-01T00:00:00Z") });
    expect(snapshot.kpis.dialed).toBe(10);
    expect(snapshot.kpis.recoveredAmount).toBe(800);
    expect(typeof snapshot.generatedAt).toBe("string");
    expect(Number.isNaN(Date.parse(snapshot.generatedAt))).toBe(false);
  });
});

describe("analytics.service dashboardSummary", () => {
  it("mantiene el shape del dashboard y superpone los agregados desde rollups", async () => {
    const summary = await dashboardSummary();

    // Shape EXACTO (bloques y llaves clave que consume el dashboard actual).
    expect(summary).toHaveProperty("operations");
    expect(summary).toHaveProperty("collections");
    expect(summary).toHaveProperty("quality");
    expect(summary).toHaveProperty("technical");
    expect(summary.impact.botVsManualBaseline).toBe("PENDING_BASELINE");
    expect(summary.operations).toHaveProperty("byResult");
    expect(summary.operations).toHaveProperty("byHour");
    expect(summary.operations).toHaveProperty("byStage");
    expect(summary.collections).toHaveProperty("promises");

    // Overlay desde rollups en operacion/cobranza.
    expect(summary.operations.totalCalls).toBe(10);
    expect(summary.operations.answeredCalls).toBe(7);
    expect(summary.operations.effectiveContact).toBe(4);
    expect(summary.operations.averageDurationSeconds).toBe(70);
    expect(summary.collections.promisesRegistered).toBe(5);
    expect(summary.collections.promisedAmount).toBe(1500);
    expect(summary.collections.recoveredAmount).toBe(800);
  });
});
