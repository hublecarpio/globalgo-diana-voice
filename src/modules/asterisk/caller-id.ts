import { env } from "../../config/env.js";

/**
 * Rotacion de caller ID sobre un pool de DIDs (estilo Retell): reparte el
 * volumen entre varios numeros de salida para no quemar uno solo y reducir
 * bloqueos. El trunk debe pasar el caller ID que se le envia.
 *
 * Prioridad del pool: el pool explicito (p.ej. TelephonyAccount.callerIds con
 * mas de un numero) → ASTERISK_CALLER_ID_POOL del entorno → ASTERISK_CALLER_ID.
 */
export function parseCallerIdPool(raw?: string | null): string[] {
  return (raw ?? "")
    .split(",")
    .map((value) => value.replace(/[^\d+]/g, "").trim())
    .filter(Boolean);
}

export function resolveCallerIdPool(explicitPool?: string[]): string[] {
  const explicit = (explicitPool ?? []).map((value) => value.trim()).filter(Boolean);
  if (explicit.length > 1) return explicit;
  const envPool = parseCallerIdPool(env.ASTERISK_CALLER_ID_POOL);
  if (envPool.length > 0) return envPool;
  return [env.ASTERISK_CALLER_ID];
}

// Contador de round-robin a nivel de proceso (se reparte entre llamadas).
let roundRobinCursor = 0;

function stableHash(key: string): number {
  let hash = 0;
  for (let index = 0; index < key.length; index += 1) {
    hash = (hash * 31 + key.charCodeAt(index)) >>> 0;
  }
  return hash;
}

/**
 * Elige el caller ID para una llamada segun la estrategia configurada.
 * - round_robin: reparte parejo entre el pool.
 * - random: uno al azar.
 * - sticky_customer: el mismo cliente ve siempre el mismo numero (mas natural).
 */
export function pickCallerId(opts?: { customerId?: string | null; pool?: string[] }): string {
  const pool = resolveCallerIdPool(opts?.pool);
  if (pool.length <= 1) return pool[0] ?? env.ASTERISK_CALLER_ID;

  switch (env.ASTERISK_CALLER_ID_STRATEGY) {
    case "sticky_customer": {
      const key = opts?.customerId ?? "";
      if (!key) {
        const id = pool[roundRobinCursor % pool.length];
        roundRobinCursor += 1;
        return id;
      }
      return pool[stableHash(key) % pool.length];
    }
    case "random":
      return pool[Math.floor(Math.random() * pool.length)];
    case "round_robin":
    default: {
      const id = pool[roundRobinCursor % pool.length];
      roundRobinCursor += 1;
      return id;
    }
  }
}
