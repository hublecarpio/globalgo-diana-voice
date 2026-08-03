import { describe, expect, it, vi } from "vitest";
import {
  TOOL_EXECUTION_STALE_MS,
  buildToolIdempotencyKey,
  runWithToolIdempotency,
  type ToolClaim,
  type ToolExecutionStore
} from "../../src/modules/voice/tool-idempotency.js";
import type { RealtimeToolResult } from "../../src/modules/voice/realtime-tools.js";

// Store en memoria que replica la maquina de estados de prismaToolExecutionStore
// (PROCESSING/DONE/FAILED + reclamo de stale) con un reloj inyectable para probar
// el vencimiento del "lease" DB de forma determinista.
type Row = { status: "PROCESSING" | "DONE" | "FAILED"; result?: RealtimeToolResult; startedAt: number; attempts: number };
function makeMemoryStore(clock: { now: number }) {
  const rows = new Map<string, Row>();
  const store: ToolExecutionStore = {
    async claim(key, _meta, staleMs): Promise<ToolClaim> {
      const row = rows.get(key);
      if (!row) {
        rows.set(key, { status: "PROCESSING", startedAt: clock.now, attempts: 1 });
        return { state: "fresh" };
      }
      if (row.status === "DONE") return { state: "done", result: row.result ?? { output: "{}" } };
      if (row.status === "FAILED") {
        row.status = "PROCESSING"; row.startedAt = clock.now; row.attempts += 1;
        return { state: "fresh" };
      }
      // PROCESSING: reclamar solo si stale.
      if (clock.now - row.startedAt > staleMs) {
        row.startedAt = clock.now; row.attempts += 1;
        return { state: "fresh" };
      }
      return { state: "inflight" };
    },
    async markDone(key, result) {
      const row = rows.get(key);
      if (row) { row.status = "DONE"; row.result = result; }
    },
    async markFailed(key) {
      const row = rows.get(key);
      if (row) row.status = "FAILED";
    }
  };
  return { store, rows };
}

const OK: RealtimeToolResult = { output: JSON.stringify({ ok: true, id: "promise-1" }) };

describe("buildToolIdempotencyKey", () => {
  it("es determinista y distingue tool / sesion / turno / args", () => {
    const a = buildToolIdempotencyKey("register_promise", "sess-1", 4, '[["monto",100]]');
    const b = buildToolIdempotencyKey("register_promise", "sess-1", 4, '[["monto",100]]');
    expect(a).toBe(b); // mismo input -> misma clave (retry-safe)
    expect(a).toMatch(/^register_promise:sess-1:t4:[0-9a-f]{16}$/);
    // Cambiar cualquier componente cambia la clave.
    expect(buildToolIdempotencyKey("register_promise", "sess-1", 5, '[["monto",100]]')).not.toBe(a);
    expect(buildToolIdempotencyKey("escalate_human", "sess-1", 4, '[["monto",100]]')).not.toBe(a);
    expect(buildToolIdempotencyKey("register_promise", "sess-2", 4, '[["monto",100]]')).not.toBe(a);
    expect(buildToolIdempotencyKey("register_promise", "sess-1", 4, '[["monto",200]]')).not.toBe(a);
  });
  it("usa 'nosession' cuando no hay sessionId", () => {
    expect(buildToolIdempotencyKey("escalate_human", null, 1, "[]")).toMatch(/^escalate_human:nosession:t1:/);
  });
});

describe("runWithToolIdempotency — escenarios", () => {
  it("primera ejecucion: corre el efecto y persiste DONE", async () => {
    const clock = { now: 1_000 };
    const { store, rows } = makeMemoryStore(clock);
    const run = vi.fn(async () => OK);
    const out = await runWithToolIdempotency(store, "k1", { toolName: "register_promise", sessionId: "s" }, run);
    expect(run).toHaveBeenCalledTimes(1);
    expect(out).toEqual({ result: OK, replayed: false });
    expect(rows.get("k1")?.status).toBe("DONE");
  });

  it("replay: misma clave ya DONE -> NO corre el efecto, devuelve resultado cacheado", async () => {
    const clock = { now: 1_000 };
    const { store } = makeMemoryStore(clock);
    const run1 = vi.fn(async () => OK);
    await runWithToolIdempotency(store, "k1", { toolName: "register_promise", sessionId: "s" }, run1);
    const run2 = vi.fn(async () => ({ output: "OTRO" }));
    const out = await runWithToolIdempotency(store, "k1", { toolName: "register_promise", sessionId: "s" }, run2);
    expect(run2).not.toHaveBeenCalled();          // efecto NO repetido
    expect(out).toEqual({ result: OK, replayed: true });
  });

  it("falla a mitad: marca FAILED y re-lanza", async () => {
    const clock = { now: 1_000 };
    const { store, rows } = makeMemoryStore(clock);
    const boom = new Error("db boom");
    await expect(
      runWithToolIdempotency(store, "k1", { toolName: "register_promise", sessionId: "s" }, async () => { throw boom; })
    ).rejects.toBe(boom);
    expect(rows.get("k1")?.status).toBe("FAILED");
  });

  it("retry tras fallo: una FAILED se reclama y vuelve a correr", async () => {
    const clock = { now: 1_000 };
    const { store, rows } = makeMemoryStore(clock);
    await runWithToolIdempotency(store, "k1", { toolName: "register_promise", sessionId: "s" }, async () => { throw new Error("x"); }).catch(() => undefined);
    const run = vi.fn(async () => OK);
    const out = await runWithToolIdempotency(store, "k1", { toolName: "register_promise", sessionId: "s" }, run);
    expect(run).toHaveBeenCalledTimes(1);          // reintento permitido
    expect(out.replayed).toBe(false);
    expect(rows.get("k1")?.status).toBe("DONE");
  });

  it("proceso muerto: un PROCESSING stale es reclamable; uno reciente queda in-flight", async () => {
    const clock = { now: 1_000 };
    const { store } = makeMemoryStore(clock);
    // Simular "insertó PROCESSING y murió": claim fresh sin markDone.
    const first = await store.claim("k1", { toolName: "register_promise", sessionId: "s" }, TOOL_EXECUTION_STALE_MS);
    expect(first.state).toBe("fresh");
    // Reintento inmediato con la misma clave: el dueño parece vivo -> in-flight (no duplicar).
    const runInflight = vi.fn(async () => OK);
    const outInflight = await runWithToolIdempotency(store, "k1", { toolName: "register_promise", sessionId: "s" }, runInflight);
    expect(runInflight).not.toHaveBeenCalled();
    expect(outInflight.replayed).toBe(true);
    expect(JSON.parse(outInflight.result.output)).toMatchObject({ idempotent: true, inflight: true });
    // Pasado el umbral de staleness, el PROCESSING colgado se reclama y corre.
    clock.now += TOOL_EXECUTION_STALE_MS + 1;
    const runStale = vi.fn(async () => OK);
    const outStale = await runWithToolIdempotency(store, "k1", { toolName: "register_promise", sessionId: "s" }, runStale);
    expect(runStale).toHaveBeenCalledTimes(1);
    expect(outStale.replayed).toBe(false);
  });

  it("store degradado (DB caida): corre best-effort sin persistir", async () => {
    const degraded: ToolExecutionStore = {
      claim: async () => ({ state: "degraded" }),
      markDone: vi.fn(async () => undefined),
      markFailed: vi.fn(async () => undefined)
    };
    const run = vi.fn(async () => OK);
    const out = await runWithToolIdempotency(degraded, "k1", { toolName: "register_promise", sessionId: "s" }, run);
    expect(run).toHaveBeenCalledTimes(1);
    expect(out).toEqual({ result: OK, replayed: false });
    expect(degraded.markDone).not.toHaveBeenCalled(); // no persiste en modo degradado
  });

  it("dos llamadas secuenciales con la misma clave: efecto una sola vez", async () => {
    const clock = { now: 1_000 };
    const { store } = makeMemoryStore(clock);
    const run = vi.fn(async () => OK);
    await runWithToolIdempotency(store, "k1", { toolName: "escalate_human", sessionId: "s" }, run);
    await runWithToolIdempotency(store, "k1", { toolName: "escalate_human", sessionId: "s" }, run);
    expect(run).toHaveBeenCalledTimes(1);
  });
});
