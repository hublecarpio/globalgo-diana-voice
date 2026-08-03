import { prisma } from "../../config/database.js";
import type { Prisma } from "@prisma/client";
import { logger } from "../../config/logger.js";

export async function publishOutboxEvent(eventType: string, payload: Record<string, unknown>) {
  return prisma.outboxEvent.create({
    data: { eventType, payload: payload as Prisma.InputJsonValue, status: "PENDING", retries: 0 }
  });
}

// Fase 2B-2 (Opcion B): intencion durable e idempotente de un efecto externo
// diferido (fail-closed + Redis caido). NO envia nada; deja una fila PENDING que
// el drainer de 2B-3 procesara. La unicidad de dedupeKey la hace idempotente: un
// doble-defer con la misma clave NO crea dos intenciones.

export type DeferredEffectInput = {
  eventType: string;
  dedupeKey: string;
  payload: Record<string, unknown>;
};

/** Puerto inyectable (permite un fake en memoria para tests, como en tool-idempotency). */
export interface DeferredEffectStore {
  /** Inserta la intencion PENDING si no existe; devuelve true si CREÓ, false si ya existia. */
  create(input: DeferredEffectInput): Promise<boolean>;
}

/** Store de produccion: INSERT idempotente (create + captura de conflicto P2002). */
export const prismaDeferredEffectStore: DeferredEffectStore = {
  async create({ eventType, dedupeKey, payload }) {
    try {
      await prisma.outboxEvent.create({
        data: { eventType, dedupeKey, payload: payload as Prisma.InputJsonValue, status: "PENDING", retries: 0 }
      });
      return true;
    } catch (error: any) {
      if (error?.code === "P2002") {
        logger.debug({ dedupeKey, eventType }, "outbox: intencion diferida ya existente; no se duplica");
        return false; // ya habia una intencion con esa dedupeKey (idempotente)
      }
      throw error;
    }
  }
};

/**
 * Crea (idempotentemente) la intencion durable de un efecto externo diferido.
 * Devuelve `created` para distinguir la primera vez de un re-defer.
 */
export async function createDeferredEffect(
  input: DeferredEffectInput,
  store: DeferredEffectStore = prismaDeferredEffectStore
): Promise<{ created: boolean }> {
  const created = await store.create(input);
  return { created };
}
