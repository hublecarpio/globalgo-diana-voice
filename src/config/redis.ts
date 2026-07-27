import { Redis } from "ioredis";
import { env } from "./env.js";

/**
 * Cliente Redis compartido, PEREZOSO y a prueba de caidas. En Fase 1 Redis es el
 * estado distribuido (presencia de agentes, contadores de pacing, cache de KPIs,
 * ganador del puente bulk) que habilita multi-replica. Pero NADA debe romperse ni
 * colgarse si Redis no esta: dev y tests degradan a memoria.
 *
 * Garantias:
 *  - En NODE_ENV=test NUNCA se crea ni conecta un cliente (getRedis() -> null): los
 *    tests corren 100% en memoria, sin sockets ni reintentos colgados.
 *  - enableOfflineQueue:false => cuando no hay conexion, los comandos RECHAZAN
 *    rapido (no se encolan indefinidamente): quien llama cae a memoria.
 *  - getRedis() intenta conectar una vez de forma perezosa y devuelve el cliente
 *    solo si esta "ready"; en cualquier otro caso devuelve null (=> memoria).
 */

const REDIS_DISABLED = env.NODE_ENV === "test";

let client: Redis | null = null;
let connectAttempted = false;

function buildClient(): Redis {
  const instance = new Redis(env.REDIS_URL, {
    lazyConnect: true,
    enableOfflineQueue: false,
    maxRetriesPerRequest: 1,
    // Reintentar unas pocas veces con backoff y luego rendirse: sin bucles infinitos
    // que ensucien logs cuando Redis no existe (dev/tests).
    retryStrategy: (times) => (times > 5 ? null : Math.min(times * 200, 2000))
  });
  // Silenciar errores de conexion: los callers ya degradan a memoria. Sin este
  // handler, ioredis emite 'error' como unhandled y puede tumbar el proceso.
  instance.on("error", () => undefined);
  return instance;
}

/**
 * Devuelve un cliente Redis LISTO o null (=> usar memoria). Nunca lanza ni cuelga.
 */
export async function getRedis(): Promise<Redis | null> {
  if (REDIS_DISABLED) return null;
  if (!client) client = buildClient();
  if (client.status === "ready") return client;
  if (!connectAttempted) {
    connectAttempted = true;
    try {
      await client.connect();
    } catch {
      // Redis no disponible ahora; ioredis seguira reintentando en segundo plano
      // segun retryStrategy y status pasara a "ready" si vuelve.
    }
  }
  return (client.status as string) === "ready" ? client : null;
}

/** Cierra el cliente (util para apagado/limpio de tests si alguna vez se usa). */
export async function closeRedis(): Promise<void> {
  if (!client) return;
  try {
    await client.quit();
  } catch {
    client.disconnect();
  }
  client = null;
  connectAttempted = false;
}
