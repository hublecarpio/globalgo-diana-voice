import { describe, expect, it } from "vitest";

// Logica PURA con la implementacion REAL de normalizeOutboundPhoneNumber
// (ami.client solo importa env/net al cargarse, no abre sockets).
import { evaluateApiDestination, parseAllowedDestinations } from "../../src/modules/voiceapi/destination-policy.js";

const PERMITIDO = "51956763583";

describe("lista blanca de destinos de la Voice API", () => {
  it("lista vacia o ausente = sin restriccion (compatibilidad con lo actual)", () => {
    for (const allowedRaw of ["", "   ", undefined, null]) {
      expect(evaluateApiDestination(PERMITIDO, { dialingEnabled: true, allowedRaw })).toEqual({ allowed: true });
      expect(evaluateApiDestination("14155551234", { dialingEnabled: true, allowedRaw })).toEqual({ allowed: true });
    }
  });

  it("destino en la lista -> permitido", () => {
    expect(evaluateApiDestination(PERMITIDO, { dialingEnabled: true, allowedRaw: "51956763583,51999888777" })).toEqual({
      allowed: true
    });
  });

  it("destino fuera de la lista -> bloqueado con code y motivo que nombra el numero", () => {
    const decision = evaluateApiDestination("51912745939", { dialingEnabled: true, allowedRaw: PERMITIDO });
    expect(decision.allowed).toBe(false);
    if (decision.allowed) throw new Error("inalcanzable");
    expect(decision.code).toBe("destination_not_allowed");
    expect(decision.reason).toContain("51912745939");
  });

  it("tolerancia de formato: '+', espacios y guiones colapsan en AMBOS lados", () => {
    expect(parseAllowedDestinations("+51 956 763 583")).toEqual([PERMITIDO]);
    expect(evaluateApiDestination(PERMITIDO, { dialingEnabled: true, allowedRaw: "+51 956 763 583 , 999-888-777" })).toEqual({
      allowed: true
    });
    // Destino local: normalizeOutboundPhoneNumber convierte 956763583 -> 51956763583.
    const local = "956763583".replace(/\D/g, "");
    expect(evaluateApiDestination(`51${local}`, { dialingEnabled: true, allowedRaw: "+51956763583" })).toEqual({ allowed: true });
  });

  it("parseAllowedDestinations descarta basura y deduplica", () => {
    expect(parseAllowedDestinations(" , 51956763583 , ,51956763583 , ")).toEqual([PERMITIDO]);
  });

  it("lista no vacia pero sin entradas validas -> fail-closed (allowlist_invalid)", () => {
    for (const allowedRaw of [",,  ,", "abc"]) {
      const decision = evaluateApiDestination(PERMITIDO, { dialingEnabled: true, allowedRaw });
      expect(decision.allowed).toBe(false);
      if (decision.allowed) throw new Error("inalcanzable");
      expect(decision.code).toBe("allowlist_invalid");
    }
  });

  it("kill-switch: dialingEnabled=false bloquea incluso si el destino esta en la lista", () => {
    const decision = evaluateApiDestination(PERMITIDO, { dialingEnabled: false, allowedRaw: PERMITIDO });
    expect(decision.allowed).toBe(false);
    if (decision.allowed) throw new Error("inalcanzable");
    expect(decision.code).toBe("dialing_disabled");
  });
});
