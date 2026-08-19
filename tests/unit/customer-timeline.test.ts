import { describe, expect, it } from "vitest";

import { mergeTimelineEvents } from "../../src/modules/customers/customer-timeline.service.js";

const EMPTY = { calls: [], attempts: [], promises: [], whatsapp: [], escalations: [], notes: [], statusHistory: [] };

describe("mergeTimelineEvents", () => {
  it("fusiona todas las fuentes en un stream unico ordenado descendente", () => {
    const events = mergeTimelineEvents({
      ...EMPTY,
      calls: [{ id: "c1", createdAt: "2026-08-10T10:00:00Z", callResult: "PROMISE_OBTAINED", summary: "Prometio pagar." }],
      promises: [{ id: "p1", createdAt: "2026-08-10T10:05:00Z", amount: "250", promisedDate: "2026-08-12", notes: null }],
      whatsapp: [{ id: "w1", createdAt: "2026-08-10T10:06:00Z", templateName: "POST_LLAMADA_PROMESA", status: "SENT" }],
      notes: [{ id: "n1", createdAt: "2026-08-11T09:00:00Z", body: "Cliente llamo para reprogramar", authorId: "u1" }],
      userNames: new Map([["u1", "Maria"]])
    });
    expect(events.map((e) => e.type)).toEqual(["note", "whatsapp", "promise", "call"]);
    expect(events[0].actor).toBe("Maria");
    expect(events[3].title).toContain("Compromiso de pago obtenido");
    expect(events[2].title).toContain("S/ 250");
  });

  it("intentos no contestados aparecen; los contestados (ya son call) se omiten", () => {
    const events = mergeTimelineEvents({
      ...EMPTY,
      attempts: [
        { id: "a1", createdAt: "2026-08-09T10:00:00Z", dialResult: "NO_ANSWER", answered: false, callId: null },
        { id: "a2", createdAt: "2026-08-09T11:00:00Z", dialResult: "ANSWERED", answered: true, callId: "c9" }
      ]
    });
    expect(events).toHaveLength(1);
    expect(events[0].type).toBe("call_attempt");
    expect(events[0].title).toContain("No contestó");
  });

  it("promesa cumplida/incumplida genera eventos propios ademas del alta", () => {
    const events = mergeTimelineEvents({
      ...EMPTY,
      promises: [{
        id: "p1",
        createdAt: "2026-08-01T10:00:00Z",
        amount: "300",
        promisedDate: "2026-08-05",
        brokenAt: "2026-08-06T08:00:00Z"
      }]
    });
    expect(events.map((e) => e.type)).toEqual(["promise_broken", "promise"]);
  });

  it("cambios de estado sin autor se atribuyen a DIANA (sistema)", () => {
    const events = mergeTimelineEvents({
      ...EMPTY,
      statusHistory: [{ id: "s1", createdAt: "2026-08-10T10:00:00Z", field: "collectionStatus", oldValue: "EN_MORA", newValue: "PROMESA", changedBy: null }]
    });
    expect(events[0].title).toBe("Estado de cobranza: EN_MORA → PROMESA");
    expect(events[0].actor).toBe("DIANA");
  });
});
