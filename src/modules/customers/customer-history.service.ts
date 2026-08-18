// Fase 2 modelo de datos: historial de estado del cliente y sincronizacion de
// los compromisos desnormalizados (lastPromiseDate / nextPromiseDate).
//
// Ambas operaciones son best-effort: registran/sincronizan pero JAMAS rompen la
// operacion de negocio que las dispara (mismo criterio que la auditoria).
import { prisma } from "../../config/database.js";
import { logger } from "../../config/logger.js";

// Campos del cliente cuyo cambio de valor es una transicion de estado de negocio.
export const TRACKED_STATUS_FIELDS = ["collectionStatus", "contactStatus", "delinquencyStage", "doNotCall"] as const;

/**
 * Compara before/after y persiste una fila de CustomerStatusHistory por cada
 * campo de estado que cambio. Devuelve cuantas transiciones registro.
 */
export async function recordStatusChanges(
  customerId: string,
  before: Record<string, unknown>,
  after: Record<string, unknown>,
  changedBy?: string | null
): Promise<number> {
  const rows = TRACKED_STATUS_FIELDS.flatMap((field) => {
    const prev = before?.[field];
    const next = after?.[field];
    if (next === undefined || String(prev) === String(next)) return [];
    return [{
      customerId,
      field,
      oldValue: prev === undefined || prev === null ? null : String(prev),
      newValue: String(next),
      changedBy: changedBy ?? null
    }];
  });
  if (!rows.length) return 0;
  try {
    await prisma.customerStatusHistory.createMany({ data: rows });
  } catch (error) {
    logger.error({ error: (error as Error)?.message, customerId }, "status-history: fallo al registrar (no bloquea)");
  }
  return rows.length;
}

/**
 * Recalcula lastPromiseDate (ultima promesa registrada) y nextPromiseDate
 * (proxima promesa PENDIENTE) del cliente a partir de PaymentPromise.
 * Llamar tras crear/cumplir/romper una promesa.
 */
export async function syncCustomerPromiseDates(customerId: string): Promise<void> {
  try {
    const [last, next] = await Promise.all([
      prisma.paymentPromise.findFirst({ where: { customerId }, orderBy: { createdAt: "desc" }, select: { promisedDate: true } }),
      prisma.paymentPromise.findFirst({
        where: { customerId, status: "PENDIENTE" },
        orderBy: { promisedDate: "asc" },
        select: { promisedDate: true }
      })
    ]);
    await prisma.customer.update({
      where: { id: customerId },
      data: { lastPromiseDate: last?.promisedDate ?? null, nextPromiseDate: next?.promisedDate ?? null }
    });
  } catch (error) {
    logger.error({ error: (error as Error)?.message, customerId }, "promise-dates: fallo al sincronizar (no bloquea)");
  }
}
