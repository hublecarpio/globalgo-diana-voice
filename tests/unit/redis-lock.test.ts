import { describe, expect, it } from "vitest";
import { acquireLock, releaseLock, renewLock, type LockBackend } from "../../src/config/redis-lock.js";

// Backend en memoria con la MISMA semántica token+expiración que el Lua real de
// redisLockBackend (compare-and-del / compare-and-pexpire). Reloj inyectable para
// probar expiración de forma determinista.
function makeMemoryBackend(clock: { now: number }): LockBackend & { down?: boolean } {
  const store = new Map<string, { token: string; expiresAt: number }>();
  return {
    async tryAcquire(key, token, ttlMs) {
      const e = store.get(key);
      if (e && e.expiresAt > clock.now) return false; // ocupado y vigente
      store.set(key, { token, expiresAt: clock.now + ttlMs });
      return true;
    },
    async release(key, token) {
      const e = store.get(key);
      if (e && e.token === token) { store.delete(key); return true; }
      return false; // token ajeno: NO borra
    },
    async renew(key, token, ttlMs) {
      const e = store.get(key);
      if (e && e.token === token && e.expiresAt > clock.now) { e.expiresAt = clock.now + ttlMs; return true; }
      return false;
    }
  };
}

/** Backend que simula Redis caído (lanza al adquirir). */
const unavailableBackend: LockBackend = {
  tryAcquire: async () => { throw new Error("redis-unavailable"); },
  release: async () => false,
  renew: async () => false
};

describe("redis-lock (Fase 2B-2)", () => {
  it("10.1 dos adquisiciones de la misma clave: solo una entra", async () => {
    const clock = { now: 1_000 };
    const backend = makeMemoryBackend(clock);
    const a = await acquireLock("k", 5_000, backend);
    const b = await acquireLock("k", 5_000, backend);
    expect(a.ok).toBe(true);
    expect(b).toEqual({ ok: false, reason: "held" });
  });

  it("10.2 release con token incorrecto NO borra el lock", async () => {
    const clock = { now: 1_000 };
    const backend = makeMemoryBackend(clock);
    const a = await acquireLock("k", 5_000, backend);
    expect(a.ok).toBe(true);
    const releasedWrong = await releaseLock("k", "token-ajeno", backend);
    expect(releasedWrong).toBe(false);
    // El lock sigue vivo: otro no puede adquirir.
    expect(await acquireLock("k", 5_000, backend)).toEqual({ ok: false, reason: "held" });
    // El dueño real sí libera.
    expect(await releaseLock("k", (a as any).token, backend)).toBe(true);
    expect((await acquireLock("k", 5_000, backend)).ok).toBe(true);
  });

  it("10.3 lock expira: otro dueño puede adquirir", async () => {
    const clock = { now: 1_000 };
    const backend = makeMemoryBackend(clock);
    expect((await acquireLock("k", 5_000, backend)).ok).toBe(true);
    expect((await acquireLock("k", 5_000, backend)).ok).toBe(false); // aún vigente
    clock.now += 5_001; // vencido
    expect((await acquireLock("k", 5_000, backend)).ok).toBe(true);
  });

  it("10.4 renovación: solo el dueño renueva; extiende la vigencia", async () => {
    const clock = { now: 1_000 };
    const backend = makeMemoryBackend(clock);
    const a = await acquireLock("k", 5_000, backend);
    const token = (a as any).token as string;
    // Token ajeno NO renueva.
    expect(await renewLock("k", "otro", 5_000, backend)).toBe(false);
    // El dueño renueva justo antes de expirar.
    clock.now += 4_000;
    expect(await renewLock("k", token, 5_000, backend)).toBe(true);
    // Con la renovación, en el instante en que habría expirado el TTL original sigue vivo.
    clock.now += 2_000; // total 6000 desde adquisición, pero renovado a now=5000 -> expira 10000
    expect((await acquireLock("k", 5_000, backend)).ok).toBe(false);
  });

  it("Redis caído: acquire devuelve 'unavailable' (no lanza)", async () => {
    expect(await acquireLock("k", 5_000, unavailableBackend)).toEqual({ ok: false, reason: "unavailable" });
  });
});
