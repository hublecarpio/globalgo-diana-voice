import type { Prisma } from "@prisma/client";
import { prisma } from "../../config/database.js";
import { logger } from "../../config/logger.js";

/**
 * Capa de escritura de auditoria del call center. Cada llamada de campana/puente
 * se persiste como un CallAttempt bajo un CampaignRun, con su desenlace completo
 * (contestado / no contestado / ocupado / fallo, transferencia y su resultado,
 * timestamps, duracion, causa de colgado) para el dashboard de control.
 *
 * TODAS las funciones son best-effort: capturan sus propios errores y devuelven
 * null en vez de propagar, para que un fallo de auditoria NUNCA rompa el flujo de
 * llamada en vivo. La correlacion con la llamada real se hace por sessionId
 * (el id de la VoiceSession que tambien se pasa a Asterisk como DIANA_SESSION_ID).
 */

/** Estados internos del intento (columna dial_result). */
export type DialResult =
  | "QUEUED"
  | "RINGING"
  | "ANSWERED"
  | "NO_ANSWER"
  | "BUSY"
  | "FAILED"
  | "CANCELLED";

/** Estados que el dashboard espera en cada item de campana. */
export type DashboardStatus =
  | "QUEUED"
  | "RINGING"
  | "EN_ESPERA"
  | "ANSWERED_TRANSFERRED"
  | "CANCELLED"
  | "NO_ANSWER"
  | "FAILED";

/** Estados terminales: una vez alcanzados no se sobreescriben por hitos tardios. */
const TERMINAL_RESULTS: DialResult[] = ["NO_ANSWER", "BUSY", "FAILED", "CANCELLED"];

/**
 * Mapea el desenlace persistido (dial_result + flag transferred) al estado que
 * consume el dashboard. Un intento ANSWERED aun sin transferir significa que el
 * cliente contesto y quedo EN ESPERA CON MUSICA en la cola (Fase A2): se muestra
 * como EN_ESPERA. Con transferred=true pasa a ANSWERED_TRANSFERRED (el operador
 * lo tomo). BUSY y variantes de fallo de red se colapsan en FAILED (el dashboard
 * no distingue esos matices).
 */
export function mapDialResultToDashboardStatus(input: {
  dialResult: string;
  transferred?: boolean;
}): DashboardStatus {
  if (input.transferred) return "ANSWERED_TRANSFERRED";
  switch (input.dialResult) {
    case "QUEUED":
      return "QUEUED";
    case "RINGING":
      return "RINGING";
    case "ANSWERED":
      return "EN_ESPERA";
    case "NO_ANSWER":
      return "NO_ANSWER";
    case "CANCELLED":
      return "CANCELLED";
    case "BUSY":
    case "FAILED":
    default:
      return "FAILED";
  }
}

export async function createCampaignRun(input: {
  id: string;
  name?: string;
  mode?: string;
  operatorNumber?: string;
  requestedBy?: string;
}): Promise<{ id: string } | null> {
  try {
    return await prisma.campaignRun.create({
      data: {
        id: input.id,
        name: input.name,
        mode: input.mode ?? "transfer_first_answer",
        operatorNumber: input.operatorNumber,
        requestedBy: input.requestedBy,
        status: "RUNNING"
      },
      select: { id: true }
    });
  } catch (error) {
    logger.warn({ error, campaignRunId: input.id }, "callcenter audit: createCampaignRun fallo");
    return null;
  }
}

export async function markCampaignRunDone(id: string): Promise<void> {
  try {
    await prisma.campaignRun.update({ where: { id }, data: { status: "DONE" } });
  } catch (error) {
    logger.warn({ error, campaignRunId: id }, "callcenter audit: markCampaignRunDone fallo");
  }
}

export async function createCallAttempt(input: {
  campaignRunId?: string;
  customerId?: string;
  phone: string;
  dialResult?: DialResult;
  sessionId?: string;
  reason?: string;
  ringStartedAt?: Date;
  meta?: Prisma.InputJsonValue;
}): Promise<{ id: string } | null> {
  try {
    return await prisma.callAttempt.create({
      data: {
        campaignRunId: input.campaignRunId,
        customerId: input.customerId,
        phone: input.phone,
        dialResult: input.dialResult ?? "QUEUED",
        sessionId: input.sessionId,
        reason: input.reason,
        ringStartedAt: input.ringStartedAt,
        meta: input.meta
      },
      select: { id: true }
    });
  } catch (error) {
    logger.warn({ error, phone: input.phone }, "callcenter audit: createCallAttempt fallo");
    return null;
  }
}

/** El originate salio: el numero esta timbrando. Fija sessionId + ring start. */
export async function markAttemptRinging(input: {
  attemptId?: string;
  sessionId: string;
  ringStartedAt?: Date;
}): Promise<void> {
  if (!input.attemptId) return;
  try {
    await prisma.callAttempt.update({
      where: { id: input.attemptId },
      data: {
        dialResult: "RINGING",
        sessionId: input.sessionId,
        ringStartedAt: input.ringStartedAt ?? new Date()
      }
    });
  } catch (error) {
    logger.warn({ error, attemptId: input.attemptId }, "callcenter audit: markAttemptRinging fallo");
  }
}

/** El originate no se pudo enviar (o el bulk fallo): intento terminal FAILED. */
export async function markAttemptFailed(input: { attemptId?: string; reason?: string }): Promise<void> {
  if (!input.attemptId) return;
  try {
    await prisma.callAttempt.update({
      where: { id: input.attemptId },
      data: { dialResult: "FAILED", reason: input.reason, endedAt: new Date() }
    });
  } catch (error) {
    logger.warn({ error, attemptId: input.attemptId }, "callcenter audit: markAttemptFailed fallo");
  }
}

/**
 * Actualiza el intento asociado a una sesion (updateMany por sessionId: no lanza
 * si no hay filas — la mayoria de sesiones de voz no son de campana). Es el punto
 * de enganche de los hitos que solo conocen el sessionId (AudioSocket, finish).
 */
async function updateBySession(sessionId: string, data: Prisma.CallAttemptUpdateManyMutationInput, tag: string) {
  try {
    await prisma.callAttempt.updateMany({ where: { sessionId }, data });
  } catch (error) {
    logger.warn({ error, sessionId }, `callcenter audit: ${tag} fallo`);
  }
}

/** AudioSocket adjunto: el cliente contesto. answered=true + answeredAt. */
export async function markAnsweredBySession(sessionId: string): Promise<void> {
  // Fase 2 integridad: resolver el Call de negocio de la sesion y enlazarlo al
  // intento (antes CallAttempt.callId quedaba siempre NULL y el join era inutil).
  let callId: string | null = null;
  try {
    const session = await prisma.voiceSession.findUnique({ where: { id: sessionId }, select: { callId: true } });
    callId = session?.callId ?? null;
  } catch {
    /* best-effort */
  }
  await updateBySession(
    sessionId,
    { answered: true, answeredAt: new Date(), dialResult: "ANSWERED", ...(callId ? { callId } : {}) },
    "markAnsweredBySession"
  );
}

/**
 * Fase 6: la cola conecto a un operador humano con la llamada. Persiste QUE
 * agente atendio (assignedAgentId, antes siempre NULL) + agentConnectedAt.
 * El agente se resuelve por su telefono (Interface Local/<phone>@...).
 */
export async function markAgentConnectedBySession(sessionId: string, agentPhone: string): Promise<void> {
  try {
    const agent = await prisma.agent.findUnique({ where: { phoneNumber: agentPhone }, select: { id: true } });
    await prisma.callAttempt.updateMany({
      where: { sessionId },
      data: {
        agentConnectedAt: new Date(),
        operatorAnswered: true,
        ...(agent ? { assignedAgentId: agent.id } : {})
      }
    });
  } catch (error) {
    logger.warn({ error, sessionId, agentPhone }, "callcenter audit: markAgentConnectedBySession fallo");
  }
}

/** Redirect al operador ejecutado: guarda si se transfirio y el resultado. */
export async function markTransferredBySession(
  sessionId: string,
  result: { ok: boolean; channel?: string; message?: string }
): Promise<void> {
  const summary = [result.ok ? "ok" : "fallo", result.channel, result.message].filter(Boolean).join(" | ");
  await updateBySession(
    sessionId,
    result.ok
      ? { answered: true, transferred: true, transferredAt: new Date(), operatorAnswered: true, transferResult: summary }
      : { transferResult: summary },
    "markTransferredBySession"
  );
}

/**
 * Fija un desenlace terminal por sesion sin pisar uno ya escrito (guard por
 * dialResult no-terminal). Usado para el perdedor de la carrera (CANCELLED).
 */
export async function markResultBySession(
  sessionId: string,
  dialResult: DialResult,
  extra: { answered?: boolean } = {}
): Promise<void> {
  try {
    await prisma.callAttempt.updateMany({
      where: { sessionId, dialResult: { notIn: TERMINAL_RESULTS } },
      data: {
        dialResult,
        endedAt: new Date(),
        ...(extra.answered ? { answered: true, answeredAt: new Date() } : {})
      }
    });
  } catch (error) {
    logger.warn({ error, sessionId, dialResult }, "callcenter audit: markResultBySession fallo");
  }
}

/** Cierre de sesion: marca fin + duracion + causa de colgado si se conoce. */
export async function markEndedBySession(
  sessionId: string,
  input: { endedAt?: Date; durationSeconds?: number; hangupCause?: string }
): Promise<void> {
  await updateBySession(
    sessionId,
    {
      endedAt: input.endedAt ?? new Date(),
      durationSeconds: input.durationSeconds,
      ...(input.hangupCause ? { hangupCause: input.hangupCause } : {})
    },
    "markEndedBySession"
  );
  await maybeFinishCampaignRun(sessionId);
}

/**
 * Fase 8: cierra el CampaignRun cuando TODOS sus intentos terminaron (antes
 * markCampaignRunDone existia pero nadie lo invocaba y los runs quedaban
 * RUNNING para siempre). Terminal = endedAt fijado o dialResult terminal.
 */
export async function maybeFinishCampaignRun(sessionId: string): Promise<void> {
  try {
    const attempt = await prisma.callAttempt.findFirst({
      where: { sessionId },
      select: { campaignRunId: true }
    });
    if (!attempt?.campaignRunId) return;
    const pending = await prisma.callAttempt.count({
      where: {
        campaignRunId: attempt.campaignRunId,
        endedAt: null,
        dialResult: { notIn: TERMINAL_RESULTS }
      }
    });
    if (pending === 0) await markCampaignRunDone(attempt.campaignRunId);
  } catch (error) {
    logger.warn({ error, sessionId }, "callcenter audit: maybeFinishCampaignRun fallo");
  }
}

/**
 * Enganche del listener AMI (ami-events): fija el desenlace real (NO_ANSWER /
 * BUSY / FAILED) y la causa de colgado por sesion, sin pisar terminales previos.
 */
export async function applyAmiOutcomeBySession(
  sessionId: string,
  input: { dialResult?: DialResult; hangupCause?: string; operatorAnswered?: boolean }
): Promise<void> {
  try {
    const data: Prisma.CallAttemptUpdateManyMutationInput = {};
    if (input.hangupCause) data.hangupCause = input.hangupCause;
    if (typeof input.operatorAnswered === "boolean") data.operatorAnswered = input.operatorAnswered;
    if (input.dialResult) {
      data.dialResult = input.dialResult;
      data.endedAt = new Date();
    }
    if (Object.keys(data).length === 0) return;
    await prisma.callAttempt.updateMany({
      where: input.dialResult ? { sessionId, dialResult: { notIn: TERMINAL_RESULTS } } : { sessionId },
      data
    });
    // Desenlace terminal via AMI (NO_ANSWER/BUSY/FAILED): puede ser el ultimo del run.
    if (input.dialResult) await maybeFinishCampaignRun(sessionId);
  } catch (error) {
    logger.warn({ error, sessionId }, "callcenter audit: applyAmiOutcomeBySession fallo");
  }
}

export async function updateAttempt(attemptId: string, data: Prisma.CallAttemptUpdateInput): Promise<void> {
  try {
    await prisma.callAttempt.update({ where: { id: attemptId }, data });
  } catch (error) {
    logger.warn({ error, attemptId }, "callcenter audit: updateAttempt fallo");
  }
}

export async function getCampaignRunWithItems(id: string) {
  try {
    return await prisma.campaignRun.findUnique({
      where: { id },
      include: { attempts: { orderBy: { createdAt: "asc" } } }
    });
  } catch (error) {
    logger.warn({ error, campaignRunId: id }, "callcenter audit: getCampaignRunWithItems fallo");
    return null;
  }
}

/** Lista de runs recientes con contadores por estado de dashboard, para el panel. */
export async function listCampaignRuns(limit = 50) {
  try {
    const runs = await prisma.campaignRun.findMany({
      orderBy: { createdAt: "desc" },
      take: limit,
      include: { attempts: { select: { dialResult: true, transferred: true } } }
    });
    return runs.map((run) => {
      const counts: Record<string, number> = {};
      for (const attempt of run.attempts) {
        const status = mapDialResultToDashboardStatus(attempt);
        counts[status] = (counts[status] ?? 0) + 1;
      }
      return {
        id: run.id,
        name: run.name ?? undefined,
        mode: run.mode,
        operatorNumber: run.operatorNumber ?? undefined,
        requestedBy: run.requestedBy ?? undefined,
        status: run.status,
        createdAt: run.createdAt,
        updatedAt: run.updatedAt,
        total: run.attempts.length,
        counts
      };
    });
  } catch (error) {
    logger.warn({ error }, "callcenter audit: listCampaignRuns fallo");
    return [];
  }
}

/** Intentos detallados (tabla de auditoria) filtrando por run. */
export async function listCallAttempts(input: { campaignRunId?: string; limit?: number }) {
  try {
    return await prisma.callAttempt.findMany({
      where: input.campaignRunId ? { campaignRunId: input.campaignRunId } : undefined,
      orderBy: { createdAt: "desc" },
      take: input.limit ?? 100
    });
  } catch (error) {
    logger.warn({ error }, "callcenter audit: listCallAttempts fallo");
    return [];
  }
}
