import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.hoisted(() => {
  vi.stubEnv("OPENAI_API_KEY", "test-key");
});

const prismaMock = vi.hoisted(() => ({
  voiceSession: { update: vi.fn() },
  call: { update: vi.fn() },
  customer: { findUnique: vi.fn(), update: vi.fn() },
  customerStatusHistory: { createMany: vi.fn() },
  paymentPromise: { findFirst: vi.fn() }
}));

vi.mock("../../src/config/database.js", () => ({ prisma: prismaMock }));

import {
  closeCallBusinessOutcome,
  countCustomerTurns,
  deriveBusinessResult,
  mapCollectionStatus,
  resolveCallResult,
  summarizeTranscript
} from "../../src/modules/voice/call-closure.service.js";

const CUSTOMER_TURN = { speaker: "CUSTOMER", inputText: "no puedo pagar" };
const DIANA_TURN = { speaker: "DIANA", outputText: "entiendo, veamos opciones" };

beforeEach(() => {
  vi.clearAllMocks();
  prismaMock.voiceSession.update.mockResolvedValue({});
  prismaMock.call.update.mockResolvedValue({});
  prismaMock.customer.findUnique.mockResolvedValue({ collectionStatus: "EN_MORA" });
  prismaMock.customer.update.mockResolvedValue({});
  prismaMock.customerStatusHistory.createMany.mockResolvedValue({ count: 1 });
});

afterEach(() => vi.unstubAllGlobals());

describe("deriveBusinessResult / resolveCallResult / mapCollectionStatus", () => {
  it("promesa creada -> PROMISE_OBTAINED -> PROMESA", () => {
    const r = deriveBusinessResult({ id: "c1", promiseId: "p1" }, 4);
    expect(r).toBe("PROMISE_OBTAINED");
    expect(mapCollectionStatus(r!)).toBe("PROMESA");
  });

  it("do-not-call gana sobre todo lo demas", () => {
    expect(deriveBusinessResult({ id: "c1", promiseId: "p1", doNotCallRequested: true }, 4)).toBe("DO_NOT_CALL");
  });

  it("contacto validado sin compromiso -> CONTACTED_NO_COMMITMENT (sin tocar collectionStatus)", () => {
    const r = deriveBusinessResult({ id: "c1", identityValidationStatus: "VALIDATED" }, 3);
    expect(r).toBe("CONTACTED_NO_COMMITMENT");
    expect(mapCollectionStatus(r!)).toBeNull();
  });

  it("sin turnos del cliente -> null (no pisa NO_ANSWER/TECHNICAL_ERROR)", () => {
    expect(deriveBusinessResult({ id: "c1" }, 0)).toBeNull();
  });

  it("un resultado fuerte pisa uno debil, pero no al reves", () => {
    expect(resolveCallResult("CONTACTED_NOT_VALIDATED", "PROMISE_OBTAINED")).toBe("PROMISE_OBTAINED");
    expect(resolveCallResult("PROMISE_OBTAINED", "CONTACTED_NO_COMMITMENT")).toBeNull();
    expect(resolveCallResult(null, "CONTACTED_NO_COMMITMENT")).toBe("CONTACTED_NO_COMMITMENT");
  });

  it("countCustomerTurns ignora turnos de DIANA y vacios", () => {
    expect(countCustomerTurns([DIANA_TURN, CUSTOMER_TURN, { speaker: "CUSTOMER", inputText: "  " }])).toBe(1);
  });
});

describe("summarizeTranscript", () => {
  it("llama al LLM y devuelve el resumen", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => ({
      ok: true,
      json: async () => ({ choices: [{ message: { content: "Cliente sin liquidez; prometió pagar S/250 el viernes." } }] })
    })) as any);
    const s = await summarizeTranscript([CUSTOMER_TURN, DIANA_TURN, CUSTOMER_TURN, DIANA_TURN]);
    expect(s).toContain("prometió");
  });

  it("transcripcion demasiado corta -> null sin llamar al LLM", async () => {
    const f = vi.fn();
    vi.stubGlobal("fetch", f as any);
    expect(await summarizeTranscript([CUSTOMER_TURN])).toBeNull();
    expect(f).not.toHaveBeenCalled();
  });

  it("error del proveedor -> null (best-effort)", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => ({ ok: false, status: 500 })) as any);
    expect(await summarizeTranscript([CUSTOMER_TURN, DIANA_TURN, CUSTOMER_TURN])).toBeNull();
  });
});

describe("closeCallBusinessOutcome (integracion del cierre)", () => {
  const baseSession = {
    id: "s1",
    customerId: "cust-1",
    callId: "call-1",
    turns: [DIANA_TURN, CUSTOMER_TURN, DIANA_TURN, CUSTOMER_TURN]
  };

  it("con promesa: escribe callResult, resumen, collectionStatus=PROMESA + historial + lastCallAt", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => ({
      ok: true,
      json: async () => ({ choices: [{ message: { content: "Resumen IA." } }] })
    })) as any);
    await closeCallBusinessOutcome({ ...baseSession, call: { id: "call-1", promiseId: "p1", callResult: null } });

    // resumen en sesion y call
    expect(prismaMock.voiceSession.update).toHaveBeenCalledWith(expect.objectContaining({ data: { summary: "Resumen IA." } }));
    // callResult de negocio
    const callUpdates = prismaMock.call.update.mock.calls.map((c) => c[0].data);
    expect(callUpdates).toContainEqual({ callResult: "PROMISE_OBTAINED" });
    // cliente: lastCallAt + collectionStatus
    const custData = prismaMock.customer.update.mock.calls[0][0].data;
    expect(custData.lastCallAt).toBeInstanceOf(Date);
    expect(custData.collectionStatus).toBe("PROMESA");
    // historial de transicion
    expect(prismaMock.customerStatusHistory.createMany).toHaveBeenCalled();
  });

  it("sin turnos del cliente: no resume, no toca estado ni lastCallAt", async () => {
    const f = vi.fn();
    vi.stubGlobal("fetch", f as any);
    await closeCallBusinessOutcome({ ...baseSession, turns: [DIANA_TURN], call: { id: "call-1", callResult: null } });
    expect(f).not.toHaveBeenCalled();
    expect(prismaMock.customer.update).not.toHaveBeenCalled();
  });

  it("nunca lanza aunque todo falle", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => { throw new Error("net"); }) as any);
    prismaMock.customer.findUnique.mockRejectedValue(new Error("db"));
    await expect(
      closeCallBusinessOutcome({ ...baseSession, call: { id: "call-1", promiseId: "p1" } })
    ).resolves.toBeUndefined();
  });
});
