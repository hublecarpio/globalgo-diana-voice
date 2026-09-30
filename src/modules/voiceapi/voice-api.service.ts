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
// OJO: el resto del archivo usa Object.assign(new Error, { status }), que el
// errorHandler global NO reconoce (solo mira statusCode). El codigo nuevo de
// grabaciones lanza HttpError para que el 404 salga como 404 y no como 500.
import { maskPhone } from "../../shared/utils/masking.js";
import { HttpError } from "../../shared/errors/http-error.js";
import { assertVoiceSlotAvailable } from "../voice/concurrency.guard.js";
import { hasSessionRecording, pickSessionRecording } from "../voice/recordings.service.js";
import type { RecordingEntry } from "../voice/recordings.service.js";
import { evaluateApiDestination } from "./destination-policy.js";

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

/**
 * Serializa una ApiCall al formato publico (simil Retell).
 * `extra` es OPCIONAL y la clave recording_url solo aparece si se pasa: sin el
 * 3er argumento el shape queda byte a byte igual que antes.
 */
export function serializeApiCall(call: any, turns?: any[], extra?: { recordingUrl?: string | null }) {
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
    ...(extra && "recordingUrl" in extra ? { recording_url: extra.recordingUrl ?? null } : {}),
    call_analysis: call.summary ? { call_summary: call.summary } : null
  };
}

/**
 * URL publica de descarga de la grabacion, o null si la llamada no tiene sesion
 * o no hay ningun archivo en disco. Sin VOICE_API_PUBLIC_BASE_URL devuelve la
 * ruta relativa.
 */
export function apiCallRecordingUrl(call: { id: string; sessionId?: string | null }): string | null {
  if (!call.sessionId) return null;
  // Nunca lanza: lo usan el serializador y el cierre de llamada, y un disco
  // ilegible jamas debe impedir que se emita call_ended.
  try {
    if (!hasSessionRecording(call.sessionId)) return null;
  } catch {
    return null;
  }
  const base = (env.VOICE_API_PUBLIC_BASE_URL ?? "").replace(/\/+$/, "");
  return `${base}/v1/calls/${call.id}/recording`;
}

/**
 * Resuelve la grabacion de una ApiCall (ApiCall -> sessionId -> archivo).
 * La comprobacion de sessionId nula ocurre ANTES de tocar el disco.
 */
export async function resolveApiCallRecording(
  callId: string,
  kind?: string | null
): Promise<{ call: any; entry: RecordingEntry }> {
  const call = await prisma.apiCall.findUnique({ where: { id: callId } });
  if (!call) throw new HttpError(404, "call no encontrada");
  if (!call.sessionId) throw new HttpError(404, "call sin grabacion");
  const entry = pickSessionRecording(call.sessionId, kind);
  return { call, entry };
}

/**
 * Serializacion canonica: llaves ordenadas en profundidad para que dos payloads
 * equivalentes produzcan la MISMA cadena (y por tanto el mismo fingerprint).
 * `undefined` se normaliza a null. Ante ciclos devuelve "" (no revienta).
 */
export function stableJson(value: unknown): string {
  const walk = (v: unknown): unknown => {
    if (v === undefined) return null;
    if (v === null || typeof v !== "object") return v;
    if (Array.isArray(v)) return v.map(walk);
    const source = v as Record<string, unknown>;
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(source).sort()) out[key] = walk(source[key]);
    return out;
  };
  try {
    return JSON.stringify(walk(value)) ?? "";
  } catch {
    return "";
  }
}

/** Namespacing por consumidor: evita colision y fuga de llamadas entre API keys. */
export function buildApiCallIdempotencyKey(apiKeyId: string | null | undefined, rawKey: string): string {
  return `${apiKeyId ?? "global"}:${rawKey}`;
}

/**
 * Huella del payload de la reserva. Usa el numero YA normalizado para que
 * "+51 956 763 583" y "51956763583" sean el MISMO payload (nada de 409 espureo).
 */
export function buildApiCallFingerprint(input: {
  agentId: string;
  dialNumber: string;
  metadata?: Record<string, unknown> | null;
  dynamicVariables?: Record<string, unknown> | null;
}): string {
  return createHash("sha256")
    .update(
      stableJson({
        agentId: input.agentId,
        dialNumber: input.dialNumber,
        metadata: input.metadata ?? null,
        dynamicVariables: input.dynamicVariables ?? null
      })
    )
    .digest("hex");
}

/** Replay (mismo payload) o 409 (misma clave, payload distinto). */
function replayOrConflict(existing: any, fingerprint: string) {
  if (existing.requestFingerprint && existing.requestFingerprint !== fingerprint) {
    throw Object.assign(new Error("idempotency_key ya usada con un payload distinto"), { status: 409 });
  }
  return Object.assign(existing, { idempotentReplayed: true });
}

/** POST /v1/calls: crea la sesion del motor + origina por Asterisk. */
export async function createApiCall(input: {
  agentId: string;
  toNumber: string;
  metadata?: Record<string, unknown>;
  dynamicVariables?: Record<string, unknown>;
  idempotencyKey?: string | null;
  apiKeyId?: string | null;
}): Promise<any & { idempotentReplayed?: boolean }> {
  const agent = await prisma.apiAgent.findUnique({ where: { id: input.agentId } });
  if (!agent || !agent.active) throw Object.assign(new Error("agent_id no existe o esta inactivo"), { status: 404 });
  const dialNumber = normalizeOutboundPhoneNumber(input.toNumber);
  if (!dialNumber || dialNumber.length < 6) throw Object.assign(new Error("to_number invalido"), { status: 400 });

  const rawKey = input.idempotencyKey?.trim();
  const storedKey = rawKey ? buildApiCallIdempotencyKey(input.apiKeyId, rawKey) : null;
  const fingerprint = storedKey
    ? buildApiCallFingerprint({
        agentId: agent.id,
        dialNumber,
        metadata: input.metadata,
        dynamicVariables: input.dynamicVariables
      })
    : null;
  // Fast-path del reintento: va ANTES de los guards de cupo y lista blanca.
  // Un replay es una LECTURA que no marca a nadie; si quedara detras del cupo,
  // un reintento legitimo podria recibir 429 en vez de la respuesta original,
  // que es justo lo contrario del contrato de idempotencia.
  if (storedKey) {
    const existing = await prisma.apiCall.findUnique({ where: { idempotencyKey: storedKey } });
    if (existing) return replayOrConflict(existing, fingerprint!);
  }

  // Lista blanca de destinos: se evalua sobre el numero YA normalizado y ANTES
  // de crear la sesion/llamada y de pre-conectar OpenAI, para que un rechazo no
  // deje filas huerfanas ni consuma recursos. Lista vacia = sin restriccion.
  const decision = evaluateApiDestination(dialNumber, {
    dialingEnabled: env.VOICEAPI_DIALING_ENABLED,
    allowedRaw: env.VOICEAPI_ALLOWED_DESTINATIONS
  });
  if (!decision.allowed) {
    // El numero va ENMASCARADO al log y el 403 no lo repite: el cuerpo de un
    // error no debe confirmar a un tercero que un numero concreto existe.
    logger.warn({ agentId: agent.id, dialNumber: maskPhone(dialNumber), code: decision.code }, "voice-api: destino bloqueado por lista blanca");
    throw Object.assign(new Error("destino no permitido por la politica de la Voice API"), { status: 403 });
  }

  // Cupo de voz simultanea (429). Apagado por defecto: no-op sin tocar la BD.
  await assertVoiceSlotAvailable("voice-api");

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
  // La fila de api_calls ES la reserva durable: se inserta ANTES de preconectar
  // OpenAI y ANTES del Originate, asi que la unicidad de idempotency_key es la
  // autoridad de "una sola marcacion".
  let call: any;
  try {
    call = await prisma.apiCall.create({
      data: {
        id: apiCallId,
        agentId: agent.id,
        sessionId: session.id,
        toNumber: dialNumber,
        status: "registered",
        metadata: (input.metadata ?? undefined) as object | undefined,
        dynamicVariables: (input.dynamicVariables ?? undefined) as object | undefined,
        // Dueno de la llamada: aisla a este consumidor del resto en las lecturas.
        apiKeyId: input.apiKeyId ?? null,
        ...(storedKey ? { idempotencyKey: storedKey, requestFingerprint: fingerprint } : {})
      }
    });
  } catch (error: any) {
    if (storedKey && error?.code === "P2002") {
      // Carrera: otro request gano la reserva. Se cierra la sesion huerfana
      // (nunca se preconecto OpenAI ni se marco) y se replica al ganador.
      await prisma.voiceSession
        .update({ where: { id: session.id }, data: { status: "FAILED", endedAt: new Date() } })
        .catch(() => undefined);
      const ganador = await prisma.apiCall.findUnique({ where: { idempotencyKey: storedKey } });
      if (ganador) return replayOrConflict(ganador, fingerprint!);
    }
    throw error; // P2002 de OTRA unica (p.ej. session_id) o cualquier otro fallo
  }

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
    // Ojo idempotencia: este update NO toca idempotency_key, asi que un fallo de
    // marcacion NO libera la clave; el reintento cae en el fast-path y replica
    // este registro en error en vez de volver a marcar al cliente.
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
    // URL de grabacion para el consumidor (una sola consulta a disco).
    // OJO: en el instante de call_ended el bridge.wav de MixMonitor puede existir
    // pero seguir creciendo (Asterisk lo cierra al colgar el canal puenteado);
    // las pistas DIANA si estan cerradas (recorder.close() corre antes de
    // finishVoiceSession). Conviene descargar unos segundos despues.
    const recordingUrl = apiCallRecordingUrl(updated);
    await enqueueApiWebhook(updated.agentId, "call_ended", serializeApiCall(updated, turns, { recordingUrl }));

    // Resumen IA (reusa el summarizer de la Fase 3) -> call_analyzed.
    if (turns.length >= 3) {
      const { summarizeTranscript } = await import("../voice/call-closure.service.js");
      const summary = await summarizeTranscript(turns);
      if (summary) {
        const analyzed = await prisma.apiCall.update({ where: { id: call.id }, data: { summary } });
        await enqueueApiWebhook(analyzed.agentId, "call_analyzed", serializeApiCall(analyzed, turns, { recordingUrl }));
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
      data: { eventType: API_WEBHOOK_EVENT, payload: payload as object, dedupeKey: apiWebhookDedupeKey(call.call_id, event) }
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
          where: { dedupeKey: apiWebhookDedupeKey(call.call_id, event), status: "PENDING" },
          data: { status: "PROCESSED", processedAt: new Date() }
        }).catch(() => undefined);
      }
    }).catch((error) => {
      logger.warn({ error: (error as Error)?.message, event }, "voice-api: entrega directa fallo (queda en outbox)");
    });
  }
}

// ---------- Estado de entrega de webhooks (solo lectura) ----------------------

/** Orden canonico del ciclo de vida (tambien es el orden de salida). */
export const API_WEBHOOK_EVENT_NAMES = ["call_started", "call_ended", "call_analyzed"] as const;
export type ApiWebhookEventName = (typeof API_WEBHOOK_EVENT_NAMES)[number];

/** Unica fuente de la clave de dedupe del outbox (escritura y lectura). */
export function apiWebhookDedupeKey(callId: string, event: string): string {
  return `apiwh:${callId}:${event}`;
}

/**
 * Traduce el status crudo del outbox al estado publico de entrega.
 * OJO (defecto PREEXISTENTE, no se arregla aqui): el handler API_WEBHOOK no
 * lanza PreDispatchError, asi que HOY cualquier fallo de entrega acaba en
 * UNKNOWN y el drainer NO vuelve a reclamar esas filas (claimBatch solo toma
 * PENDING o PROCESSING stale). Por eso "unknown" es un estado propio: no se
 * puede presentar ni como pendiente ni como fallido sin mentir.
 */
export function mapWebhookDeliveryStatus(status: string): "pending" | "delivered" | "failed" | "unknown" {
  switch (status) {
    case "SENT":
    case "PROCESSED":
      return "delivered";
    case "PENDING":
    case "PROCESSING":
      return "pending";
    case "DEAD":
    case "FAILED":
      return "failed";
    default:
      // Defensivo: un status desconocido NUNCA se reporta como entregado.
      return "unknown";
  }
}

/**
 * Estado de ENTREGA de los webhooks de una llamada. SOLO LECTURA: no reencola,
 * no reintenta y no escribe nada. Devuelve null si la llamada no existe.
 */
export async function getApiCallWebhookEvents(callId: string): Promise<null | {
  call_id: string;
  agent_id: string;
  call_status: string;
  webhook_configured: boolean;
  events: Array<Record<string, unknown>>;
  missing_events: string[];
}> {
  const call = await prisma.apiCall.findUnique({ where: { id: callId } });
  if (!call) return null;
  const agent = await prisma.apiAgent.findUnique({ where: { id: call.agentId }, select: { webhookUrl: true } });
  const webhookConfigured = Boolean(agent?.webhookUrl?.trim());

  const keyToEvent = new Map(API_WEBHOOK_EVENT_NAMES.map((e) => [apiWebhookDedupeKey(callId, e), e] as const));
  // Lookup por las 3 claves EXACTAS sobre el indice unico de dedupe_key.
  // Nunca startsWith/contains: eso seria un scan y podria cruzar llamadas.
  const rows = await prisma.outboxEvent.findMany({
    where: { eventType: API_WEBHOOK_EVENT, dedupeKey: { in: [...keyToEvent.keys()] } },
    orderBy: { createdAt: "asc" },
    select: {
      dedupeKey: true,
      status: true,
      retries: true,
      nextRetryAt: true,
      lastError: true,
      createdAt: true,
      processedAt: true
    }
  });

  const iso = (d: Date | null | undefined) => (d ? d.toISOString() : null);
  const events = (rows ?? [])
    .map((row: any) => {
      const event = keyToEvent.get(row.dedupeKey ?? "");
      if (!event) return null; // defensivo: fila ajena colada
      return {
        event,
        status: mapWebhookDeliveryStatus(row.status),
        outbox_status: row.status,
        attempts: row.retries,
        last_error: row.lastError ?? null,
        created_at: iso(row.createdAt),
        processed_at: iso(row.processedAt),
        next_retry_at: iso(row.nextRetryAt)
      };
    })
    .filter(Boolean) as Array<Record<string, unknown>>;
  // Orden determinista por ciclo de vida, aunque los createdAt empaten.
  events.sort(
    (a, b) =>
      API_WEBHOOK_EVENT_NAMES.indexOf(a.event as ApiWebhookEventName) -
      API_WEBHOOK_EVENT_NAMES.indexOf(b.event as ApiWebhookEventName)
  );

  // Eventos que DEBIERON emitirse segun el propio ApiCall y no tienen fila.
  // Semantica exacta: "debio emitirse y no hay registro en el outbox"; puede
  // haberse entregado directo sin registrarse (ver el log "outbox no disponible;
  // entrega directa"). NO significa "no se entrego".
  const presentes = new Set(events.map((e) => e.event));
  const esperados: string[] = [];
  if (call.startedAt) esperados.push("call_started");
  if (call.status === "ended") esperados.push("call_ended");
  if (call.summary) esperados.push("call_analyzed");
  const missing_events = API_WEBHOOK_EVENT_NAMES.filter((e) => esperados.includes(e) && !presentes.has(e));

  return {
    call_id: call.id,
    agent_id: call.agentId,
    call_status: call.status,
    webhook_configured: webhookConfigured,
    events,
    missing_events: [...missing_events]
  };
}
