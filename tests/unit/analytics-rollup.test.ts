import { describe, expect, it } from "vitest";
import {
  aggregateCalls,
  aggregatePromises,
  classifyDuration,
  isAnsweredStatus,
  truncateToHourUtc
} from "../../src/modules/analytics/analytics.rollup.worker.js";

describe("analytics rollup: helpers puros", () => {
  it("classifyDuration bucketiza en franjas early/mid/late", () => {
    expect(classifyDuration(null)).toBe(null);
    expect(classifyDuration(0)).toBe(null);
    expect(classifyDuration(5)).toBe("early");
    expect(classifyDuration(9)).toBe("early");
    expect(classifyDuration(10)).toBe("mid");
    expect(classifyDuration(60)).toBe("mid");
    expect(classifyDuration(61)).toBe("late");
    expect(classifyDuration(120)).toBe("late");
  });

  it("truncateToHourUtc lleva al inicio de hora UTC", () => {
    expect(truncateToHourUtc(new Date("2026-06-02T10:15:30.500Z")).toISOString()).toBe("2026-06-02T10:00:00.000Z");
  });

  it("isAnsweredStatus mirror del dashboard (no NO_ANSWER/BUSY/VOICEMAIL/CANCELLED)", () => {
    expect(isAnsweredStatus("COMPLETED")).toBe(true);
    expect(isAnsweredStatus("NO_ANSWER")).toBe(false);
    expect(isAnsweredStatus("BUSY")).toBe(false);
    expect(isAnsweredStatus(null)).toBe(true);
  });
});

describe("analytics rollup: aggregateCalls", () => {
  it("agrupa por hora+perfil y acumula contadores + franjas + recuperado", () => {
    const rows = [
      { startedAt: new Date("2026-06-02T10:15:00Z"), createdAt: new Date("2026-06-02T10:15:00Z"), status: "COMPLETED", callResult: "PAYMENT_PROMISE", identityValidationStatus: "VALIDATED", detectedProfile: "NEGOCIADOR", durationSeconds: 45, livePaymentDone: true, livePaymentAmount: 100 as any },
      { startedAt: new Date("2026-06-02T10:45:00Z"), createdAt: new Date("2026-06-02T10:45:00Z"), status: "NO_ANSWER", callResult: "NO_ANSWER", identityValidationStatus: null, detectedProfile: "NEGOCIADOR", durationSeconds: 5, livePaymentDone: false, livePaymentAmount: null },
      { startedAt: new Date("2026-06-02T11:05:00Z"), createdAt: new Date("2026-06-02T11:05:00Z"), status: "COMPLETED", callResult: "HOSTILE", identityValidationStatus: null, detectedProfile: "HOSTIL", durationSeconds: 120, livePaymentDone: false, livePaymentAmount: null }
    ];
    const out = aggregateCalls(rows as any);
    const neg = out.find((e) => e.dims.bucketStart.toISOString() === "2026-06-02T10:00:00.000Z" && e.dims.detectedProfile === "NEGOCIADOR")!;
    expect(neg.counters.dialed).toBe(2);
    expect(neg.counters.answered).toBe(1);
    expect(neg.counters.effectiveContact).toBe(1);
    expect(neg.counters.noAnswer).toBe(1);
    expect(neg.counters.hangupMid).toBe(1);
    expect(neg.counters.hangupEarly).toBe(1);
    expect(neg.counters.totalDurationSeconds).toBe(50);
    expect(neg.counters.recoveredAmount).toBe(100);

    const hostil = out.find((e) => e.dims.detectedProfile === "HOSTIL")!;
    expect(hostil.counters.dialed).toBe(1);
    expect(hostil.counters.hangupLate).toBe(1);
    expect(hostil.counters.totalDurationSeconds).toBe(120);
  });
});

describe("analytics rollup: aggregatePromises", () => {
  it("cuenta promesas, cumplidas y monto por hora", () => {
    const rows = [
      { createdAt: new Date("2026-06-02T09:10:00Z"), status: "CUMPLIDA", amount: 200 as any },
      { createdAt: new Date("2026-06-02T09:50:00Z"), status: "PENDIENTE", amount: 50 as any }
    ];
    const out = aggregatePromises(rows as any);
    expect(out).toHaveLength(1);
    expect(out[0].counters.promisesCount).toBe(2);
    expect(out[0].counters.promisesFulfilled).toBe(1);
    expect(out[0].counters.promisedAmount).toBe(250);
  });
});
