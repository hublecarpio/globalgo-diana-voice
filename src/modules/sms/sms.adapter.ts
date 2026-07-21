import { randomUUID } from "node:crypto";
import { env } from "../../config/env.js";
import { SmsTemplate } from "../../shared/domain/enums.js";
import { writeSystemLog } from "../logs/system-log.service.js";

export type SendSmsInput = {
  customerId: string;
  callId?: string;
  phoneTo: string;
  templateName: SmsTemplate | string;
  payload: Record<string, unknown>;
  traceId: string;
};

export class MockSmsAdapter {
  async send(input: SendSmsInput) {
    const providerMessageId = `mock-sms-${randomUUID()}`;
    await writeSystemLog({
      level: "info",
      service: "sms",
      traceId: input.traceId,
      action: "SMS_MOCK_RECORDED",
      message: `SMS mock recorded with template ${input.templateName}; no delivery provider configured.`,
      customerId: input.customerId,
      callId: input.callId,
      context: {
        providerMessageId,
        phoneTo: input.phoneTo,
        templateName: input.templateName,
        payload: input.payload
      }
    });
    return {
      providerMessageId,
      status: "MOCK_RECORDED",
      mode: "mock",
      delivered: false,
      message: "Mock only: no SMS delivery provider configured."
    };
  }
}

function normalizeSmsPhone(phone: string) {
  const digits = phone.replace(/\D/g, "");
  if (/^51\d{9}$/.test(digits)) return `+${digits}`;
  if (/^9\d{8}$/.test(digits)) return `+51${digits}`;
  return phone.startsWith("+") ? phone : `+${digits}`;
}

function renderSmsText(input: SendSmsInput) {
  const text = typeof input.payload.text === "string" ? input.payload.text : null;
  if (text) return text;
  if (input.templateName === "LLAMADA_CORTADA") {
    return "DIANA Global Go: intentamos comunicarnos contigo por tus cuotas pendientes. Responde este mensaje o WhatsApp para coordinar tu pago.";
  }
  return `DIANA Global Go: ${input.templateName}`;
}

export class TwilioSmsAdapter {
  async send(input: SendSmsInput) {
    if (!env.TWILIO_ACCOUNT_SID || !env.TWILIO_AUTH_TOKEN || (!env.TWILIO_MESSAGING_SERVICE_SID && !env.TWILIO_FROM_NUMBER)) {
      throw new Error("SMS_MODE=twilio requiere TWILIO_ACCOUNT_SID, TWILIO_AUTH_TOKEN y TWILIO_MESSAGING_SERVICE_SID o TWILIO_FROM_NUMBER");
    }
    const body = new URLSearchParams({
      To: normalizeSmsPhone(input.phoneTo),
      Body: renderSmsText(input)
    });
    if (env.TWILIO_MESSAGING_SERVICE_SID) body.set("MessagingServiceSid", env.TWILIO_MESSAGING_SERVICE_SID);
    else body.set("From", env.TWILIO_FROM_NUMBER!);

    const response = await fetch(`https://api.twilio.com/2010-04-01/Accounts/${env.TWILIO_ACCOUNT_SID}/Messages.json`, {
      method: "POST",
      headers: {
        authorization: `Basic ${Buffer.from(`${env.TWILIO_ACCOUNT_SID}:${env.TWILIO_AUTH_TOKEN}`).toString("base64")}`,
        "content-type": "application/x-www-form-urlencoded"
      },
      body
    });
    const payload = await response.json() as { sid?: string; status?: string; message?: string };
    if (!response.ok) throw new Error(payload.message ?? `Twilio fallo con HTTP ${response.status}`);
    await writeSystemLog({
      level: "info",
      service: "sms",
      traceId: input.traceId,
      action: "SMS_SENT_TWILIO",
      message: `SMS enviado con template ${input.templateName}`,
      customerId: input.customerId,
      callId: input.callId,
      context: {
        providerMessageId: payload.sid,
        providerStatus: payload.status,
        phoneTo: input.phoneTo,
        templateName: input.templateName,
        payload: input.payload
      }
    });
    return { providerMessageId: payload.sid, status: "SENT", mode: "twilio", delivered: true, providerStatus: payload.status };
  }
}

export const smsAdapter = env.SMS_MODE === "twilio" ? new TwilioSmsAdapter() : new MockSmsAdapter();
