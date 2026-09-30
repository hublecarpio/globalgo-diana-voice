import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// Concurrencia acotada del bulk dialer. El originate esta MOCKEADO: no se marca
// ningun numero ni se toca la red.
const orchestratorMock = vi.hoisted(() => ({ originateCustomerAsteriskCall: vi.fn() }));
vi.mock("../../src/modules/voice/voice-orchestrator.service.js", () => orchestratorMock);

import { env } from "../../src/config/env.js";
import { startBulkDial } from "../../src/modules/voice/bulk-dialer.js";

const ORIGINAL_MAX = env.CALLCENTER_MAX_CONCURRENT;

/** Originate que mide cuantas llamadas hay EN VUELO a la vez. */
function originateInstrumentado() {
  let enVuelo = 0;
  let maxEnVuelo = 0;
  orchestratorMock.originateCustomerAsteriskCall.mockImplementation(async ({ customerId }: any) => {
    enVuelo++;
    maxEnVuelo = Math.max(maxEnVuelo, enVuelo);
    await Promise.resolve();
    await Promise.resolve();
    enVuelo--;
    return { session: { id: `sess-${customerId}` } };
  });
  return () => maxEnVuelo;
}

beforeEach(() => {
  vi.clearAllMocks();
  (env as any).CALLCENTER_MAX_CONCURRENT = ORIGINAL_MAX;
});

afterEach(() => {
  (env as any).CALLCENTER_MAX_CONCURRENT = ORIGINAL_MAX;
});

describe("startBulkDial: concurrencia acotada", () => {
  it("nunca supera CALLCENTER_MAX_CONCURRENT y origina a todos", async () => {
    (env as any).CALLCENTER_MAX_CONCURRENT = 12;
    const maxEnVuelo = originateInstrumentado();
    const customerIds = Array.from({ length: 30 }, (_, i) => `c-${i}`);
    const result = await startBulkDial({ customerIds, mode: "diana" });
    expect(result.originated).toHaveLength(30);
    expect(result.failed).toHaveLength(0);
    expect(maxEnVuelo()).toBe(12);
  });

  it("con menos clientes que el tope, los workers son los justos (Math.min)", async () => {
    (env as any).CALLCENTER_MAX_CONCURRENT = 12;
    const maxEnVuelo = originateInstrumentado();
    const result = await startBulkDial({ customerIds: ["a", "b", "c", "d", "e"], mode: "diana" });
    expect(result.originated).toHaveLength(5);
    expect(maxEnVuelo()).toBe(5);
  });
});
