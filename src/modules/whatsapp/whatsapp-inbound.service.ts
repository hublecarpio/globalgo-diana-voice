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

/** Meta manda epoch en segundos; Chatwoot fecha ISO. Invalido -> ahora. */
function parseTimestamp(value?: string): Date {
  if (!value) return new Date();
  const asNumber = Number(value);
  if (Number.isFinite(asNumber) && asNumber > 1_000_000_000) return new Date(asNumber * 1000);
  const asDate = new Date(value);
  return Number.isNaN(asDate.getTime()) ? new Date() : asDate;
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
 * Extrae el mensaje entrante de un webhook de CHATWOOT (message_created).
 * Es la via real del cliente: su WhatsApp de cobranzas esta conectado a Chatwoot
 * y Chatwoot reenvia cada mensaje aqui. Solo interesan mensajes entrantes
 * (message_type incoming), publicos y con texto; el telefono del cliente viene
 * en sender.phone_number o en conversation.meta.sender.phone_number.
 */
export function parseChatwootWebhook(payload: any): InboundWhatsapp | null {
  if (payload?.event !== "message_created") return null;
  if (payload?.message_type !== "incoming" && payload?.message_type !== 0) return null;
  if (payload?.private) return null;
  const body = typeof payload?.content === "string" ? payload.content.trim() : "";
  if (!body) return null;
  const phoneRaw =
    payload?.sender?.phone_number ??
    payload?.conversation?.meta?.sender?.phone_number ??
    payload?.conversation?.contact_inbox?.source_id ??
    null;
  if (!phoneRaw) return null;
  const id = payload?.id ?? payload?.message?.id;
  if (id === undefined || id === null) return null;
  return {
    providerMessageId: `chatwoot-${id}`,
    phoneFrom: String(phoneRaw).replace(/^\+/, ""),
    body: body.slice(0, 2000),
    timestamp: payload?.created_at ? String(payload.created_at) : undefined
  };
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
  // Match exacto primero (formato E.164 normalizado o tal cual llego); si dos
  // clientes comparten sufijo, el exacto es deterministico. Sufijo como fallback
  // para numeros guardados en formato local.
  const customer =
    (await prisma.customer.findFirst({
      where: {
        OR: [
          { phoneWhatsapp: { in: [phone, message.phoneFrom] } },
          { phonePrimary: { in: [phone, message.phoneFrom] } },
          { phoneSecondary: { in: [phone, message.phoneFrom] } }
        ]
      },
      select: { id: true, fullName: true }
    })) ??
    (await prisma.customer.findFirst({
      where: {
        OR: [
          { phoneWhatsapp: { contains: phone.slice(-9) } },
          { phonePrimary: { contains: phone.slice(-9) } },
          { phoneSecondary: { contains: phone.slice(-9) } }
        ]
      },
      select: { id: true, fullName: true }
    }));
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
      sentAt: parseTimestamp(message.timestamp)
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
