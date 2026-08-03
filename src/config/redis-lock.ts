// Fase 2B-2: lock distribuido reusable sobre Redis (SET key token NX PX ttl).
// - token de propiedad (UUID) por adquisicion,
// - release compare-and-delete via Lua (NUNCA borra el lock de otro),
// - renew compare-and-PEXPIRE via Lua,
// - deteccion de perdida de propiedad (renew/release devuelven false),
// - SIN Redlock multinodo (una instancia Redis; nuestro modelo no es bizantino).
// El backend es inyectable: produccion usa Redis; los tests usan uno en memoria
// con la MISMA semantica de token+expiracion (la equivalencia con el Lua real
// queda documentada; el Lua se prueba en integracion con Redis real).
import { randomUUID } from "node:crypto";
import { getRedis } from "./redis.js";
import { logger } from "./logger.js";

/** Resultado de intentar adquirir: distingue "ocupado" (Redis vivo) de "no disponible" (Redis caido). */
export type LockAcquire =
  | { ok: true; token: string }
  | { ok: false; reason: "held" }        // Redis vivo, la clave ya la tiene otro
  | { ok: false; reason: "unavailable" }; // Redis caido/error: no hay exclusion posible

export interface LockBackend {
  /** SET key token NX PX ttl. true=adquirido, false=ocupado. Lanza si Redis no responde. */
  tryAcquire(key: string, token: string, ttlMs: number): Promise<boolean>;
  /** compare-and-del: borra solo si el valor sigue siendo `token`. */
  release(key: string, token: string): Promise<boolean>;
  /** compare-and-pexpire: extiende solo si el valor sigue siendo `token`. */
  renew(key: string, token: string, ttlMs: number): Promise<boolean>;
}

const RELEASE_LUA =
  "if redis.call('get', KEYS[1]) == ARGV[1] then return redis.call('del', KEYS[1]) else return 0 end";
const RENEW_LUA =
  "if redis.call('get', KEYS[1]) == ARGV[1] then return redis.call('pexpire', KEYS[1], ARGV[2]) else return 0 end";

/** Backend de produccion: ioredis SET NX PX + Lua compare-and-*. */
export const redisLockBackend: LockBackend = {
  async tryAcquire(key, token, ttlMs) {
    const redis = await getRedis();
    if (!redis) throw new Error("redis-unavailable");
    const res = await redis.set(key, token, "PX", ttlMs, "NX");
    return res === "OK";
  },
  async release(key, token) {
    const redis = await getRedis();
    if (!redis) return false;
    const res = (await redis.eval(RELEASE_LUA, 1, key, token)) as number;
    return res === 1;
  },
  async renew(key, token, ttlMs) {
    const redis = await getRedis();
    if (!redis) return false;
    const res = (await redis.eval(RENEW_LUA, 1, key, token, String(ttlMs))) as number;
    return res === 1;
  }
};

/**
 * Adquiere un lock. Devuelve el token si se adquirio; "held" si otro lo tiene con
 * Redis vivo; "unavailable" si Redis no responde (el llamador aplica su politica
 * fail-open/fail-closed). Nunca lanza.
 */
export async function acquireLock(key: string, ttlMs: number, backend: LockBackend = redisLockBackend): Promise<LockAcquire> {
  const token = randomUUID();
  try {
    const got = await backend.tryAcquire(key, token, ttlMs);
    return got ? { ok: true, token } : { ok: false, reason: "held" };
  } catch (error) {
    logger.warn({ error, key }, "redis-lock: backend no disponible al adquirir");
    return { ok: false, reason: "unavailable" };
  }
}

/** Libera si seguimos siendo el dueño (compare-and-del). No lanza. */
export async function releaseLock(key: string, token: string, backend: LockBackend = redisLockBackend): Promise<boolean> {
  try {
    return await backend.release(key, token);
  } catch (error) {
    logger.warn({ error, key }, "redis-lock: fallo al liberar (best-effort)");
    return false;
  }
}

/** Renueva si seguimos siendo el dueño (compare-and-pexpire). false = perdimos la propiedad. */
export async function renewLock(key: string, token: string, ttlMs: number, backend: LockBackend = redisLockBackend): Promise<boolean> {
  try {
    return await backend.renew(key, token, ttlMs);
  } catch (error) {
    logger.warn({ error, key }, "redis-lock: fallo al renovar");
    return false;
  }
}
