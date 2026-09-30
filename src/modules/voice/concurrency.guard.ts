// Tope de llamadas de voz simultaneas.
//
// Por que existe: el techo real de llamadas no lo pone la app sino el rango RTP
// de Asterisk. Los puertos se asignan en PARES (par = RTP, par+1 = RTCP), asi
// que el maximo de flujos simultaneos es (rtpend - rtpstart + 1) / 2. Una
// llamada 100% IA consume UNA pata contra el troncal (la voz de DIANA va por
// AudioSocket TCP, no por RTP); una llamada puenteada a un operador consume DOS.
// Si se originan mas llamadas que pares disponibles, Asterisk contesta pero SIN
// audio (llamada muda) en vez de rechazar: por eso hace falta un limite explicito
// en la app, y debe quedar POR DEBAJO de los pares publicados.
//
// Desactivado por defecto (VOICE_MAX_CONCURRENT_SESSIONS=0): no-op absoluto, ni
// siquiera consulta la BD.
import { prisma } from "../../config/database.js";
import { env } from "../../config/env.js";
import { logger } from "../../config/logger.js";

/** Pura: ¿queda cupo? max <= 0 significa limite desactivado. */
export function hasFreeVoiceSlot(input: { active: number; max: number }): boolean {
  if (input.max <= 0) return true;
  return input.active < input.max;
}

/**
 * Sesiones de voz vivas. Se ignoran las mas viejas que
 * VOICE_CONCURRENCY_STALE_MS para que una sesion zombi no consuma cupo para
 * siempre. Usa el @@index([status]) ya existente: sin migracion.
 */
export async function countActiveVoiceSessions(now: Date = new Date()): Promise<number> {
  return prisma.voiceSession.count({
    where: {
      status: "ACTIVE",
      endedAt: null,
      startedAt: { gte: new Date(now.getTime() - env.VOICE_CONCURRENCY_STALE_MS) }
    }
  });
}

/** Lanza 429 si no hay cupo. Con el limite apagado retorna sin tocar la BD. */
export async function assertVoiceSlotAvailable(source: string): Promise<void> {
  const max = env.VOICE_MAX_CONCURRENT_SESSIONS;
  if (max <= 0) return;
  const active = await countActiveVoiceSessions();
  if (hasFreeVoiceSlot({ active, max })) return;
  logger.warn({ source, active, max }, "voz: limite de sesiones simultaneas alcanzado");
  throw Object.assign(new Error("voice_concurrency_limit_reached"), { status: 429, active, max });
}
