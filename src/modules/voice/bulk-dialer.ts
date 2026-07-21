import { randomUUID } from "node:crypto";
import { env } from "../../config/env.js";
import { logger } from "../../config/logger.js";

/**
 * Marcador bulk de call center: origina llamadas a varios clientes y, en modo
 * "transfer_first_answer", el PRIMER cliente que contesta se puentea al
 * operador humano (TRANSFER_NUMBER via [diana-transfer]); las demas llamadas
 * del grupo se cortan al contestar. Registro en memoria por vida del proceso.
 */

export type BulkMode = "diana" | "transfer_first_answer";

type BulkGroup = {
  id: string;
  mode: BulkMode;
  done: boolean;
  winnerSessionId?: string;
  sessionIds: Set<string>;
  createdAt: number;
};

const groups = new Map<string, BulkGroup>();
const sessionToGroup = new Map<string, string>();

const GROUP_TTL_MS = 15 * 60_000;

function pruneGroups(now = Date.now()) {
  for (const [id, group] of groups) {
    if (now - group.createdAt > GROUP_TTL_MS) {
      for (const sessionId of group.sessionIds) sessionToGroup.delete(sessionId);
      groups.delete(id);
    }
  }
}

export function createBulkGroup(mode: BulkMode): BulkGroup {
  pruneGroups();
  const group: BulkGroup = { id: `bulk-${randomUUID()}`, mode, done: false, sessionIds: new Set(), createdAt: Date.now() };
  groups.set(group.id, group);
  return group;
}

export function registerBulkSession(groupId: string, sessionId: string) {
  const group = groups.get(groupId);
  if (!group) return;
  group.sessionIds.add(sessionId);
  sessionToGroup.set(sessionId, groupId);
}

export type BulkAttachDecision = "transfer" | "hangup" | null;

/**
 * Llamar cuando un AudioSocket se adjunta a una sesion. Devuelve la decision
 * del grupo: "transfer" (gano la carrera, puentear al operador), "hangup" (el
 * grupo ya tiene ganador, cortar) o null (la sesion no es de un grupo bulk).
 */
export function notifyBulkSessionAttached(sessionId: string): BulkAttachDecision {
  const groupId = sessionToGroup.get(sessionId);
  if (!groupId) return null;
  const group = groups.get(groupId);
  if (!group || group.mode !== "transfer_first_answer") return null;
  if (group.done) return "hangup";
  group.done = true;
  group.winnerSessionId = sessionId;
  logger.info({ groupId, sessionId }, "Bulk dialer: primer contestado gana el puente al operador");
  return "transfer";
}

export function bulkGroupStatus(groupId: string) {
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
 */
export async function startBulkDial(input: {
  customerIds: string[];
  mode?: BulkMode;
  requestedBy?: string;
}): Promise<BulkDialResult> {
  const mode: BulkMode = input.mode ?? "transfer_first_answer";
  if (mode === "transfer_first_answer" && !env.TRANSFER_NUMBER?.trim()) {
    throw new Error("TRANSFER_NUMBER no configurado: no hay linea de operador para el puente");
  }
  const { originateCustomerAsteriskCall } = await import("./voice-orchestrator.service.js");
  const group = createBulkGroup(mode);
  const originated: BulkDialResult["originated"] = [];
  const failed: BulkDialResult["failed"] = [];

  const queue = [...new Set(input.customerIds)];
  const workers = Array.from({ length: Math.min(env.CALLCENTER_MAX_CONCURRENT, queue.length) }, async () => {
    while (queue.length > 0) {
      const customerId = queue.shift();
      if (!customerId) return;
      const current = groups.get(group.id);
      if (current?.done) return; // ya hay ganador: no originar mas llamadas
      try {
        const { session } = await originateCustomerAsteriskCall({
          customerId,
          requestedBy: input.requestedBy ?? "bulk-dialer",
          timeoutMs: env.CALLCENTER_RING_TIMEOUT_MS
        });
        registerBulkSession(group.id, session.id);
        originated.push({ customerId, sessionId: session.id });
      } catch (error: any) {
        failed.push({ customerId, error: error?.message ?? "originate fallo" });
      }
    }
  });
  await Promise.all(workers);
  return { groupId: group.id, mode, originated, failed };
}
