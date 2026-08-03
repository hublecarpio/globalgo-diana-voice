import { describe, expect, it, vi } from "vitest";
import {
  PreDispatchError,
  runExternalEffect,
  type RunExternalEffectParams
} from "../../src/modules/voice/external-effect.js";
import type { LockBackend } from "../../src/config/redis-lock.js";
import type { DeferredEffectStore } from "../../src/modules/outbox/outbox.service.js";

// Backends de lock de prueba.
const healthyGrant: LockBackend = {
  tryAcquire: async () => true,
  release: async () => true,
  renew: async () => true
};
const held: LockBackend = {
  tryAcquire: async () => false, // Redis vivo pero la clave ya la tiene otro
  release: async () => false,
  renew: async () => false
};
const unavailable: LockBackend = {
  tryAcquire: async () => { throw new Error("redis-down"); },
  release: async () => false,
  renew: async () => false
};

// Store de intención diferida en memoria (idempotente por dedupeKey).
function makeDeferStore() {
  const keys = new Set<string>();
  const store: DeferredEffectStore = {
    async create({ dedupeKey }) {
      if (keys.has(dedupeKey)) return false;
      keys.add(dedupeKey);
      return true;
    }
  };
  return { store, keys };
}

function baseParams(over: Partial<RunExternalEffectParams> = {}): RunExternalEffectParams {
  return {
    policy: "FAIL_CLOSED",
    lockKey: "send:wa:cust-1:promise-1",
    ttlMs: 20_000,
    dedupeKey: "wa:cust-1:promise-1",
    deferEventType: "WHATSAPP_SEND",
    deferPayload: { customerId: "cust-1" },
    dispatch: vi.fn(async () => ({ externalMessageId: "wamid-1" })),
    ...over
  };
}

describe("runExternalEffect (Fase 2B-2)", () => {
  it("passthrough (enforcement OFF): despacha directo, no toca locks", async () => {
    const dispatch = vi.fn(async () => ({ externalMessageId: "wamid" }));
    const out = await runExternalEffect(baseParams({ dispatch }), { enabled: false });
    expect(dispatch).toHaveBeenCalledTimes(1);
    expect(out.status).toBe("SENT");
    expect(out.suppressed).toBe(false);
  });

  it("10.5 Redis DOWN + DEGRADE_SAFE: la operación continúa (ejecuta)", async () => {
    const dispatch = vi.fn(async () => ({ externalMessageId: "id" }));
    const { store, keys } = makeDeferStore();
    const out = await runExternalEffect(
      baseParams({ policy: "DEGRADE_SAFE", dispatch }),
      { enabled: true, backend: unavailable, deferStore: store }
    );
    expect(dispatch).toHaveBeenCalledTimes(1);
    expect(out.status).toBe("SENT");
    expect(keys.size).toBe(0); // no difiere
  });

  it("10.6 Redis DOWN + FAIL_CLOSED: NO ejecuta y crea intención durable PENDING", async () => {
    const dispatch = vi.fn(async () => ({ externalMessageId: "id" }));
    const { store, keys } = makeDeferStore();
    const out = await runExternalEffect(
      baseParams({ policy: "FAIL_CLOSED", dispatch }),
      { enabled: true, backend: unavailable, deferStore: store }
    );
    expect(dispatch).not.toHaveBeenCalled();       // NO se envía
    expect(out.status).toBe("DEFERRED");
    expect(out.suppressed).toBe(true);             // el llamador no debe afirmar "enviado"
    expect(keys.has("wa:cust-1:promise-1")).toBe(true); // intención durable creada
  });

  it("10.7 doble defer con la misma dedupeKey: una sola intención durable", async () => {
    const { store, keys } = makeDeferStore();
    const p = () => runExternalEffect(baseParams({ dispatch: vi.fn(async () => ({})) }), { enabled: true, backend: unavailable, deferStore: store });
    await p();
    await p();
    expect(keys.size).toBe(1);
  });

  it("10.8 fallo PRE-despacho: FAILED (seguro reintentar), no ambiguo", async () => {
    const dispatch = vi.fn(async () => { throw new PreDispatchError("config faltante"); });
    const out = await runExternalEffect(baseParams({ dispatch }), { enabled: true, backend: healthyGrant });
    expect(out.status).toBe("FAILED");
    expect(out.suppressed).toBe(true);
  });

  it("10.9 timeout TRAS despacho: UNKNOWN, sin retry automático", async () => {
    const dispatch = vi.fn(async () => { throw new Error("network timeout"); });
    const out = await runExternalEffect(baseParams({ dispatch }), { enabled: true, backend: healthyGrant });
    expect(out.status).toBe("UNKNOWN");
    expect(dispatch).toHaveBeenCalledTimes(1); // NO reintenta a ciegas
  });

  it("10.10 SMS (gateway) con Redis sano: el adapter se llama UNA vez y se acepta", async () => {
    const smsDispatch = vi.fn(async () => ({ externalMessageId: "23" })); // id entero del gateway SIM7600
    const release = vi.fn(async () => true);
    const backend: LockBackend = { tryAcquire: async () => true, release, renew: async () => true };
    const out = await runExternalEffect(
      baseParams({ lockKey: "send:sms:fu:sess-1", dedupeKey: "fu-sms:sess-1", deferEventType: "SMS_SEND", dispatch: smsDispatch }),
      { enabled: true, backend }
    );
    expect(smsDispatch).toHaveBeenCalledTimes(1);
    expect(out.status).toBe("ACCEPTED");
    expect(out.externalMessageId).toBe("23");
    expect(release).toHaveBeenCalledTimes(1); // libera el lock al final
  });

  it("10.11 WhatsApp con Redis sano: el adapter se llama UNA vez y se acepta", async () => {
    const waDispatch = vi.fn(async () => ({ externalMessageId: "wamid-xyz" }));
    const out = await runExternalEffect(baseParams({ dispatch: waDispatch }), { enabled: true, backend: healthyGrant });
    expect(waDispatch).toHaveBeenCalledTimes(1);
    expect(out.status).toBe("ACCEPTED");
    expect(out.externalMessageId).toBe("wamid-xyz");
  });

  it("lock ocupado por otro dueño (Redis vivo): SKIPPED, no duplica", async () => {
    const dispatch = vi.fn(async () => ({}));
    const out = await runExternalEffect(baseParams({ dispatch }), { enabled: true, backend: held });
    expect(dispatch).not.toHaveBeenCalled();
    expect(out.status).toBe("SKIPPED");
    expect(out.suppressed).toBe(true);
  });
});
