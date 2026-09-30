import { beforeEach, describe, expect, it, vi } from "vitest";

const prismaMock = vi.hoisted(() => ({
  apiCall: { findUnique: vi.fn() },
  apiAgent: { findUnique: vi.fn() },
  outboxEvent: { findMany: vi.fn() }
}));
vi.mock("../../src/config/database.js", () => ({ prisma: prismaMock }));

import {
  API_WEBHOOK_EVENT_NAMES,
  apiWebhookDedupeKey,
  getApiCallWebhookEvents,
  mapWebhookDeliveryStatus
} from "../../src/modules/voiceapi/voice-api.service.js";

const CALL_ID = "55555555-5555-4555-8555-555555555555";
const AGENT_ID = "66666666-6666-4666-8666-666666666666";
const T0 = new Date("2026-07-29T10:00:00.000Z");

function fila(evento: string, over: Record<string, unknown> = {}) {
  return {
    dedupeKey: apiWebhookDedupeKey(CALL_ID, evento),
    status: "SENT",
    retries: 0,
    nextRetryAt: null,
    lastError: null,
    createdAt: T0,
    processedAt: T0,
    ...over
  };
}

function conLlamada(over: Record<string, unknown> = {}) {
  prismaMock.apiCall.findUnique.mockResolvedValue({
    id: CALL_ID,
    agentId: AGENT_ID,
    status: "ended",
    startedAt: T0,
    summary: "resumen",
    ...over
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  prismaMock.apiAgent.findUnique.mockResolvedValue({ webhookUrl: "https://consumidor.test/hook" });
  prismaMock.outboxEvent.findMany.mockResolvedValue([]);
});

describe("mapWebhookDeliveryStatus", () => {
  it("tabla exhaustiva; el default NUNCA reporta delivered", () => {
    expect(mapWebhookDeliveryStatus("SENT")).toBe("delivered");
    expect(mapWebhookDeliveryStatus("PROCESSED")).toBe("delivered");
    expect(mapWebhookDeliveryStatus("PENDING")).toBe("pending");
    expect(mapWebhookDeliveryStatus("PROCESSING")).toBe("pending");
    expect(mapWebhookDeliveryStatus("DEAD")).toBe("failed");
    expect(mapWebhookDeliveryStatus("FAILED")).toBe("failed");
    expect(mapWebhookDeliveryStatus("UNKNOWN")).toBe("unknown");
    expect(mapWebhookDeliveryStatus("WAT")).toBe("unknown");
  });
});

describe("apiWebhookDedupeKey", () => {
  it("coincide con el literal que escribe enqueueApiWebhook (guardia anti-drift)", () => {
    expect(apiWebhookDedupeKey(CALL_ID, "call_started")).toBe(`apiwh:${CALL_ID}:call_started`);
    expect([...API_WEBHOOK_EVENT_NAMES]).toEqual(["call_started", "call_ended", "call_analyzed"]);
  });
});

describe("getApiCallWebhookEvents", () => {
  it("consulta el outbox por las 3 claves exactas (indice unico, sin scan por prefijo)", async () => {
    conLlamada();
    await getApiCallWebhookEvents(CALL_ID);
    expect(prismaMock.outboxEvent.findMany).toHaveBeenCalledTimes(1);
    const where = prismaMock.outboxEvent.findMany.mock.calls[0][0].where;
    expect(where.eventType).toBe("API_WEBHOOK");
    expect(where.dedupeKey.in).toEqual([
      `apiwh:${CALL_ID}:call_started`,
      `apiwh:${CALL_ID}:call_ended`,
      `apiwh:${CALL_ID}:call_analyzed`
    ]);
    const serializado = JSON.stringify(where);
    expect(serializado).not.toContain("startsWith");
    expect(serializado).not.toContain("contains");
    expect(serializado).not.toContain("mode");
  });

  it("camino feliz: 3 eventos entregados, sin faltantes", async () => {
    conLlamada();
    prismaMock.outboxEvent.findMany.mockResolvedValue([
      fila("call_started", { status: "PROCESSED" }),
      fila("call_ended"),
      fila("call_analyzed")
    ]);
    const view = await getApiCallWebhookEvents(CALL_ID);
    expect(view!.events).toHaveLength(3);
    for (const evento of view!.events) {
      expect(evento.status).toBe("delivered");
      expect(evento.attempts).toBe(0);
      expect(evento.last_error).toBeNull();
      expect(evento.created_at).toBe("2026-07-29T10:00:00.000Z");
      expect(evento.processed_at).toBe("2026-07-29T10:00:00.000Z");
      expect(evento.next_retry_at).toBeNull();
    }
    expect(view!.missing_events).toEqual([]);
    expect(view!.webhook_configured).toBe(true);
    expect(view!.call_id).toBe(CALL_ID);
    expect(view!.agent_id).toBe(AGENT_ID);
  });

  it("orden canonico determinista aunque el motor devuelva otro orden", async () => {
    conLlamada();
    prismaMock.outboxEvent.findMany.mockResolvedValue([fila("call_analyzed"), fila("call_started"), fila("call_ended")]);
    const view = await getApiCallWebhookEvents(CALL_ID);
    expect(view!.events.map((e) => e.event)).toEqual(["call_started", "call_ended", "call_analyzed"]);
  });

  it("fallo ambiguo real de hoy: UNKNOWN con attempts 0 (el drainer no reclama esas filas)", async () => {
    conLlamada({ status: "in_progress", summary: null });
    prismaMock.outboxEvent.findMany.mockResolvedValue([
      fila("call_started", { status: "UNKNOWN", lastError: "ambiguo sin id: webhook respondio 500", retries: 0, processedAt: null })
    ]);
    const view = await getApiCallWebhookEvents(CALL_ID);
    expect(view!.events[0]).toMatchObject({
      status: "unknown",
      outbox_status: "UNKNOWN",
      attempts: 0,
      last_error: "ambiguo sin id: webhook respondio 500",
      processed_at: null
    });
  });

  it("pendiente con reintento programado conserva attempts, next_retry_at y last_error", async () => {
    conLlamada({ status: "in_progress", summary: null });
    const futuro = new Date("2026-07-29T10:05:00.000Z");
    prismaMock.outboxEvent.findMany.mockResolvedValue([
      fila("call_started", { status: "PENDING", retries: 2, nextRetryAt: futuro, lastError: "timeout", processedAt: null })
    ]);
    const view = await getApiCallWebhookEvents(CALL_ID);
    expect(view!.events[0]).toMatchObject({
      status: "pending",
      attempts: 2,
      next_retry_at: "2026-07-29T10:05:00.000Z",
      last_error: "timeout"
    });
  });

  it("dead-letter: DEAD -> failed y attempts = retries de la fila (no se inventa +1)", async () => {
    conLlamada({ summary: null });
    prismaMock.outboxEvent.findMany.mockResolvedValue([
      fila("call_ended", { status: "DEAD", retries: 5, lastError: "max intentos" })
    ]);
    const view = await getApiCallWebhookEvents(CALL_ID);
    expect(view!.events[0]).toMatchObject({ status: "failed", attempts: 5, last_error: "max intentos" });
  });

  it("webhook_configured=false: 'delivered' no significa que el consumidor lo recibiera", async () => {
    for (const webhookUrl of [null, "   "]) {
      vi.clearAllMocks();
      conLlamada({ summary: null });
      prismaMock.apiAgent.findUnique.mockResolvedValue({ webhookUrl });
      prismaMock.outboxEvent.findMany.mockResolvedValue([fila("call_ended")]);
      const view = await getApiCallWebhookEvents(CALL_ID);
      expect(view!.webhook_configured).toBe(false);
      expect(view!.events[0].status).toBe("delivered");
    }
  });

  it("missing_events: lo que debio emitirse y no tiene fila, en orden canonico", async () => {
    conLlamada(); // startedAt + ended + summary => los 3 esperados
    prismaMock.outboxEvent.findMany.mockResolvedValue([fila("call_started")]);
    const view = await getApiCallWebhookEvents(CALL_ID);
    expect(view!.events).toHaveLength(1);
    expect(view!.missing_events).toEqual(["call_ended", "call_analyzed"]);
  });

  it("missing_events NO inventa expectativas (no_answer y llamada recien registrada)", async () => {
    conLlamada({ startedAt: null, summary: null });
    prismaMock.outboxEvent.findMany.mockResolvedValue([fila("call_ended")]);
    expect((await getApiCallWebhookEvents(CALL_ID))!.missing_events).toEqual([]);

    vi.clearAllMocks();
    prismaMock.apiAgent.findUnique.mockResolvedValue({ webhookUrl: null });
    conLlamada({ status: "registered", startedAt: null, summary: null });
    prismaMock.outboxEvent.findMany.mockResolvedValue([]);
    const view = await getApiCallWebhookEvents(CALL_ID);
    expect(view!.events).toEqual([]);
    expect(view!.missing_events).toEqual([]);
  });

  it("404 y robustez: sin ApiCall no consulta outbox ni agente; filas ajenas se ignoran", async () => {
    prismaMock.apiCall.findUnique.mockResolvedValue(null);
    expect(await getApiCallWebhookEvents(CALL_ID)).toBeNull();
    expect(prismaMock.outboxEvent.findMany).not.toHaveBeenCalled();
    expect(prismaMock.apiAgent.findUnique).not.toHaveBeenCalled();

    vi.clearAllMocks();
    prismaMock.apiAgent.findUnique.mockResolvedValue({ webhookUrl: null });
    conLlamada({ summary: null });
    prismaMock.outboxEvent.findMany.mockResolvedValue([
      { ...fila("call_ended"), dedupeKey: "apiwh:otra-llamada:call_ended" },
      { ...fila("call_ended"), dedupeKey: null },
      fila("call_ended")
    ]);
    const view = await getApiCallWebhookEvents(CALL_ID);
    expect(view!.events).toHaveLength(1);
    expect(view!.events[0].event).toBe("call_ended");
  });
});
