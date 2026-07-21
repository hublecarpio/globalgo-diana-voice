import { randomUUID } from "node:crypto";
import { prisma } from "../../config/database.js";
import { env } from "../../config/env.js";
import { logger } from "../../config/logger.js";
import { HttpError } from "../../shared/errors/http-error.js";
import { bulkGroupStatus, startBulkDial } from "../voice/bulk-dialer.js";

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
  return prisma.customer.findFirst({
    where: { OR: [{ phonePrimary: phone }, { phoneWhatsapp: phone }] }
  });
}

export async function createCampaign(input: {
  phones: string[];
  operatorNumber?: string;
  name?: string;
}): Promise<{ id: string }> {
  pruneCampaigns();
  const id = `cc-${randomUUID()}`;
  const items: CampaignItem[] = [];
  const eligibleCustomerIds: string[] = [];

  for (const raw of input.phones) {
    const phone = raw.trim();
    if (!phone) continue;
    const customer = await resolveCustomer(phone);
    if (!customer) {
      items.push({ phone, status: "FAILED", reason: "no registrado" });
      continue;
    }
    if (customer.doNotCall || customer.askedIfRobot) {
      items.push({ phone, customerId: customer.id, status: "FAILED", reason: "no contactable por bot" });
      continue;
    }
    items.push({ phone, customerId: customer.id, status: "QUEUED" });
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
        mode: "transfer_first_answer",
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
          }
        }
      }
      for (const failure of result.failed) {
        for (const item of items) {
          if (item.customerId === failure.customerId && item.status === "QUEUED") {
            item.status = "FAILED";
            item.reason = failure.error;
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
function reconcile(campaign: CampaignState) {
  if (!campaign.groupId) return;
  const status = bulkGroupStatus(campaign.groupId);
  const now = Date.now();
  const ringDeadline = env.CALLCENTER_RING_TIMEOUT_MS + NO_ANSWER_SLACK_MS;
  for (const item of campaign.items) {
    if (!item.sessionId || TERMINAL.includes(item.status)) continue;
    if (status?.winnerSessionId === item.sessionId) {
      item.status = "ANSWERED_TRANSFERRED";
    } else if (status?.done) {
      item.status = "CANCELLED";
    } else if (item.ringStartedAt && now - item.ringStartedAt > ringDeadline) {
      item.status = "NO_ANSWER";
    }
  }
}

export function getCampaign(id: string): {
  id: string;
  name?: string;
  operatorNumber?: string;
  items: Array<{ phone: string; status: CampaignItemStatus; sessionId?: string }>;
} | null {
  const campaign = campaigns.get(id);
  if (!campaign) return null;
  reconcile(campaign);
  return {
    id: campaign.id,
    name: campaign.name,
    operatorNumber: campaign.operatorNumber,
    items: campaign.items.map((item) => ({ phone: item.phone, status: item.status, sessionId: item.sessionId }))
  };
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

  const result = await startBulkDial({
    customerIds: [customer.id],
    mode: "transfer_first_answer",
    requestedBy: "callcenter-test-bridge"
  });
  const originated = result.originated[0];
  if (!originated) {
    throw new HttpError(502, result.failed[0]?.error ?? "No se pudo originar la llamada");
  }
  return { sessionId: originated.sessionId };
}
