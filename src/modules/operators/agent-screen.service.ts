// Fase 6 — screen-pop del operador: registro de "que llamada esta atendiendo
// cada operador AHORA". Lo alimenta el listener AMI (AgentConnect/AgentComplete
// de app_queue) y lo consume GET /agents/me para que la pantalla del operador
// muestre la ficha del cliente automaticamente.
//
// Redis como store principal (sobrevive reinicios y multi-replica) con fallback
// en memoria, mismo patron que bulk-dialer. TTL de seguridad por si un evento de
// cierre se pierde.
import { getRedis } from "../../config/redis.js";
import { logger } from "../../config/logger.js";

const TTL_SECONDS = 2 * 60 * 60; // 2h: ninguna llamada de cobranza dura mas

export interface ActiveCall {
  sessionId: string;
  connectedAt: string; // ISO
}

const memByPhone = new Map<string, ActiveCall>();
const memPhoneBySession = new Map<string, string>();

const phoneKey = (phone: string) => `agent:active:${phone}`;
const sessionKey = (sessionId: string) => `agent:active:session:${sessionId}`;

/** Extrae el telefono del operador de la Interface de cola (Local/51999...@diana-agent-dial/n). */
export function extractPhoneFromQueueInterface(iface?: string): string | null {
  const match = /^Local\/(\d{6,})@/i.exec(iface ?? "");
  return match ? match[1] : null;
}

/** La cola conecto al operador `phone` con la llamada `sessionId`. */
export async function setAgentActiveCall(phone: string, sessionId: string): Promise<void> {
  const value: ActiveCall = { sessionId, connectedAt: new Date().toISOString() };
  memByPhone.set(phone, value);
  memPhoneBySession.set(sessionId, phone);
  const redis = await getRedis();
  if (redis) {
    try {
      await redis.set(phoneKey(phone), JSON.stringify(value), "EX", TTL_SECONDS);
      await redis.set(sessionKey(sessionId), phone, "EX", TTL_SECONDS);
    } catch (error) {
      logger.warn({ error, phone, sessionId }, "agent-screen: Redis set fallo; queda en memoria");
    }
  }
}

/** Llamada activa actual del operador (o null). */
export async function getAgentActiveCall(phone: string): Promise<ActiveCall | null> {
  const redis = await getRedis();
  if (redis) {
    try {
      const raw = await redis.get(phoneKey(phone));
      if (raw) return JSON.parse(raw) as ActiveCall;
      return null;
    } catch {
      /* cae a memoria */
    }
  }
  return memByPhone.get(phone) ?? null;
}

/** Limpia la llamada activa del operador (AgentComplete / fin del puente). */
export async function clearAgentActiveCall(phone: string): Promise<void> {
  const current = memByPhone.get(phone);
  memByPhone.delete(phone);
  if (current) memPhoneBySession.delete(current.sessionId);
  const redis = await getRedis();
  if (redis) {
    try {
      const raw = await redis.get(phoneKey(phone));
      if (raw) {
        const parsed = JSON.parse(raw) as ActiveCall;
        await redis.del(sessionKey(parsed.sessionId));
      }
      await redis.del(phoneKey(phone));
    } catch {
      /* best-effort */
    }
  }
}

/** Limpia por sessionId (hangup del cliente sin AgentComplete). */
export async function clearAgentActiveCallBySession(sessionId: string): Promise<void> {
  const memPhone = memPhoneBySession.get(sessionId);
  if (memPhone) {
    memPhoneBySession.delete(sessionId);
    memByPhone.delete(memPhone);
  }
  const redis = await getRedis();
  if (redis) {
    try {
      const phone = await redis.get(sessionKey(sessionId));
      if (phone) await redis.del(phoneKey(phone));
      await redis.del(sessionKey(sessionId));
    } catch {
      /* best-effort */
    }
  }
}
