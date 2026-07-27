import { randomUUID } from "node:crypto";
import { prisma } from "../../config/database.js";
import { env } from "../../config/env.js";
import { logger } from "../../config/logger.js";
import { HttpError } from "../../shared/errors/http-error.js";
import { bulkGroupStatus, startBulkDial, type BulkMode } from "../voice/bulk-dialer.js";
import { normalizeOutboundPhoneNumber } from "../asterisk/ami.client.js";
import * as audit from "./callcenter.audit.js";

/**
 * Variantes del telefono para tolerar formatos: como lo dieron, en E.164 peruano
 * (51 + 9 digitos) y en local de 9 digitos. La cartera puede tener el numero con
 * o sin prefijo 51, por eso matcheamos contra todas.
 */
export function phoneVariants(phone: string): string[] {
  const digits = phone.replace(/\D/g, "");
  const e164 = normalizeOutboundPhoneNumber(phone); // 51#########
  const local9 = e164.startsWith("51") ? e164.slice(2) : digits;
  return Array.from(new Set([phone.trim(), digits, e164, local9].filter(Boolean)));
}

/**
 * Servicio de call center para el dashboard de supervision (QA). Envuelve el
 * marcador bulk "transfer_first_answer": marca a toda una lista en paralelo y el
 * primero que contesta se puentea al operador humano; el resto se cancela.
 *
 * Reglas de cartera: en cobranza solo se llama a clientes conocidos. Cada numero
 * se resuelve a un cliente existente (por phonePrimary o phoneWhatsapp) para
 * respetar doNotCall/askedIfRobot. Un numero sin cliente se marca FAILED
 * ("no registrado"): NO se crean clientes fantasma.
 *
 * El estado por-numero se mantiene en memoria por vida del proceso y se
 * reconcilia perezosamente (en getCampaign) contra el estado del grupo bulk.
 */

export type CampaignItemStatus =
  | "QUEUED"
  | "RINGING"
  | "EN_ESPERA"
  | "ANSWERED_TRANSFERRED"
  | "CANCELLED"
  | "NO_ANSWER"
  | "FAILED";

type CampaignItem = {
  phone: string;
  customerId?: string;
  sessionId?: string;
  status: CampaignItemStatus;
  reason?: string;
  ringStartedAt?: number;
  /** id del CallAttempt persistido (para cablear los desenlaces a DB). */
  attemptId?: string;
};

type CampaignState = {
  id: string;
  name?: string;
  operatorNumber?: string;
  groupId?: string;
  items: CampaignItem[];
  createdAt: number;
};

const TERMINAL: CampaignItemStatus[] = ["ANSWERED_TRANSFERRED", "CANCELLED", "NO_ANSWER", "FAILED"];
/** Margen sobre el ring timeout antes de declarar NO_ANSWER a un item que sigue timbrando. */
const NO_ANSWER_SLACK_MS = 5_000;
/** Purga de campanas viejas de memoria. */
const CAMPAIGN_TTL_MS = 60 * 60_000;

const campaigns = new Map<string, CampaignState>();

function pruneCampaigns(now = Date.now()) {
  for (const [id, campaign] of campaigns) {
    if (now - campaign.createdAt > CAMPAIGN_TTL_MS) campaigns.delete(id);
  }
}

async function resolveCustomer(phone: string) {
  const variants = phoneVariants(phone);
  return prisma.customer.findFirst({
    where: { OR: [{ phonePrimary: { in: variants } }, { phoneWhatsapp: { in: variants } }] }
  });
}

export async function createCampaign(input: {
  phones: string[];
  operatorNumber?: string;
  name?: string;
  /** Modo de marcado. Por defecto "queue" (espera con musica); "transfer_first_answer" es legacy. */
  mode?: BulkMode;
}): Promise<{ id: string }> {
  pruneCampaigns();
  const id = `cc-${randomUUID()}`;
  const items: CampaignItem[] = [];
  const eligibleCustomerIds: string[] = [];
  // Por defecto la campana pone a cada contestado EN ESPERA CON MUSICA (cola);
  // nadie se cuelga. Se puede forzar el legacy pasando mode explicito.
  const mode: BulkMode = input.mode ?? env.CALLCENTER_BULK_MODE;

  // CampaignRun de auditoria (best-effort: si la DB falla seguimos en memoria).
  await audit.createCampaignRun({
    id,
    name: input.name,
    mode,
    operatorNumber: input.operatorNumber,
    requestedBy: "callcenter"
  });

  for (const raw of input.phones) {
    const phone = raw.trim();
    if (!phone) continue;
    const customer = await resolveCustomer(phone);
    if (!customer) {
      const item: CampaignItem = { phone, status: "FAILED", reason: "no registrado" };
      item.attemptId = (await audit.createCallAttempt({ campaignRunId: id, phone, dialResult: "FAILED", reason: "no registrado" }))?.id;
      items.push(item);
      continue;
    }
    if (customer.doNotCall || customer.askedIfRobot) {
      const item: CampaignItem = { phone, customerId: customer.id, status: "FAILED", reason: "no contactable por bot" };
      item.attemptId = (await audit.createCallAttempt({ campaignRunId: id, customerId: customer.id, phone, dialResult: "FAILED", reason: "no contactable por bot" }))?.id;
      items.push(item);
      continue;
    }
    const item: CampaignItem = { phone, customerId: customer.id, status: "QUEUED" };
    item.attemptId = (await audit.createCallAttempt({ campaignRunId: id, customerId: customer.id, phone, dialResult: "QUEUED" }))?.id;
    items.push(item);
    eligibleCustomerIds.push(customer.id);
  }

  const campaign: CampaignState = {
    id,
    name: input.name,
    operatorNumber: input.operatorNumber,
    items,
    createdAt: Date.now()
  };
  campaigns.set(id, campaign);

  if (eligibleCustomerIds.length > 0) {
    try {
      const result = await startBulkDial({
        customerIds: eligibleCustomerIds,
        mode,
        requestedBy: "callcenter"
      });
      campaign.groupId = result.groupId;
      const now = Date.now();
      for (const originated of result.originated) {
        for (const item of items) {
          if (item.customerId === originated.customerId && item.status === "QUEUED") {
            item.sessionId = originated.sessionId;
            item.status = "RINGING";
            item.ringStartedAt = now;
            await audit.markAttemptRinging({ attemptId: item.attemptId, sessionId: originated.sessionId, ringStartedAt: new Date(now) });
          }
        }
      }
      for (const failure of result.failed) {
        for (const item of items) {
          if (item.customerId === failure.customerId && item.status === "QUEUED") {
            item.status = "FAILED";
            item.reason = failure.error;
            await audit.markAttemptFailed({ attemptId: item.attemptId, reason: failure.error });
          }
        }
      }
    } catch (error: any) {
      // El bulk no pudo arrancar (p.ej. TRANSFER_NUMBER sin configurar): los
      // numeros elegibles quedan como FAILED con el motivo del error.
      const reason = error?.message ?? "No se pudo iniciar el marcado";
      for (const item of items) {
        if (item.status === "QUEUED") {
          item.status = "FAILED";
          item.reason = reason;
          await audit.markAttemptFailed({ attemptId: item.attemptId, reason });
        }
      }
      logger.warn({ error: reason, campaignId: id }, "callcenter: startBulkDial fallo");
    }
  }

  return { id };
}

/**
 * Reconcilia el estado en memoria contra el grupo bulk: el ganador (primer
 * contestado) pasa a ANSWERED_TRANSFERRED; con ganador ya elegido, los demas que
 * seguian timbrando pasan a CANCELLED; sin ganador, un item que supero el ring
 * timeout se marca NO_ANSWER.
 */
async function reconcile(campaign: CampaignState): Promise<CampaignItem[]> {
  const transitioned: CampaignItem[] = [];
  if (!campaign.groupId) return transitioned;
  const status = await bulkGroupStatus(campaign.groupId);
  // Modo cola (Fase A2): no hay ganador unico y los contestados quedan EN ESPERA
  // (pueden pasar largo rato en la cola). La reconciliacion en memoria no sabe
  // quien contesto, asi que NO transiciona nada aqui: la fuente de verdad es la
  // DB (markAnsweredBySession -> ANSWERED -> EN_ESPERA) y el listener AMI para
  // los desenlaces reales (NO_ANSWER/BUSY). Evita marcar NO_ANSWER a un cliente
  // que en realidad sigue esperando en la cola.
  if (status?.mode === "queue") return transitioned;
  const now = Date.now();
  const ringDeadline = env.CALLCENTER_RING_TIMEOUT_MS + NO_ANSWER_SLACK_MS;
  for (const item of campaign.items) {
    if (!item.sessionId || TERMINAL.includes(item.status)) continue;
    const before = item.status;
    if (status?.winnerSessionId === item.sessionId) {
      item.status = "ANSWERED_TRANSFERRED";
    } else if (status?.done) {
      item.status = "CANCELLED";
    } else if (item.ringStartedAt && now - item.ringStartedAt > ringDeadline) {
      item.status = "NO_ANSWER";
    }
    if (item.status !== before) transitioned.push(item);
  }
  return transitioned;
}

/**
 * Persiste en DB las transiciones que la reconciliacion en memoria decidio
 * (ganador/perdedor/timeout). Es la red de seguridad cuando el listener AMI no
 * esta activo: la fuente primaria de ANSWERED/transferido sigue siendo el
 * cableado de AudioSocket por sessionId.
 */
async function persistTransitions(items: CampaignItem[]) {
  for (const item of items) {
    if (!item.attemptId) continue;
    if (item.status === "ANSWERED_TRANSFERRED") {
      await audit.updateAttempt(item.attemptId, { answered: true, transferred: true, transferredAt: new Date(), operatorAnswered: true });
    } else if (item.status === "CANCELLED") {
      await audit.updateAttempt(item.attemptId, { dialResult: "CANCELLED", endedAt: new Date() });
    } else if (item.status === "NO_ANSWER") {
      await audit.updateAttempt(item.attemptId, { dialResult: "NO_ANSWER", endedAt: new Date() });
    }
  }
}

export async function getCampaign(id: string): Promise<{
  id: string;
  name?: string;
  operatorNumber?: string;
  items: Array<{ phone: string; status: CampaignItemStatus; sessionId?: string }>;
} | null> {
  const campaign = campaigns.get(id);
  if (campaign) {
    const transitioned = await reconcile(campaign);
    if (transitioned.length > 0) await persistTransitions(transitioned);
  }

  // Fuente de verdad para el dashboard: la DB. La memoria solo dirige la
  // reconciliacion en vivo; si el run existe en DB se mapea desde ahi.
  const run = await audit.getCampaignRunWithItems(id);
  if (run) {
    return {
      id: run.id,
      name: run.name ?? undefined,
      operatorNumber: run.operatorNumber ?? undefined,
      items: run.attempts.map((attempt) => ({
        phone: attempt.phone,
        status: audit.mapDialResultToDashboardStatus(attempt),
        sessionId: attempt.sessionId ?? undefined
      }))
    };
  }

  if (!campaign) return null;
  return {
    id: campaign.id,
    name: campaign.name,
    operatorNumber: campaign.operatorNumber,
    items: campaign.items.map((item) => ({ phone: item.phone, status: item.status, sessionId: item.sessionId }))
  };
}

/** Lista de runs recientes con contadores por estado, para el panel de control. */
export async function listCampaigns(limit = 50) {
  return audit.listCampaignRuns(limit);
}

/** Intentos detallados de auditoria (tabla), filtrables por run. */
export async function listAttempts(input: { campaignRunId?: string; limit?: number }) {
  return audit.listCallAttempts(input);
}

/**
 * Prueba de puenteo: origina UNA sola llamada y, al contestar, la puentea al
 * operador (via el mismo mecanismo transfer_first_answer de un grupo de tamano
 * uno). Devuelve el sessionId para escuchar en vivo.
 */
export async function bridgeSingle(input: { phone: string; operatorNumber?: string }): Promise<{ sessionId: string }> {
  const phone = input.phone.trim();
  const customer = await resolveCustomer(phone);
  if (!customer) throw new HttpError(404, "Numero no registrado en la cartera");
  if (customer.doNotCall || customer.askedIfRobot) throw new HttpError(409, "El cliente no puede recibir llamadas del bot");

  const attempt = await audit.createCallAttempt({
    customerId: customer.id,
    phone,
    dialResult: "QUEUED",
    meta: { source: "callcenter-test-bridge" }
  });

  const result = await startBulkDial({
    customerIds: [customer.id],
    mode: env.CALLCENTER_BULK_MODE,
    requestedBy: "callcenter-test-bridge"
  });
  const originated = result.originated[0];
  if (!originated) {
    await audit.markAttemptFailed({ attemptId: attempt?.id, reason: result.failed[0]?.error ?? "No se pudo originar la llamada" });
    throw new HttpError(502, result.failed[0]?.error ?? "No se pudo originar la llamada");
  }
  await audit.markAttemptRinging({ attemptId: attempt?.id, sessionId: originated.sessionId });
  return { sessionId: originated.sessionId };
}
