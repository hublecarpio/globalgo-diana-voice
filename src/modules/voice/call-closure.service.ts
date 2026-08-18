// Fase 3 — cierre IA↔CRM: al terminar una llamada de DIANA, el desenlace de
// negocio vuelve al CRM. Antes: callResult quedaba NULL en llamadas exitosas,
// collectionStatus jamas cambiaba, lastCallAt no se actualizaba y el "resumen"
// era la ultima frase de despedida.
//
// Todo es best-effort: el cierre jamas rompe finishVoiceSession.
import { prisma } from "../../config/database.js";
import { env } from "../../config/env.js";
import { logger } from "../../config/logger.js";
import { recordStatusChanges } from "../customers/customer-history.service.js";

export type TurnLike = { speaker: string; inputText?: string | null; outputText?: string | null };

type CallLike = {
  id: string;
  callResult?: string | null;
  promiseId?: string | null;
  livePaymentDone?: boolean | null;
  transferredToHuman?: boolean | null;
  doNotCallRequested?: boolean | null;
  identityValidationStatus?: string | null;
};

/** Turnos donde hablo el cliente (evidencia de contacto real). */
export function countCustomerTurns(turns: TurnLike[]): number {
  return turns.filter((t) => t.speaker?.toUpperCase() !== "DIANA" && (t.inputText ?? "").trim().length > 0).length;
}

/**
 * Deriva el resultado de negocio de la llamada a partir de lo que las tools ya
 * escribieron en Call. Prioridad: compromisos duros > escalaciones > contacto.
 * Devuelve null si no hay nada que escribir (p.ej. nadie contesto y otro camino
 * ya registro TECHNICAL_ERROR / NO_ANSWER).
 */
export function deriveBusinessResult(call: CallLike, customerTurns: number): string | null {
  if (call.doNotCallRequested) return "DO_NOT_CALL";
  if (call.promiseId) return "PROMISE_OBTAINED";
  if (call.livePaymentDone) return "PAYMENT_CLAIMED";
  if (call.transferredToHuman) return "ESCALATED_HUMAN";
  if (customerTurns === 0) return null; // sin contacto: lo maneja el camino de fallo/reintento
  if (call.identityValidationStatus === "VALIDATED") return "CONTACTED_NO_COMMITMENT";
  return "CONTACTED_NOT_VALIDATED";
}

// Resultados "fuertes" que pueden pisar un callResult previo mas debil.
const STRONG_RESULTS = new Set(["DO_NOT_CALL", "PROMISE_OBTAINED", "PAYMENT_CLAIMED", "ESCALATED_HUMAN"]);

/** Decide el callResult final sin degradar uno ya escrito. */
export function resolveCallResult(existing: string | null | undefined, derived: string | null): string | null {
  if (!derived) return null;
  if (!existing) return derived;
  if (STRONG_RESULTS.has(derived) && !STRONG_RESULTS.has(existing)) return derived;
  return null; // el existente se queda
}

/** Mapea el desenlace al estado de cobranza del cliente (null = no tocar). */
export function mapCollectionStatus(result: string): string | null {
  switch (result) {
    case "PROMISE_OBTAINED": return "PROMESA";
    case "PAYMENT_CLAIMED": return "PAGO_REPORTADO";
    case "DO_NOT_CALL": return "NO_LLAMAR";
    case "ESCALATED_HUMAN": return "DERIVADO_HUMANO";
    default: return null;
  }
}

/**
 * Resumen automatico de la llamada con el LLM (2-3 frases, orientado a gestion).
 * Devuelve null si no hay API key, pocos turnos o falla/timeout (best-effort).
 */
export async function summarizeTranscript(turns: TurnLike[]): Promise<string | null> {
  if (!env.OPENAI_API_KEY) return null;
  const lines = turns
    .map((t) => {
      const text = (t.speaker?.toUpperCase() === "DIANA" ? t.outputText : t.inputText)?.trim();
      return text ? `${t.speaker}: ${text}` : null;
    })
    .filter(Boolean) as string[];
  if (lines.length < 3) return null; // demasiado corto para resumir
  const transcript = lines.slice(-60).join("\n").slice(0, 8000);

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), env.OPENAI_LLM_TIMEOUT_MS);
  try {
    const response = await fetch("https://api.openai.com/v1/chat/completions", {
      method: "POST",
      headers: { authorization: `Bearer ${env.OPENAI_API_KEY}`, "content-type": "application/json" },
      body: JSON.stringify({
        model: env.OPENAI_LLM_MODEL,
        temperature: 0.2,
        max_tokens: 180,
        messages: [
          {
            role: "system",
            content:
              "Eres analista de cobranzas de Global Go. Resume la llamada en 2-3 frases en español: resultado, motivo de no pago si lo dio, compromiso (monto y fecha) si hubo, y siguiente paso. Sin saludos ni relleno."
          },
          { role: "user", content: transcript }
        ]
      }),
      signal: controller.signal
    });
    if (!response.ok) {
      logger.warn({ status: response.status }, "call-closure: resumen LLM fallo");
      return null;
    }
    const data: any = await response.json();
    const summary = data?.choices?.[0]?.message?.content?.trim();
    return summary || null;
  } catch (error) {
    if ((error as Error)?.name !== "AbortError") {
      logger.warn({ error: (error as Error)?.message }, "call-closure: error de red en resumen");
    }
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Cierra el bucle IA↔CRM para una sesion terminada: callResult de negocio,
 * collectionStatus + historial, lastCallAt y resumen IA. Nunca lanza.
 */
export async function closeCallBusinessOutcome(session: {
  id: string;
  customerId?: string | null;
  callId?: string | null;
  call?: CallLike | null;
  turns: TurnLike[];
}): Promise<void> {
  try {
    const customerTurns = countCustomerTurns(session.turns);

    // 1) Resumen IA (solo si hubo conversacion real).
    const summary = customerTurns > 0 ? await summarizeTranscript(session.turns) : null;
    if (summary) {
      await prisma.voiceSession.update({ where: { id: session.id }, data: { summary } }).catch(() => undefined);
      if (session.callId) {
        await prisma.call.update({ where: { id: session.callId }, data: { summary } }).catch(() => undefined);
      }
    }

    // 2) Desenlace de negocio en Call.
    const call = session.call;
    if (call && session.callId) {
      const derived = deriveBusinessResult(call, customerTurns);
      const finalResult = resolveCallResult(call.callResult, derived);
      if (finalResult) {
        await prisma.call.update({ where: { id: session.callId }, data: { callResult: finalResult } }).catch(() => undefined);
      }

      // 3) Estado de cobranza + lastCallAt en el cliente.
      if (session.customerId) {
        const effective = finalResult ?? call.callResult ?? derived;
        const nextStatus = effective ? mapCollectionStatus(effective) : null;
        const before = await prisma.customer.findUnique({
          where: { id: session.customerId },
          select: { collectionStatus: true }
        });
        const data: Record<string, unknown> = {};
        if (customerTurns > 0) data.lastCallAt = new Date();
        if (nextStatus && before && before.collectionStatus !== nextStatus) data.collectionStatus = nextStatus;
        if (Object.keys(data).length) {
          await prisma.customer.update({ where: { id: session.customerId }, data }).catch(() => undefined);
          if (data.collectionStatus) {
            await recordStatusChanges(
              session.customerId,
              { collectionStatus: before?.collectionStatus },
              { collectionStatus: nextStatus },
              null // autor: sistema (DIANA)
            );
          }
        }
      }
    }
  } catch (error) {
    logger.error({ error: (error as Error)?.message, sessionId: session.id }, "call-closure: fallo (no bloquea)");
  }
}
