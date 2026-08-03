// Fase 2B-2: ejecución gobernada por política de EFECTOS EXTERNOS (WhatsApp Meta,
// SMS gateway SIM7600, follow-ups). Combina el lock distribuido (exclusión mutua)
// con la política fail-open/fail-closed y el diferimiento durable (Outbox, Opción
// B). NO garantiza effectively-once del envío (los proveedores no tienen
// idempotencia; ver 2B-3 reconciliación); garantiza: exclusión, no-resend-a-ciegas
// y no-pérdida de intención en fail-closed.
import { env } from "../../config/env.js";
import { logger } from "../../config/logger.js";
import { acquireLock, releaseLock, type LockBackend } from "../../config/redis-lock.js";
import { createDeferredEffect, type DeferredEffectStore } from "../outbox/outbox.service.js";

/**
 * Estados del efecto externo (punto de no retorno):
 *  PENDING     -> aún no se llamó al adapter.
 *  DISPATCHING -> se está iniciando la llamada externa.
 *  ACCEPTED    -> el proveedor confirmó (2xx + id).
 *  UNKNOWN     -> timeout/crash tras despacho; NO sabemos si ocurrió (reconciliar).
 *  DEFERRED    -> no se envió; intención durable creada (fail-closed + Redis caído).
 *  SKIPPED     -> otro dueño del lock lo está haciendo (no duplicar).
 *  FAILED      -> falló ANTES de despachar (seguro reintentar arriba).
 */
export type ExternalEffectStatus = "ACCEPTED" | "SENT" | "UNKNOWN" | "DEFERRED" | "SKIPPED" | "FAILED";

export type ExternalEffectPolicy = "DEGRADE_SAFE" | "FAIL_CLOSED";

export type ExternalEffectOutcome = {
  status: ExternalEffectStatus;
  externalMessageId?: string | null;
  /** true si NO se ejecutó el efecto (DEFERRED/SKIPPED): el llamador no debe afirmar "enviado". */
  suppressed: boolean;
};

/** El adapter lanza esto SOLO cuando el fallo es ANTES de despachar (seguro reintentar). */
export class PreDispatchError extends Error {}

export type RunExternalEffectParams = {
  policy: ExternalEffectPolicy;
  lockKey: string;
  ttlMs: number;
  /** Clave durable de la intención diferida (idempotente en Outbox). */
  dedupeKey: string;
  deferEventType: string;
  deferPayload: Record<string, unknown>;
  /**
   * El envío real. Recibe un AbortSignal cancelable SOLO en la ventana previa al
   * despacho (punto 8): una vez que el request salió, abortar el cliente NO
   * garantiza que el proveedor no lo haya recibido. Devuelve el id del proveedor
   * (wamid / id del gateway) si lo hay. Lanza PreDispatchError si falló antes de
   * enviar; cualquier otro throw se trata como AMBIGUO (UNKNOWN).
   */
  dispatch: (signal: AbortSignal) => Promise<{ externalMessageId?: string | null }>;
};

export type RunExternalEffectDeps = {
  /** enforcement de locks; default = env. OFF => passthrough (conducta single-replica de hoy). */
  enabled?: boolean;
  backend?: LockBackend;
  deferStore?: DeferredEffectStore;
};

export async function runExternalEffect(
  params: RunExternalEffectParams,
  deps: RunExternalEffectDeps = {}
): Promise<ExternalEffectOutcome> {
  const enabled = deps.enabled ?? env.DISTRIBUTED_EXTERNAL_LOCKS_ENABLED;

  // PASSTHROUGH: enforcement apagado -> se despacha directo (idéntico a hoy).
  if (!enabled) {
    return dispatchOnce(params, /* enforced */ false);
  }

  const lock = await acquireLock(params.lockKey, params.ttlMs, deps.backend);

  if (!lock.ok && lock.reason === "held") {
    // Otro dueño vivo tiene el lock: NO duplicar el efecto externo.
    logger.info({ lockKey: params.lockKey }, "external-effect: lock ocupado por otro dueño; se omite (SKIPPED)");
    return { status: "SKIPPED", suppressed: true };
  }

  if (!lock.ok && lock.reason === "unavailable") {
    // Redis caído: aplicar política.
    if (params.policy === "DEGRADE_SAFE") {
      logger.warn({ lockKey: params.lockKey }, "external-effect: Redis no disponible; DEGRADE_SAFE ejecuta");
      return dispatchOnce(params, false);
    }
    // FAIL_CLOSED: NO enviar; crear intención durable idempotente.
    const { created } = await createDeferredEffect(
      { eventType: params.deferEventType, dedupeKey: params.dedupeKey, payload: params.deferPayload },
      deps.deferStore
    );
    logger.warn({ lockKey: params.lockKey, dedupeKey: params.dedupeKey, created },
      "external-effect: Redis no disponible; FAIL_CLOSED difiere (intención durable PENDING)");
    return { status: "DEFERRED", suppressed: true };
  }

  // Lock adquirido: despachar con exclusión y liberar al final.
  const token = (lock as { ok: true; token: string }).token;
  try {
    return await dispatchOnce(params, true);
  } finally {
    await releaseLock(params.lockKey, token, deps.backend);
  }
}

/** Despacha el efecto y clasifica el resultado según el punto de no retorno. */
async function dispatchOnce(params: RunExternalEffectParams, enforced: boolean): Promise<ExternalEffectOutcome> {
  const controller = new AbortController();
  try {
    const result = await params.dispatch(controller.signal);
    return { status: enforced ? "ACCEPTED" : "SENT", externalMessageId: result.externalMessageId ?? null, suppressed: false };
  } catch (error) {
    if (error instanceof PreDispatchError) {
      // Falló antes de despachar: no se envió nada -> seguro reintentar arriba.
      logger.warn({ error: error.message, lockKey: params.lockKey }, "external-effect: fallo PRE-despacho (FAILED, reintentable)");
      return { status: "FAILED", suppressed: true };
    }
    // Ambiguo (timeout / error tras despacho): el proveedor PUDO procesarlo.
    // NO reintentar a ciegas -> UNKNOWN / NEEDS_RECONCILIATION (2B-3).
    logger.error({ error: (error as Error)?.message, lockKey: params.lockKey },
      "external-effect: resultado AMBIGUO tras despacho (UNKNOWN); requiere reconciliación (2B-3)");
    return { status: "UNKNOWN", suppressed: false };
  }
}
