import { describe, expect, it } from "vitest";

import { splitSpeakableChunks } from "../../src/modules/voice/elevenlabs.service.js";

/**
 * Simula el consumo incremental de deltas de texto tal como lo hace
 * realtime-session (buffer + volcado por frases). Verifica la propiedad que
 * importa para la latencia: que la PRIMERA frase se pueda hablar mucho antes de
 * que el modelo termine todo el parrafo, y que no se pierda ni se reordene nada.
 */
function simularTurno(deltas: string[]): { emitidas: string[]; restante: string } {
  let buffer = "";
  const emitidas: string[] = [];
  for (const d of deltas) {
    buffer += d;
    // Mismo umbral adaptativo que usa realtime-session: bajo hasta que suena la
    // primera frase del turno, mas alto despues.
    const minChars = emitidas.length === 0 ? 25 : 60;
    const [listas, resto] = splitSpeakableChunks(buffer, minChars);
    buffer = resto;
    emitidas.push(...listas);
  }
  return { emitidas, restante: buffer.trim() };
}

describe("flujo de TTS por frases sobre deltas del modelo", () => {
  const DELTAS = [
    "Hola, soy Gonzalo ", "de Financiera Global Go. ",
    "Te llamo por tu solicitud de la moto. ",
    "¿Tienes un minuto"
  ];

  it("la primera frase se emite ANTES de recibir el ultimo delta (eso baja el TTFB)", () => {
    // Tras 2 deltas ya hay frase cerrada; el modelo aun no termino.
    const parcial = simularTurno(DELTAS.slice(0, 2));
    expect(parcial.emitidas).toHaveLength(1);
    expect(parcial.emitidas[0]).toBe("Hola, soy Gonzalo de Financiera Global Go.");
  });

  it("el turno completo conserva orden y no pierde texto", () => {
    const { emitidas, restante } = simularTurno(DELTAS);
    expect(emitidas[0]).toBe("Hola, soy Gonzalo de Financiera Global Go.");
    // Lo que no cierra frase (o no llega al umbral) queda pendiente: lo habla el
    // handler de .done al cerrar el turno.
    expect(restante.endsWith("¿Tienes un minuto")).toBe(true);
    // Invariante clave: nada se duplica ni se pierde ni se reordena.
    expect((emitidas.join(" ") + " " + restante).replace(/\s+/g, " ").trim())
      .toBe(DELTAS.join("").replace(/\s+/g, " ").trim());
  });

  it("un turno corto no emite nada por frases: lo cubre el cierre del turno", () => {
    const { emitidas, restante } = simularTurno(["Claro, ", "dime."]);
    expect(emitidas).toEqual([]);
    expect(restante).toBe("Claro, dime.");
  });
});
