import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

// Coherencia entre la capacidad RTP declarada en docker-stack.yml y el tope de
// concurrencia de la app. Sin docker, sin red: solo se lee el YAML como texto.
// Los puertos RTP se asignan en PARES (par = RTP, impar = RTCP), de ahi la
// formula. Ver docs/plan-concurrencia.md.

const STACK = fs.readFileSync(path.resolve(process.cwd(), "docker-stack.yml"), "utf8");

/** Flujos RTP simultaneos que caben en un rango de puertos. */
export function paresRtpDisponibles(start: number, end: number): number {
  return Math.floor((end - start + 1) / 2);
}

function rangoDeclarado(): { start: number; end: number } {
  const start = Number(/ASTERISK_RTP_START:\s*\$\{ASTERISK_RTP_START:-(\d+)\}/.exec(STACK)?.[1]);
  const end = Number(/ASTERISK_RTP_END:\s*\$\{ASTERISK_RTP_END:-(\d+)\}/.exec(STACK)?.[1]);
  return { start, end };
}

/** Puertos udp publicados en modo host (sintaxis larga). */
function puertosUdpHost(): number[] {
  const bloques = STACK.split(/-\s+target:\s*/).slice(1);
  const puertos: number[] = [];
  for (const bloque of bloques) {
    const published = Number(/published:\s*(\d+)/.exec(bloque)?.[1]);
    if (!Number.isFinite(published)) continue;
    if (!/protocol:\s*udp/.test(bloque)) continue;
    if (!/mode:\s*host/.test(bloque)) continue;
    puertos.push(published);
  }
  return puertos;
}

describe("capacidad RTP declarada", () => {
  it("paresRtpDisponibles: el rango de hoy da 5 flujos; 10000-10049 daria 25", () => {
    expect(paresRtpDisponibles(10000, 10010)).toBe(5); // techo actual documentado
    expect(paresRtpDisponibles(10000, 10049)).toBe(25);
    expect(paresRtpDisponibles(10000, 10023)).toBe(12);
  });

  it("todo el rango RTP declarado esta publicado en modo host, sin huecos ni duplicados", () => {
    const { start, end } = rangoDeclarado();
    expect(Number.isFinite(start) && Number.isFinite(end)).toBe(true);
    const publicados = puertosUdpHost().filter((p) => p >= start && p <= end);
    expect(new Set(publicados).size).toBe(publicados.length); // sin duplicados
    for (let puerto = start; puerto <= end; puerto++) {
      expect(publicados, `falta publicar el puerto ${puerto}/udp en modo host`).toContain(puerto);
    }
  });

  it("ningun puerto RTP en modo ingress (el SNAT del mesh rompe rtp_symmetric)", () => {
    const { start, end } = rangoDeclarado();
    // Sintaxis corta con rango (p.ej. "10000-10049:10000-10049/udp") = ingress.
    expect(STACK).not.toMatch(/-\s*"?\d{4,5}-\d{4,5}:\d{4,5}-\d{4,5}\/udp"?/);
    const enHost = new Set(puertosUdpHost());
    for (let puerto = start; puerto <= end; puerto++) expect(enHost.has(puerto)).toBe(true);
  });

  it("el AMI (5038) NO se publica", () => {
    expect(/published:\s*5038/.test(STACK)).toBe(false);
  });

  it("la concurrencia de la app cabe en los pares RTP disponibles", async () => {
    const { start, end } = rangoDeclarado();
    const pares = paresRtpDisponibles(start, end);
    const { env } = await import("../../src/config/env.js");
    // Este assert se pone en ROJO si alguien sube la concurrencia de la app sin
    // ampliar antes el rango RTP: ese olvido produce llamadas MUDAS, no errores.
    expect(env.CALLCENTER_MAX_CONCURRENT).toBeLessThanOrEqual(pares);
    if (env.VOICE_MAX_CONCURRENT_SESSIONS > 0) {
      expect(env.VOICE_MAX_CONCURRENT_SESSIONS).toBeLessThanOrEqual(pares);
    }
  });
});
