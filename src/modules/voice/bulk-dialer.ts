import { randomUUID } from "node:crypto";
import { env } from "../../config/env.js";
import { logger } from "../../config/logger.js";
import { getRedis } from "../../config/redis.js";

/**
 * Marcador bulk de call center: origina llamadas a varios clientes y, en modo
 * "transfer_first_answer", el PRIMER cliente que contesta se puentea al
 * operador humano (TRANSFER_NUMBER via [diana-transfer]); las demas llamadas
 * del grupo se cortan al contestar.
 *
 * Fase A0: el estado del grupo vive en Redis (claves `bulk:group:<id>`,
 * `bulk:group:<id>:sessions`, `bulk:session:<sessionId>`) para sobrevivir a
 * multi-replica y reinicios. La carrera "primer contestado gana" se resuelve con
 * HSETNX (atomico): un unico ganador aunque dos attach lleguen a la vez en
 * replicas distintas. Si Redis no esta disponible (dev/tests) degrada al registro
 * en memoria de proceso, conservando EXACTAMENTE la misma semantica.
 */

export type BulkMode = "diana" | "transfer_first_answer" | "transfer_first_answer_others_ai" | "queue";

type BulkGroup = {
  id: string;
  mode: BulkMode;
  done: boolean;
  winnerSessionId?: string;
  sessionIds: Set<string>;
  createdAt: number;
};

// --- Fallback en memoria (proceso unico: usado en dev/tests sin Redis) ---
const groups = new Map<string, BulkGroup>();
const sessionToGroup = new Map<string, string>();

const GROUP_TTL_MS = 15 * 60_000;
const GROUP_TTL_SECONDS = Math.floor(GROUP_TTL_MS / 1000);

function pruneGroups(now = Date.now()) {
  for (const [id, group] of groups) {
    if (now - group.createdAt > GROUP_TTL_MS) {
      for (const sessionId of group.sessionIds) sessionToGroup.delete(sessionId);
      groups.delete(id);
    }
  }
}

const groupKey = (id: string) => `bulk:group:${id}`;
const sessionsKey = (id: string) => `bulk:group:${id}:sessions`;
const sessionKey = (sessionId: string) => `bulk:session:${sessionId}`;

export type BulkGroupStatus = {
  id: string;
  mode: BulkMode;
  done: boolean;
  winnerSessionId: string | null;
  sessions: string[];
};

export async function createBulkGroup(mode: BulkMode): Promise<BulkGroup> {
  const id = `bulk-${randomUUID()}`;
  const createdAt = Date.now();
  const redis = await getRedis();
  if (redis) {
    try {
      await redis.hset(groupKey(id), { mode, done: "0", createdAt: String(createdAt) });
      await redis.expire(groupKey(id), GROUP_TTL_SECONDS);
      return { id, mode, done: false, sessionIds: new Set(), createdAt };
    } catch (error) {
      logger.warn({ error, id }, "bulk-dialer: createBulkGroup Redis fallo; usando memoria");
    }
  }
  pruneGroups();
  const group: BulkGroup = { id, mode, done: false, sessionIds: new Set(), createdAt };
  groups.set(id, group);
  return group;
}

export async function registerBulkSession(groupId: string, sessionId: string): Promise<void> {
  const redis = await getRedis();
  if (redis) {
    try {
      // Solo registrar si el grupo existe (evita huerfanos tras expirar).
      const exists = await redis.exists(groupKey(groupId));
      if (!exists) return;
      await redis.sadd(sessionsKey(groupId), sessionId);
      await redis.expire(sessionsKey(groupId), GROUP_TTL_SECONDS);
      await redis.set(sessionKey(sessionId), groupId, "EX", GROUP_TTL_SECONDS);
      return;
    } catch (error) {
      logger.warn({ error, groupId, sessionId }, "bulk-dialer: registerBulkSession Redis fallo; usando memoria");
    }
  }
  const group = groups.get(groupId);
  if (!group) return;
  group.sessionIds.add(sessionId);
  sessionToGroup.set(sessionId, groupId);
}

export type BulkAttachDecision = "transfer" | "hangup" | "queue" | null;

/**
 * Llamar cuando un AudioSocket se adjunta a una sesion. Devuelve la decision
 * del grupo:
 * - "queue"    (modo "queue", Fase A2): TODO contestado va a la cola con espera
 *              y musica; NO hay ganador unico y NADIE se cuelga.
 * - "transfer" (modo legacy "transfer_first_answer"): gano la carrera -> puentear
 *              al operador.
 * - "hangup"   (modo legacy): el grupo ya tiene ganador -> cortar.
 * - null       la sesion no pertenece a un grupo bulk con puente/cola.
 *
 * Atomicidad del ganador (solo legacy): HSETNX sobre el campo `winner` del hash
 * del grupo. El unico attach que consigue fijarlo (retorno 1) gana; el resto ve 0
 * y cuelga. En modo "queue" no se toca el ganador (todos entran a la cola).
 */
export async function notifyBulkSessionAttached(sessionId: string): Promise<BulkAttachDecision> {
  const redis = await getRedis();
  if (redis) {
    try {
      const groupId = await redis.get(sessionKey(sessionId));
      if (!groupId) return null;
      const mode = await redis.hget(groupKey(groupId), "mode");
      if (mode === "queue") {
        logger.info({ groupId, sessionId }, "Bulk dialer: contestado -> cola con espera (nadie se cuelga)");
        return "queue";
      }
      if (mode !== "transfer_first_answer" && mode !== "transfer_first_answer_others_ai") return null;
      // HSETNX: 1 => este sessionId gano la carrera; 0 => ya habia ganador.
      const won = await redis.hsetnx(groupKey(groupId), "winner", sessionId);
      if (won === 1) {
        // Solo el modo legacy detiene el marcado (done=1 => no se originan mas
        // llamadas). El modo *_others_ai NO marca done: sigue originando para que
        // los demas contesten y se queden con su propia sesion IA.
        if (mode === "transfer_first_answer") await redis.hset(groupKey(groupId), "done", "1");
        logger.info({ groupId, sessionId, mode }, "Bulk dialer: primer contestado gana el puente al operador");
        return "transfer";
      }
      // Perdedor: el legacy cuelga; *_others_ai permanece con IA (decision null).
      if (mode === "transfer_first_answer_others_ai") {
        logger.info({ groupId, sessionId }, "Bulk dialer: ya hay winner; este contestado permanece con IA (others_ai)");
        return null;
      }
      return "hangup";
    } catch (error) {
      logger.warn({ error, sessionId }, "bulk-dialer: notifyBulkSessionAttached Redis fallo; usando memoria");
    }
  }
  const groupId = sessionToGroup.get(sessionId);
  if (!groupId) return null;
  const group = groups.get(groupId);
  if (!group) return null;
  if (group.mode === "queue") {
    logger.info({ groupId, sessionId }, "Bulk dialer: contestado -> cola con espera (nadie se cuelga)");
    return "queue";
  }
  if (group.mode !== "transfer_first_answer" && group.mode !== "transfer_first_answer_others_ai") return null;
  // winnerSessionId es el marcador atomico de ganador (equivalente a HSETNX). En
  // legacy coincide con done; en *_others_ai NO se toca done (se siguen originando).
  if (group.winnerSessionId) {
    return group.mode === "transfer_first_answer_others_ai" ? null : "hangup";
  }
  group.winnerSessionId = sessionId;
  if (group.mode === "transfer_first_answer") group.done = true;
  logger.info({ groupId, sessionId, mode: group.mode }, "Bulk dialer: primer contestado gana el puente al operador");
  return "transfer";
}

export async function bulkGroupStatus(groupId: string): Promise<BulkGroupStatus | null> {
  const redis = await getRedis();
  if (redis) {
    try {
      const hash = await redis.hgetall(groupKey(groupId));
      if (!hash || Object.keys(hash).length === 0) return null;
      const sessions = await redis.smembers(sessionsKey(groupId));
      return {
        id: groupId,
        mode: (hash.mode as BulkMode) ?? "transfer_first_answer",
        done: hash.done === "1",
        winnerSessionId: hash.winner ?? null,
        sessions
      };
    } catch (error) {
      logger.warn({ error, groupId }, "bulk-dialer: bulkGroupStatus Redis fallo; usando memoria");
    }
  }
  const group = groups.get(groupId);
  if (!group) return null;
  return {
    id: group.id,
    mode: group.mode,
    done: group.done,
    winnerSessionId: group.winnerSessionId ?? null,
    sessions: [...group.sessionIds]
  };
}

export type BulkDialResult = {
  groupId: string;
  mode: BulkMode;
  originated: Array<{ customerId: string; sessionId: string }>;
  failed: Array<{ customerId: string; error: string }>;
};

/**
 * Origina las llamadas del grupo con concurrencia acotada
 * (CALLCENTER_MAX_CONCURRENT). No reintenta: una llamada por cliente.
 *
 * Dimensionamiento: CALLCENTER_MAX_CONCURRENT debe ser <= pares RTP publicados
 * menos la reserva de patas de operador. Formula:
 *   puertos = 2 x (N_llamadas_IA + N_operadores_puenteados) x 1.3
 * con ASTERISK_RTP_START par y ASTERISK_RTP_END impar (si no, se pierde un par).
 * Pasarse NO da un fallo limpio: Asterisk contesta sin audio. Ver
 * docs/plan-concurrencia.md.
 */
export async function startBulkDial(input: {
  customerIds: string[];
  mode?: BulkMode;
  requestedBy?: string;
}): Promise<BulkDialResult> {
  const mode: BulkMode = input.mode ?? "transfer_first_answer";
  // Tanto el puente legacy como la cola (el operador entra como miembro por el
  // trunk usando TRANSFER_NUMBER) necesitan la linea del operador configurada.
  if ((mode === "transfer_first_answer" || mode === "transfer_first_answer_others_ai" || mode === "queue") && !env.TRANSFER_NUMBER?.trim()) {
    throw new Error("TRANSFER_NUMBER no configurado: no hay linea de operador para el puente/cola");
  }
  const { originateCustomerAsteriskCall } = await import("./voice-orchestrator.service.js");
  const group = await createBulkGroup(mode);
  const originated: BulkDialResult["originated"] = [];
  const failed: BulkDialResult["failed"] = [];

  const queue = [...new Set(input.customerIds)];
  const workers = Array.from({ length: Math.min(env.CALLCENTER_MAX_CONCURRENT, queue.length) }, async () => {
    while (queue.length > 0) {
      const customerId = queue.shift();
      if (!customerId) return;
      const status = await bulkGroupStatus(group.id);
      if (status?.done) return; // ya hay ganador: no originar mas llamadas
      try {
        const { session } = await originateCustomerAsteriskCall({
          customerId,
          requestedBy: input.requestedBy ?? "bulk-dialer",
          timeoutMs: env.CALLCENTER_RING_TIMEOUT_MS
        });
        await registerBulkSession(group.id, session.id);
        originated.push({ customerId, sessionId: session.id });
      } catch (error: any) {
        failed.push({ customerId, error: error?.message ?? "originate fallo" });
      }
    }
  });
  await Promise.all(workers);
  return { groupId: group.id, mode, originated, failed };
}
