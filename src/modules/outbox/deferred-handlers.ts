// Fase 2B-3: handlers del drainer para cada tipo de efecto externo diferido.
// Reconstruyen el envio desde el payload de la intencion durable (OutboxEvent).
// - WHATSAPP_SEND: reenvia por Meta Cloud API. Meta NO ofrece consulta pull de
//   estado por wamid (los status llegan por webhook), asi que NO hay reconcile:
//   una fila con wamid no se reenvia (queda UNKNOWN hasta reconciliacion externa).
// - SMS_SEND: reenvia por el gateway SIM7600 y reconcilia por GET /sms/:id.
import { logger } from "../../config/logger.js";
import { whatsappAdapter } from "../whatsapp/whatsapp.adapter.js";
import type { DeferredHandler, ReconStatus } from "./outbox-drainer.js";

export const DEFERRED_EVENT_WHATSAPP = "WHATSAPP_SEND";
export const DEFERRED_EVENT_SMS = "SMS_SEND";
export const DEFERRED_EVENT_API_WEBHOOK = "API_WEBHOOK";

function str(v: unknown): string { return typeof v === "string" ? v : ""; }

export function buildDeferredHandlers(): Record<string, DeferredHandler> {
  return {
    [DEFERRED_EVENT_WHATSAPP]: {
      dispatch: async (payload) => {
        const row = await whatsappAdapter.send({
          customerId: str(payload.customerId),
          callId: str(payload.callId) || undefined,
          promiseId: str(payload.promiseId) || undefined,
          phoneTo: str(payload.phoneTo),
          templateName: str(payload.templateName),
          payload: (payload.templatePayload && typeof payload.templatePayload === "object" ? payload.templatePayload : {}) as Record<string, unknown>
        });
        return { externalMessageId: (row as any)?.providerMessageId ?? (row as any)?.id ?? null };
      }
      // sin reconcile: Meta no expone pull de estado por wamid (contrato = webhook).
    },
    [DEFERRED_EVENT_API_WEBHOOK]: {
      // Voice API: entrega el evento (call_started/ended/analyzed) al webhook
      // del agente. Si el endpoint del consumidor falla, el drainer reintenta.
      dispatch: async (payload) => {
        const { deliverApiWebhook } = await import("../voiceapi/voice-api.service.js");
        await deliverApiWebhook(payload as Record<string, any>);
        return { externalMessageId: null };
      }
    },
    [DEFERRED_EVENT_SMS]: {
      dispatch: async (payload) => {
        const { sim7600Send } = await import("../sms/sim7600.adapter.js");
        const r = await sim7600Send({ to: str(payload.to), text: str(payload.text) });
        return { externalMessageId: r.externalMessageId };
      },
      reconcile: async (externalMessageId): Promise<ReconStatus> => {
        const { sim7600GetStatus } = await import("../sms/sim7600.adapter.js");
        const st = await sim7600GetStatus(externalMessageId);
        if (st === "sent" || st === "received") return "SENT";
        if (st === "queued" || st === "sending") return "PENDING_STILL";
        if (st === "failed") return "FAILED";
        return "UNKNOWN"; // null/unknown: no se pudo determinar
      }
    }
  };
}

let drainerStarted = false;

/** Arranca el drainer en segundo plano (gated por env; OFF por defecto). */
export async function startOutboxDrainer(): Promise<void> {
  const { env } = await import("../../config/env.js");
  if (drainerStarted || !env.OUTBOX_DRAINER_ENABLED) return;
  drainerStarted = true;
  const { drainOnce, prismaOutboxClaimStore } = await import("./outbox-drainer.js");
  const handlers = buildDeferredHandlers();
  const tick = async () => {
    try {
      await drainOnce({ store: prismaOutboxClaimStore, handlers });
    } catch (error) {
      logger.error({ error: (error as Error).message }, "outbox-drainer: fallo el tick");
    }
  };
  const timer = setInterval(() => void tick(), env.OUTBOX_DRAINER_INTERVAL_MS);
  timer.unref?.();
  logger.info({ intervalMs: env.OUTBOX_DRAINER_INTERVAL_MS }, "outbox-drainer: iniciado");
  void tick();
}
