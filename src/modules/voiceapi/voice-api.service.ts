// Voice API — espacio white-label estilo Retell, SEPARADO de cobranzas.
//
// Piezas: API keys (sha256, se muestran una vez), agentes con prompt editable y
// voz propia, llamadas por API (POST /v1/calls) y webhooks de eventos
// (call_started / call_ended / call_analyzed) al endpoint del consumidor,
// entregados via OUTBOX (durables, con reintentos) y firmados con HMAC.
//
// Reusa el motor tal cual: la VoiceSession lleva metadata {apiAgentId, apiCallId}
// y realtime-tools cambia SOLO el prompt/tools cuando ve esa marca.
import { createHash, createHmac, randomBytes, randomUUID } from "node:crypto";
import { prisma } from "../../config/database.js";
import { env } from "../../config/env.js";
import { logger } from "../../config/logger.js";
import { normalizeOutboundPhoneNumber, originateAsteriskCall } from "../asterisk/ami.client.js";

export const API_WEBHOOK_EVENT = "API_WEBHOOK";

// ---------- API keys ----------------------------------------------------------

const sha256 = (value: string) => createHash("sha256").update(value).digest("hex");

/** Crea una key. El token completo SOLO se devuelve aqui (se guarda hasheado). */
export async function createApiKey(name: string, createdBy?: string | null) {
  const token = `sk_diana_${randomBytes(24).toString("hex")}`;
  const row = await prisma.apiKey.create({
    data: { name: name.trim(), prefix: token.slice(0, 14), tokenHash: sha256(token), createdBy: createdBy ?? null }
  });
  return { id: row.id, name: row.name, prefix: row.prefix, token };
}

/** Verifica un Bearer sk_...; devuelve la key activa o null. */
export async function verifyApiKey(token: string | undefined) {
  if (!token?.startsWith("sk_diana_")) return null;
  const row = await prisma.apiKey.findUnique({ where: { tokenHash: sha256(token) } });
  if (!row?.active) return null;
  // lastUsedAt best-effort, sin bloquear el request.
  prisma.apiKey.update({ where: { id: row.id }, data: { lastUsedAt: new Date() } }).catch(() => undefined);
  return { id: row.id, name: row.name };
}

// ---------- Prompt / agente ---------------------------------------------------

/** Sustituye {{variable}} por los valores de dynamic_variables. */
export function renderAgentPrompt(prompt: string, variables?: Record<string, unknown> | null): string {
  if (!variables) return prompt;
  return prompt.replace(/\{\{\s*([\w.-]+)\s*\}\}/g, (_m, key: string) => {
    const value = variables[key];
    return value === undefined || value === null ? "" : String(value);
  });
}

export type ApiAgentVoice = { provider?: string; voice_id?: string; model?: string; speed?: number } | null;

// ---------- Llamadas ----------------------------------------------------------

/** Serializa una ApiCall al formato publico (simil Retell). */
export function serializeApiCall(call: any, turns?: any[]) {
  return {
    call_id: call.id,
    agent_id: call.agentId,
    call_status: call.status,
    to_number: call.toNumber,
    metadata: call.metadata ?? null,
    dynamic_variables: call.dynamicVariables ?? null,
    start_timestamp: call.startedAt ?? null,
    end_timestamp: call.endedAt ?? null,
    duration_seconds: call.durationSeconds ?? null,
    disconnection_reason: call.disconnectionReason ?? null,
    ...(turns
      ? {
          transcript: turns
            .map((t) => {
              const content = (t.speaker?.toUpperCase() === "DIANA" ? t.outputText : t.inputText)?.trim();
              return content ? { role: t.speaker?.toUpperCase() === "DIANA" ? "agent" : "user", content } : null;
            })
            .filter(Boolean)
        }
      : {}),
    call_analysis: call.summary ? { call_summary: call.summary } : null
  };
}

/** POST /v1/calls: crea la sesion del motor + origina por Asterisk. */
export async function createApiCall(input: {
  agentId: string;
  toNumber: string;
  metadata?: Record<string, unknown>;
  dynamicVariables?: Record<string, unknown>;
}) {
  const agent = await prisma.apiAgent.findUnique({ where: { id: input.agentId } });
  if (!agent || !agent.active) throw Object.assign(new Error("agent_id no existe o esta inactivo"), { status: 404 });
  const dialNumber = normalizeOutboundPhoneNumber(input.toNumber);
  if (!dialNumber || dialNumber.length < 6) throw Object.assign(new Error("to_number invalido"), { status: 400 });

  const apiCallId = randomUUID();
  const session = await prisma.voiceSession.create({
    data: {
      channelId: `api_${randomUUID()}`,
      direction: "OUTBOUND",
      metadata: {
        source: "voice-api",
        apiAgentId: agent.id,
        apiCallId,
        dynamicVariables: (input.dynamicVariables ?? null) as object | null
      } as object
    }
  });
  const call = await prisma.apiCall.create({
    data: {
      id: apiCallId,
      agentId: agent.id,
      sessionId: session.id,
      toNumber: dialNumber,
      status: "registered",
      metadata: (input.metadata ?? undefined) as object | undefined,
      dynamicVariables: (input.dynamicVariables ?? undefined) as object | undefined
    }
  });

  // Pre-conexion a OpenAI mientras timbra (misma optimizacion que cobranzas).
  const { prepareRealtimeSession } = await import("../voice/realtime-session.js");
  prepareRealtimeSession(session.id);

  try {
    await originateAsteriskCall({ phoneNumber: dialNumber, sessionId: session.id });
  } catch (error) {
    const message = (error as Error)?.message ?? "unknown";
    // Discriminador del RECHAZO OBSERVADO, por igualdad ESTRICTA del mensaje
    // completo. Ojo: el throw de ami.client.ts:246-248 se ejecuta para CUALQUIER
    // response que no sea success/follows (tambien respuesta vacia => fallback
    // "Asterisk no acepto Originate ..." o mensajes desconocidos), asi que su
    // sufijo solo identifica el SITIO del throw, no demuestra rechazo. El unico
    // mensaje que corresponde al rechazo realmente observado del AMI es el
    // literal "Originate failed" que Asterisk emite al negar el Originate.
    // Cualquier otro mensaje (fallback del helper, respuesta desconocida,
    // timeouts, socket) conserva el baseline SIN el endedAt nuevo. Si el literal
    // cambiara, esto degrada al comportamiento previo (direccion segura).
    const confirmedRejection = message === `Originate failed para ${dialNumber} via ${env.ASTERISK_TRUNK_ENDPOINT}`;
    // Comportamiento previo que se CONSERVA (defecto separado, visible y no
    // resuelto aqui): status="error" y VoiceSession FAILED se escriben tambien
    // en los caminos ambiguos; solo el endedAt de ApiCall es nuevo y condicionado.
    await prisma.apiCall.update({
      where: { id: call.id },
      data: {
        status: "error",
        disconnectionReason: `originate_failed: ${message}`,
        ...(confirmedRejection ? { endedAt: new Date() } : {})
      }
    }).catch(() => undefined);
    await prisma.voiceSession.update({ where: { id: session.id }, data: { status: "FAILED", endedAt: new Date() } }).catch(() => undefined);
    throw Object.assign(new Error("No se pudo originar la llamada"), { status: 502 });
  }
  return call;
}

// ---------- Ciclo de vida (hooks del motor) -----------------------------------

/** AudioSocket adjunto = el destinatario contesto. */
export async function notifyApiCallAttached(sessionId: string): Promise<void> {
  try {
    const call = await prisma.apiCall.findUnique({ where: { sessionId } });
    if (!call || call.status === "ended") return;
    const updated = await prisma.apiCall.update({
      where: { id: call.id },
      data: { status: "in_progress", startedAt: call.startedAt ?? new Date() }
    });
    await enqueueApiWebhook(updated.agentId, "call_started", serializeApiCall(updated));
  } catch (error) {
    logger.warn({ error: (error as Error)?.message, sessionId }, "voice-api: notifyApiCallAttached fallo");
  }
}

/** Sesion terminada: cierra la ApiCall, manda call_ended (+transcript) y call_analyzed (resumen IA). */
export async function closeApiCall(session: { id: string; metadata?: any; turns?: any[]; startedAt?: Date }): Promise<void> {
  try {
    const apiCallId = session.metadata?.apiCallId;
    if (!apiCallId) return;
    const call = await prisma.apiCall.findUnique({ where: { id: String(apiCallId) } });
    if (!call || call.status === "ended") return;

    const turns = session.turns ?? [];
    const answered = call.status === "in_progress" || turns.length > 0;
    const endedAt = new Date();
    const durationSeconds = call.startedAt ? Math.max(1, Math.round((endedAt.getTime() - call.startedAt.getTime()) / 1000)) : null;
    const updated = await prisma.apiCall.update({
      where: { id: call.id },
      data: {
        status: "ended",
        endedAt,
        durationSeconds,
        disconnectionReason: answered ? "call_ended" : "no_answer"
      }
    });
    await enqueueApiWebhook(updated.agentId, "call_ended", serializeApiCall(updated, turns));

    // Resumen IA (reusa el summarizer de la Fase 3) -> call_analyzed.
    if (turns.length >= 3) {
      const { summarizeTranscript } = await import("../voice/call-closure.service.js");
      const summary = await summarizeTranscript(turns);
      if (summary) {
        const analyzed = await prisma.apiCall.update({ where: { id: call.id }, data: { summary } });
        await enqueueApiWebhook(analyzed.agentId, "call_analyzed", serializeApiCall(analyzed, turns));
      }
    }
  } catch (error) {
    logger.warn({ error: (error as Error)?.message, sessionId: session.id }, "voice-api: closeApiCall fallo");
  }
}

// ---------- Webhooks ----------------------------------------------------------

/** Firma HMAC-SHA256 del body (header x-diana-signature). */
export function signWebhookBody(body: string, secret: string): string {
  return createHmac("sha256", secret).update(body).digest("hex");
}

/** Entrega directa de un evento al webhook del agente. Lanza si falla (para reintento del outbox). */
export async function deliverApiWebhook(payload: Record<string, any>): Promise<void> {
  const agent = await prisma.apiAgent.findUnique({ where: { id: String(payload.agentId) } });
  const url = agent?.webhookUrl?.trim();
  if (!url) return; // agente sin webhook: nada que entregar
  const body = JSON.stringify({ event: payload.event, call: payload.call });
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (agent?.webhookSecret?.trim()) headers["x-diana-signature"] = signWebhookBody(body, agent.webhookSecret.trim());
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 10_000);
  try {
    const response = await fetch(url, { method: "POST", headers, body, signal: controller.signal });
    if (!response.ok) throw new Error(`webhook respondio ${response.status}`);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Encola el evento en el OUTBOX (durable, reintentos) y ademas intenta la
 * entrega inmediata best-effort (baja latencia). El dedupe_key evita duplicar
 * el mismo evento de la misma llamada.
 */
export async function enqueueApiWebhook(agentId: string, event: string, call: Record<string, any>): Promise<void> {
  const payload = { agentId, event, call };
  let enqueued = false;
  try {
    await prisma.outboxEvent.create({
      data: { eventType: API_WEBHOOK_EVENT, payload: payload as object, dedupeKey: `apiwh:${call.call_id}:${event}` }
    });
    enqueued = true;
  } catch (error) {
    // dedupe (ya encolado) o outbox caido: si es dedupe, no reintentar directo.
    if ((error as any)?.code === "P2002") return;
    logger.warn({ error: (error as Error)?.message }, "voice-api: outbox no disponible; entrega directa");
  }
  if (!enqueued || !env.OUTBOX_DRAINER_ENABLED) {
    // Sin drainer activo la entrega inmediata es la principal; si falla y el
    // evento quedo encolado, el drainer (cuando corra) lo reintentara.
    await deliverApiWebhook(payload).then(async () => {
      if (enqueued) {
        await prisma.outboxEvent.updateMany({
          where: { dedupeKey: `apiwh:${call.call_id}:${event}`, status: "PENDING" },
          data: { status: "PROCESSED", processedAt: new Date() }
        }).catch(() => undefined);
      }
    }).catch((error) => {
      logger.warn({ error: (error as Error)?.message, event }, "voice-api: entrega directa fallo (queda en outbox)");
    });
  }
}
