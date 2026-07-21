import { randomUUID } from "node:crypto";
import type { Prisma } from "@prisma/client";
import { env } from "../../config/env.js";
import { prisma } from "../../config/database.js";
import { WhatsappTemplate } from "../../shared/domain/enums.js";

export type SendWhatsappInput = {
  customerId: string;
  callId?: string;
  promiseId?: string;
  phoneTo: string;
  templateName: WhatsappTemplate | string;
  payload: Record<string, unknown>;
};

export class MockWhatsappAdapter {
  async send(input: SendWhatsappInput) {
    const providerMessageId = `mock-${randomUUID()}`;
    return prisma.whatsappMessage.create({
      data: {
        customerId: input.customerId,
        callId: input.callId,
        promiseId: input.promiseId,
        phoneTo: input.phoneTo,
        templateName: input.templateName,
        payload: input.payload as Prisma.InputJsonValue,
        status: "MOCK_RECORDED",
        providerMessageId,
        sentAt: null,
        errorMessage: "Mock only: no WhatsApp delivery provider configured."
      }
    });
  }
}

function renderTemplateText(input: SendWhatsappInput) {
  const voiceMessage = typeof input.payload.voiceMessage === "string" ? input.payload.voiceMessage : null;
  if (voiceMessage) return voiceMessage;
  if (input.templateName === "LLAMADA_CORTADA") {
    return "Hola, soy DIANA de Global Go. Intentamos comunicarnos contigo por tus cuotas pendientes. Responde este WhatsApp para coordinar tu pago.";
  }
  return `DIANA Global Go: ${input.templateName}`;
}

export class CloudWhatsappAdapter {
  async send(input: SendWhatsappInput) {
    if (!env.WHATSAPP_CLOUD_TOKEN || !env.WHATSAPP_CLOUD_PHONE_NUMBER_ID) {
      throw new Error("WHATSAPP_MODE=cloud requiere WHATSAPP_CLOUD_TOKEN y WHATSAPP_CLOUD_PHONE_NUMBER_ID");
    }
    const response = await fetch(`https://graph.facebook.com/${env.WHATSAPP_CLOUD_API_VERSION}/${env.WHATSAPP_CLOUD_PHONE_NUMBER_ID}/messages`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${env.WHATSAPP_CLOUD_TOKEN}`,
        "content-type": "application/json"
      },
      body: JSON.stringify({
        messaging_product: "whatsapp",
        to: input.phoneTo.replace(/\D/g, "").replace(/^9(\d{8})$/, "51$&"),
        type: "text",
        text: { preview_url: false, body: renderTemplateText(input) }
      })
    });
    const payload = await response.json() as { messages?: Array<{ id?: string }>; error?: { message?: string } };
    if (!response.ok) throw new Error(payload.error?.message ?? `WhatsApp Cloud fallo con HTTP ${response.status}`);
    return prisma.whatsappMessage.create({
      data: {
        customerId: input.customerId,
        callId: input.callId,
        promiseId: input.promiseId,
        phoneTo: input.phoneTo,
        templateName: input.templateName,
        payload: input.payload as Prisma.InputJsonValue,
        status: "SENT",
        providerMessageId: payload.messages?.[0]?.id,
        sentAt: new Date()
      }
    });
  }
}

export const whatsappAdapter = env.WHATSAPP_MODE === "cloud" ? new CloudWhatsappAdapter() : new MockWhatsappAdapter();
