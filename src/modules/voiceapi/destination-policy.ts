// Lista blanca de destinos de la Voice API (/v1) + kill-switch de marcado.
//
// Logica PURA: sin BD, sin red y sin leer env por si misma (todo entra por
// parametro) para que las decisiones sean deterministas y testeables. El parseo
// de la lista vive aqui y no en env.ts, igual que parseCallerIdPool
// (asterisk/caller-id.ts) o parseRetryDelaysSeconds (voice/outbound-retry.policy.ts).
import { normalizeOutboundPhoneNumber } from "../asterisk/ami.client.js";

export type DestinationDecision = { allowed: true } | { allowed: false; reason: string; code: string };

/** Parsea la lista blanca por comas a numeros NORMALIZADOS y sin duplicados. */
export function parseAllowedDestinations(raw?: string | null): string[] {
  const normalizados = (raw ?? "")
    .split(",")
    .map((item) => normalizeOutboundPhoneNumber(item.trim()))
    .filter(Boolean);
  return [...new Set(normalizados)];
}

/**
 * Decide si /v1 puede marcar a dialNumber (que YA viene normalizado por el
 * llamador). No escribe nada ni tiene efectos secundarios.
 */
export function evaluateApiDestination(
  dialNumber: string,
  options: { dialingEnabled: boolean; allowedRaw?: string | null }
): DestinationDecision {
  if (!options.dialingEnabled) {
    return { allowed: false, code: "dialing_disabled", reason: "marcado saliente deshabilitado para la Voice API" };
  }
  const raw = (options.allowedRaw ?? "").trim();
  if (raw === "") return { allowed: true }; // lista vacia = sin restriccion
  const allowed = parseAllowedDestinations(raw);
  // Fail-closed ante typo: hay lista configurada pero ninguna entrada valida.
  if (allowed.length === 0) {
    return { allowed: false, code: "allowlist_invalid", reason: "lista blanca configurada pero sin destinos validos" };
  }
  if (!allowed.includes(dialNumber)) {
    return {
      allowed: false,
      code: "destination_not_allowed",
      reason: `destino ${dialNumber} no esta en la lista blanca de la Voice API`
    };
  }
  return { allowed: true };
}
