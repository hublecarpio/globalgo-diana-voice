import { beforeEach, describe, expect, it, vi } from "vitest";

const prismaMock = vi.hoisted(() => ({
  callAttempt: { findFirst: vi.fn(), count: vi.fn(), updateMany: vi.fn() },
  campaignRun: { update: vi.fn() }
}));
vi.mock("../../src/config/database.js", () => ({ prisma: prismaMock }));

import { aggregateAttempts } from "../../src/modules/analytics/analytics.rollup.worker.js";
import { maybeFinishCampaignRun } from "../../src/modules/callcenter/callcenter.audit.js";

beforeEach(() => {
  vi.clearAllMocks();
  prismaMock.campaignRun.update.mockResolvedValue({});
});

describe("aggregateAttempts (metricas por campana)", () => {
  const base = { createdAt: new Date("2026-08-19T10:15:00Z"), durationSeconds: 30 };

  it("agrupa por (hora, campana) y cuenta contestadas/transferidas/abandonadas/no-contesta", () => {
    const out = aggregateAttempts([
      { ...base, campaignRunId: "run-1", dialResult: "ANSWERED", answered: true, transferred: true, abandoned: false },
      { ...base, campaignRunId: "run-1", dialResult: "NO_ANSWER", answered: false, transferred: false, abandoned: false },
      { ...base, campaignRunId: "run-1", dialResult: "ANSWERED", answered: true, transferred: false, abandoned: true },
      { ...base, campaignRunId: "run-2", dialResult: "FAILED", answered: false, transferred: false, abandoned: false }
    ] as any);
    expect(out).toHaveLength(2);
    const run1 = out.find((o) => o.dims.campaignRunId === "run-1")!;
    expect(run1.counters).toMatchObject({ dialed: 3, answered: 2, transferred: 1, abandoned: 1, noAnswer: 1 });
    expect(run1.dims.bucketStart.toISOString()).toBe("2026-08-19T10:00:00.000Z");
    const run2 = out.find((o) => o.dims.campaignRunId === "run-2")!;
    expect(run2.counters).toMatchObject({ dialed: 1, failed: 1 });
  });

  it("intentos sin campana no aportan a la dimension (evita doble conteo con el stream de Call)", () => {
    expect(aggregateAttempts([{ ...base, campaignRunId: null, dialResult: "ANSWERED", answered: true, transferred: false, abandoned: false }] as any)).toHaveLength(0);
  });
});

describe("maybeFinishCampaignRun", () => {
  it("con intentos pendientes NO cierra el run", async () => {
    prismaMock.callAttempt.findFirst.mockResolvedValue({ campaignRunId: "run-1" });
    prismaMock.callAttempt.count.mockResolvedValue(2);
    await maybeFinishCampaignRun("sess-1");
    expect(prismaMock.campaignRun.update).not.toHaveBeenCalled();
  });

  it("cuando todos los intentos terminaron, marca el run DONE", async () => {
    prismaMock.callAttempt.findFirst.mockResolvedValue({ campaignRunId: "run-1" });
    prismaMock.callAttempt.count.mockResolvedValue(0);
    await maybeFinishCampaignRun("sess-1");
    expect(prismaMock.campaignRun.update).toHaveBeenCalledWith({ where: { id: "run-1" }, data: { status: "DONE" } });
  });

  it("sesion sin campana -> no-op sin lanzar", async () => {
    prismaMock.callAttempt.findFirst.mockResolvedValue(null);
    await expect(maybeFinishCampaignRun("sess-x")).resolves.toBeUndefined();
    expect(prismaMock.campaignRun.update).not.toHaveBeenCalled();
  });
});
