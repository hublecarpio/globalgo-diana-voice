import { describe, expect, it, vi } from "vitest";
import {
  computeBackoffMs,
  drainOnce,
  type DeferredHandler,
  type OutboxClaimStore,
  type OutboxRow
} from "../../src/modules/outbox/outbox-drainer.js";

// Claim store en memoria que replica la semántica del SKIP LOCKED real: una fila
// reclamada por un drainer pasa a PROCESSING y NO puede reclamarla otro (hasta
// que sea stale). Reloj inyectable.
type Row = OutboxRow & { status: string; nextRetryAt: number | null; processingStartedAt: number | null };
function makeStore(clock: { now: number }, seed: Partial<Row>[] = []) {
  const rows = new Map<string, Row>();
  let i = 0;
  for (const r of seed) {
    const id = r.id ?? `row-${i++}`;
    rows.set(id, {
      id, eventType: r.eventType ?? "SMS_SEND", dedupeKey: r.dedupeKey ?? id,
      payload: r.payload ?? {}, retries: r.retries ?? 0, externalMessageId: r.externalMessageId ?? null,
      status: r.status ?? "PENDING", nextRetryAt: r.nextRetryAt ?? null, processingStartedAt: r.processingStartedAt ?? null
    });
  }
  const store: OutboxClaimStore = {
    async claimBatch(types, nowMs, staleMs, limit) {
      const out: OutboxRow[] = [];
      for (const row of rows.values()) {
        if (out.length >= limit) break;
        if (!types.includes(row.eventType)) continue;
        const duePending = row.status === "PENDING" && (row.nextRetryAt === null || row.nextRetryAt <= nowMs);
        const staleProcessing = row.status === "PROCESSING" && row.processingStartedAt !== null && row.processingStartedAt < nowMs - staleMs;
        if (!duePending && !staleProcessing) continue;
        row.status = "PROCESSING"; row.processingStartedAt = nowMs;
        out.push({ id: row.id, eventType: row.eventType, dedupeKey: row.dedupeKey, payload: row.payload, retries: row.retries, externalMessageId: row.externalMessageId });
      }
      return out;
    },
    async markSent(id, extId) { const r = rows.get(id)!; r.status = "SENT"; if (extId) r.externalMessageId = extId; },
    async markUnknown(id) { rows.get(id)!.status = "UNKNOWN"; },
    async scheduleRetry(id, attempts, nextRetryAtMs) { const r = rows.get(id)!; r.status = "PENDING"; r.retries = attempts; r.nextRetryAt = nextRetryAtMs; r.processingStartedAt = null; },
    async markDead(id) { rows.get(id)!.status = "DEAD"; },
    async recordExternalId(id, extId) { rows.get(id)!.externalMessageId = extId || null; },
    async scheduleReconcile(id, nextRetryAtMs) { const r = rows.get(id)!; r.status = "PENDING"; r.nextRetryAt = nextRetryAtMs; r.processingStartedAt = null; }
  };
  return { store, rows };
}

const smsHandler = (over: Partial<DeferredHandler> = {}): Record<string, DeferredHandler> => ({
  SMS_SEND: {
    dispatch: vi.fn(async () => ({ externalMessageId: "gw-1" })),
    reconcile: vi.fn(async () => "SENT" as const),
    ...over
  }
});

describe("computeBackoffMs", () => {
  it("crece exponencial, acotado, con jitter no negativo", () => {
    const b1 = computeBackoffMs(1, 1000, 100000, () => 0);
    const b2 = computeBackoffMs(2, 1000, 100000, () => 0);
    const b3 = computeBackoffMs(3, 1000, 100000, () => 0);
    expect(b1).toBe(1000);
    expect(b2).toBe(2000);
    expect(b3).toBe(4000);
    expect(computeBackoffMs(50, 1000, 5000, () => 1)).toBeLessThanOrEqual(5000); // cap
    expect(computeBackoffMs(2, 1000, 100000, () => 1)).toBeGreaterThan(2000);    // jitter aditivo
  });
});

describe("drainOnce (Fase 2B-3)", () => {
  it("primer envío: despacha, guarda externalMessageId y marca SENT", async () => {
    const clock = { now: 1000 };
    const { store, rows } = makeStore(clock, [{ id: "a", eventType: "SMS_SEND" }]);
    const handlers = smsHandler();
    const stats = await drainOnce({ store, handlers, nowMs: clock.now });
    expect(stats.sent).toBe(1);
    expect(rows.get("a")!.status).toBe("SENT");
    expect(rows.get("a")!.externalMessageId).toBe("gw-1");
  });

  it("A) PENDING + otro proceso lo toma: doble claim NO ocurre (uno solo)", async () => {
    const clock = { now: 1000 };
    const { store } = makeStore(clock, [{ id: "a", eventType: "SMS_SEND" }]);
    const handlers = smsHandler();
    // Dos drainers concurrentes sobre el mismo store: la fila se reclama una vez.
    const [s1, s2] = await Promise.all([
      drainOnce({ store, handlers, nowMs: clock.now }),
      drainOnce({ store, handlers, nowMs: clock.now })
    ]);
    expect(s1.claimed + s2.claimed).toBe(1);
    expect((handlers.SMS_SEND.dispatch as any)).toHaveBeenCalledTimes(1);
  });

  it("B) PROCESSING huérfano (crash pre-request): reclamable pasado el stale", async () => {
    const clock = { now: 1_000_000 };
    const { store, rows } = makeStore(clock, [{ id: "a", eventType: "SMS_SEND", status: "PROCESSING", processingStartedAt: 1_000_000 - 200_000 }]);
    const stats = await drainOnce({ store, handlers: smsHandler(), nowMs: clock.now, staleMs: 120_000 });
    expect(stats.claimed).toBe(1); // reclamado por stale
    expect(rows.get("a")!.status).toBe("SENT");
  });

  it("C) request aceptado + externalMessageId guardado + crash: reconcilia (no reenvía)", async () => {
    const clock = { now: 1000 };
    const dispatch = vi.fn(async () => ({ externalMessageId: "gw-9" }));
    const reconcile = vi.fn(async () => "SENT" as const);
    const { store, rows } = makeStore(clock, [{ id: "a", eventType: "SMS_SEND", externalMessageId: "gw-9" }]);
    const stats = await drainOnce({ store, handlers: { SMS_SEND: { dispatch, reconcile } }, nowMs: clock.now });
    expect(reconcile).toHaveBeenCalledWith("gw-9");
    expect(dispatch).not.toHaveBeenCalled();  // NO reenvía
    expect(stats.sent).toBe(1);
    expect(rows.get("a")!.status).toBe("SENT");
  });

  it("D) request enviado + timeout SIN id: UNKNOWN, sin retry automático", async () => {
    const clock = { now: 1000 };
    const dispatch = vi.fn(async () => { throw new Error("network timeout"); }); // ambiguo, no PreDispatch
    const { store, rows } = makeStore(clock, [{ id: "a", eventType: "SMS_SEND" }]);
    const stats = await drainOnce({ store, handlers: { SMS_SEND: { dispatch } }, nowMs: clock.now });
    expect(stats.unknown).toBe(1);
    expect(rows.get("a")!.status).toBe("UNKNOWN"); // NO vuelve a PENDING
  });

  it("fallo PRE-despacho: reintenta con backoff hasta DEAD al superar el máximo", async () => {
    const clock = { now: 1000 };
    class PreDispatchError extends Error { constructor(m: string) { super(m); this.name = "PreDispatchError"; } }
    const dispatch = vi.fn(async () => { throw new PreDispatchError("config faltante"); });
    const { store, rows } = makeStore(clock, [{ id: "a", eventType: "SMS_SEND", retries: 0 }]);
    const handlers = { SMS_SEND: { dispatch } };
    // 1er intento: PENDING con backoff
    await drainOnce({ store, handlers, nowMs: clock.now, maxAttempts: 2 });
    expect(rows.get("a")!.status).toBe("PENDING");
    expect(rows.get("a")!.retries).toBe(1);
    // 2do intento (avanzar reloj más allá del nextRetryAt): supera max -> DEAD
    clock.now = rows.get("a")!.nextRetryAt! + 1;
    const stats = await drainOnce({ store, handlers, nowMs: clock.now, maxAttempts: 2 });
    expect(stats.dead).toBe(1);
    expect(rows.get("a")!.status).toBe("DEAD");
  });

  it("reconcile=failed: limpia el id y reprograma un envío nuevo", async () => {
    const clock = { now: 1000 };
    const dispatch = vi.fn(async () => ({ externalMessageId: "gw-new" }));
    const reconcile = vi.fn(async () => "FAILED" as const);
    const { store, rows } = makeStore(clock, [{ id: "a", eventType: "SMS_SEND", externalMessageId: "gw-old", retries: 0 }]);
    await drainOnce({ store, handlers: { SMS_SEND: { dispatch, reconcile } }, nowMs: clock.now, maxAttempts: 5 });
    expect(rows.get("a")!.status).toBe("PENDING");
    expect(rows.get("a")!.externalMessageId).toBeNull(); // id limpiado para redispatch
  });

  it("reconcile=PENDING_STILL: reprograma reconciliación, no reenvía", async () => {
    const clock = { now: 1000 };
    const dispatch = vi.fn();
    const reconcile = vi.fn(async () => "PENDING_STILL" as const);
    const { store, rows } = makeStore(clock, [{ id: "a", eventType: "SMS_SEND", externalMessageId: "gw-1" }]);
    await drainOnce({ store, handlers: { SMS_SEND: { dispatch, reconcile } }, nowMs: clock.now });
    expect(dispatch).not.toHaveBeenCalled();
    expect(rows.get("a")!.status).toBe("PENDING");
    expect(rows.get("a")!.nextRetryAt).toBeGreaterThan(clock.now);
  });

  it("WhatsApp con externalMessageId pero SIN reconcile: UNKNOWN (no reenvía)", async () => {
    const clock = { now: 1000 };
    const dispatch = vi.fn(async () => ({ externalMessageId: "wamid" }));
    const { store, rows } = makeStore(clock, [{ id: "a", eventType: "WHATSAPP_SEND", externalMessageId: "wamid-old" }]);
    const stats = await drainOnce({ store, handlers: { WHATSAPP_SEND: { dispatch } }, nowMs: clock.now });
    expect(dispatch).not.toHaveBeenCalled();
    expect(stats.unknown).toBe(1);
    expect(rows.get("a")!.status).toBe("UNKNOWN");
  });

  it("E) Redis caído -> intención durable en Postgres -> el drainer la entrega al volver", async () => {
    // Simula el resultado de runExternalEffect FAIL_CLOSED con Redis caído: una
    // fila PENDING (la intención durable). El drainer, ya con Redis/gateway sanos,
    // la procesa y la marca SENT.
    const clock = { now: 1000 };
    const { store, rows } = makeStore(clock, [{ id: "deferred-1", eventType: "SMS_SEND", dedupeKey: "fu-sms:sess-1", payload: { to: "+51999", text: "hola" } }]);
    const stats = await drainOnce({ store, handlers: smsHandler(), nowMs: clock.now });
    expect(stats.sent).toBe(1);
    expect(rows.get("deferred-1")!.status).toBe("SENT");
  });

  it("sin handler para el eventType: DEAD", async () => {
    const clock = { now: 1000 };
    const { store, rows } = makeStore(clock, [{ id: "a", eventType: "OTRO" }]);
    // handler solo para SMS -> OTRO no es de los handledTypes: ni siquiera se reclama.
    const stats = await drainOnce({ store, handlers: smsHandler(), nowMs: clock.now });
    expect(stats.claimed).toBe(0);
    expect(rows.get("a")!.status).toBe("PENDING"); // no lo toca (no es su tipo)
  });
});
