// Fase 7 — WhatsApp ENTRANTE: procesa el webhook de Meta Cloud y persiste las
// respuestas del cliente en whatsapp_messages con direction=INBOUND. Con esto
// por fin se puede responder "¿el cliente respondio por WhatsApp?" y mostrar
// sus mensajes en el timeline / ficha del operador.
import { prisma } from "../../config/database.js";
import { logger } from "../../config/logger.js";
import { normalizeOutboundPhoneNumber } from "../asterisk/ami.client.js";

export interface InboundWhatsapp {
  providerMessageId: string;
  phoneFrom: string;
  body: string;
  timestamp?: string;
}

/**
 * Extrae los mensajes de texto entrantes de un payload de webhook de Meta Cloud
 * (entry[].changes[].value.messages[]). Ignora estados de entrega y no-texto.
 */
export function parseMetaWebhook(payload: any): InboundWhatsapp[] {
  const out: InboundWhatsapp[] = [];
  for (const entry of payload?.entry ?? []) {
    for (const change of entry?.changes ?? []) {
      for (const msg of change?.value?.messages ?? []) {
        if (!msg?.from || !msg?.id) continue;
        // Texto directo o boton/interactivo con texto; el resto se ignora.
        const body: string | undefined =
          msg.text?.body ?? msg.button?.text ?? msg.interactive?.button_reply?.title ?? msg.interactive?.list_reply?.title;
        if (!body) continue;
        out.push({ providerMessageId: String(msg.id), phoneFrom: String(msg.from), body: String(body).slice(0, 2000), timestamp: msg.timestamp });
      }
    }
  }
  return out;
}

/**
 * Persiste un mensaje entrante ligandolo al cliente por telefono. Idempotente
 * por providerMessageId (Meta reintenta webhooks). Devuelve el registro o null
 * (duplicado / cliente no encontrado -> tambien se guarda sin cliente? NO: sin
 * cliente no hay a quien colgarle el timeline; se loguea y se descarta).
 */
export async function persistInboundWhatsapp(message: InboundWhatsapp) {
  const existing = await prisma.whatsappMessage.findFirst({ where: { providerMessageId: message.providerMessageId } });
  if (existing) return null; // reintento de Meta: ya procesado

  const phone = normalizeOutboundPhoneNumber(message.phoneFrom);
  const customer = await prisma.customer.findFirst({
    where: {
      OR: [
        { phoneWhatsapp: { contains: phone.slice(-9) } },
        { phonePrimary: { contains: phone.slice(-9) } },
        { phoneSecondary: { contains: phone.slice(-9) } }
      ]
    },
    select: { id: true, fullName: true }
  });
  if (!customer) {
    logger.warn({ phoneFrom: message.phoneFrom }, "whatsapp-inbound: mensaje de numero sin cliente asociado; descartado");
    return null;
  }

  const row = await prisma.whatsappMessage.create({
    data: {
      customerId: customer.id,
      templateName: "INBOUND",
      direction: "INBOUND",
      phoneFrom: message.phoneFrom,
      phoneTo: "diana",
      body: message.body,
      payload: { providerMessageId: message.providerMessageId, timestamp: message.timestamp ?? null },
      status: "RECEIVED",
      providerMessageId: message.providerMessageId,
      sentAt: message.timestamp ? new Date(Number(message.timestamp) * 1000) : new Date()
    }
  });
  logger.info({ customerId: customer.id, name: customer.fullName }, "whatsapp-inbound: respuesta del cliente registrada");
  return row;
}

/** ¿El cliente respondio alguna vez por WhatsApp? */
export async function hasCustomerReplied(customerId: string): Promise<boolean> {
  const count = await prisma.whatsappMessage.count({ where: { customerId, direction: "INBOUND" } });
  return count > 0;
}
