// Fase 2B-3: adapter del gateway SMS propio SIM7600 (proveedor principal).
// Contrato real (API_DOCS): POST /sms {to,text} -> 202 {id,status:"queued",...};
// GET /sms/:id -> {id,status,...}. El gateway NO acepta idempotency key y NO
// deduplica: guardamos su `id` como externalMessageId y reconciliamos por estado.
// URL y key SOLO desde .env; jamas hardcodeadas ni logueadas.
import { env } from "../../config/env.js";
import { logger } from "../../config/logger.js";
import { PreDispatchError } from "../voice/external-effect.js";

export type Sim7600SendInput = { to: string; text: string };
export type Sim7600SendResult = { externalMessageId: string; status: string; parts?: number };

/** Estados del gateway -> estados internos del efecto externo. */
export type Sim7600Status = "queued" | "sending" | "sent" | "failed" | "received" | "unknown";

function normalizePeruE164(phone: string): string {
  const digits = phone.replace(/\D/g, "");
  if (/^51\d{9}$/.test(digits)) return `+${digits}`;
  if (/^9\d{8}$/.test(digits)) return `+51${digits}`;
  return phone.startsWith("+") ? phone : `+${digits}`;
}

function baseUrlOrThrow(): string {
  const url = env.SIM7600_BASE_URL?.trim();
  const key = env.SIM7600_API_KEY?.trim();
  // Config faltante = falla ANTES de despachar -> reintentable, no ambiguo.
  if (!url || !key) throw new PreDispatchError("SMS_MODE=sim7600 requiere SIM7600_BASE_URL y SIM7600_API_KEY");
  return url.replace(/\/+$/, "");
}

/**
 * Envia un SMS por el gateway. Devuelve el `id` del gateway como externalMessageId.
 * Distingue fallo PRE-despacho (PreDispatchError, seguro reintentar) de fallo
 * AMBIGUO tras despacho (throw genErico -> el llamador lo trata como UNKNOWN).
 * El request es cancelable via AbortSignal SOLO antes de completarse.
 */
export async function sim7600Send(input: Sim7600SendInput, signal?: AbortSignal): Promise<Sim7600SendResult> {
  const base = baseUrlOrThrow();
  const to = normalizePeruE164(input.to);

  const controller = new AbortController();
  const onAbort = () => controller.abort();
  if (signal) signal.addEventListener("abort", onAbort, { once: true });
  const timer = setTimeout(() => controller.abort(), env.SIM7600_TIMEOUT_MS);
  timer.unref?.();

  let response: Response;
  try {
    response = await fetch(`${base}/sms`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-api-key": env.SIM7600_API_KEY! },
      body: JSON.stringify({ to, text: input.text }),
      signal: controller.signal
    });
  } catch (error) {
    // Timeout/abort/red: el gateway PUDO recibir el POST -> AMBIGUO (no PreDispatch).
    throw new Error(`SIM7600 request fallo/timeout: ${(error as Error).message}`);
  } finally {
    clearTimeout(timer);
    if (signal) signal.removeEventListener("abort", onAbort);
  }

  const payload = (await response.json().catch(() => ({}))) as { id?: number | string; status?: string; message?: string };
  if (!response.ok) {
    // 4xx de validacion (p.ej. no-Peru) = pre-envio real; 5xx = ambiguo.
    if (response.status >= 400 && response.status < 500) {
      throw new PreDispatchError(payload.message ?? `SIM7600 rechazo el SMS (HTTP ${response.status})`);
    }
    throw new Error(payload.message ?? `SIM7600 fallo con HTTP ${response.status}`);
  }
  if (payload.id === undefined || payload.id === null) {
    // Respuesta 2xx sin id: aceptado pero no sabemos el id -> ambiguo para reconciliar.
    throw new Error("SIM7600 respondio 2xx sin id");
  }
  return { externalMessageId: String(payload.id), status: String(payload.status ?? "queued"), parts: (payload as any).parts };
}

/** Consulta el estado de un mensaje (reconciliacion). null si no se puede determinar. */
export async function sim7600GetStatus(externalMessageId: string): Promise<Sim7600Status | null> {
  let base: string;
  try {
    base = baseUrlOrThrow();
  } catch {
    return null;
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), env.SIM7600_TIMEOUT_MS);
  timer.unref?.();
  try {
    const response = await fetch(`${base}/sms/${encodeURIComponent(externalMessageId)}`, {
      headers: { "x-api-key": env.SIM7600_API_KEY! },
      signal: controller.signal
    });
    if (!response.ok) return null;
    const row = (await response.json().catch(() => ({}))) as { status?: string };
    const s = String(row.status ?? "").toLowerCase();
    if (s === "queued" || s === "sending" || s === "sent" || s === "failed" || s === "received") return s;
    return "unknown";
  } catch (error) {
    logger.warn({ error: (error as Error).message, externalMessageId }, "sim7600: fallo consulta de estado (reconciliacion)");
    return null;
  } finally {
    clearTimeout(timer);
  }
}
