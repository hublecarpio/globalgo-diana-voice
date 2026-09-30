import { afterEach, describe, expect, it, vi } from "vitest";

// Parseo de las variables de concurrencia. env.ts valida con zod AL IMPORTAR,
// asi que cada caso fija process.env y reimporta el modulo con el registro
// limpio. Sin BD ni red.

const CLAVES = ["CALLCENTER_MAX_CONCURRENT", "VOICE_MAX_CONCURRENT_SESSIONS", "VOICE_CONCURRENCY_STALE_MS"] as const;
const ORIGINAL = Object.fromEntries(CLAVES.map((k) => [k, process.env[k]]));

async function cargarEnv(valores: Partial<Record<(typeof CLAVES)[number], string>>) {
  for (const clave of CLAVES) delete process.env[clave];
  for (const [clave, valor] of Object.entries(valores)) process.env[clave] = valor;
  vi.resetModules();
  const mod = await import("../../src/config/env.js");
  return mod.env;
}

afterEach(() => {
  for (const clave of CLAVES) {
    if (ORIGINAL[clave] === undefined) delete process.env[clave];
    else process.env[clave] = ORIGINAL[clave] as string;
  }
  vi.resetModules();
});

describe("env: concurrencia de voz", () => {
  it("CALLCENTER_MAX_CONCURRENT admite hasta 64 (antes el tope era 20)", async () => {
    expect((await cargarEnv({ CALLCENTER_MAX_CONCURRENT: "40" })).CALLCENTER_MAX_CONCURRENT).toBe(40);
    await expect(cargarEnv({ CALLCENTER_MAX_CONCURRENT: "65" })).rejects.toThrow();
    await expect(cargarEnv({ CALLCENTER_MAX_CONCURRENT: "0" })).rejects.toThrow();
  });

  it("VOICE_MAX_CONCURRENT_SESSIONS: 0 es el default (limite apagado) y no admite negativos", async () => {
    const env = await cargarEnv({});
    expect(env.VOICE_MAX_CONCURRENT_SESSIONS).toBe(0);
    expect(env.VOICE_CONCURRENCY_STALE_MS).toBe(900_000);
    expect((await cargarEnv({ VOICE_MAX_CONCURRENT_SESSIONS: "12" })).VOICE_MAX_CONCURRENT_SESSIONS).toBe(12);
    await expect(cargarEnv({ VOICE_MAX_CONCURRENT_SESSIONS: "-1" })).rejects.toThrow();
  });
});
