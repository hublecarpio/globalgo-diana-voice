import { describe, expect, it } from "vitest";

/**
 * Regresion del corte de despedida (voz custom en streaming).
 *
 * Tras end_call el modelo aun esta generando la despedida: el player esta vacio
 * (pendingMs=0) mientras ElevenLabs sintetiza. El drenaje debe seguir esperando
 * en ese hueco; si mira SOLO el player, cuelga antes de decir adios.
 *
 * Se replica aqui la condicion de hasPendingSpeech() sobre un doble ligero, para
 * fijar el contrato sin levantar una sesion realtime completa.
 */
type Estado = {
  pendingMs: number;
  externalTts: boolean;
  ttsStreaming: boolean;
  ttsChunkQueue: string[];
  ttsTextBuffer: string;
};

function hasPendingSpeech(s: Estado): boolean {
  if (s.pendingMs > 0) return true;
  if (!s.externalTts) return false;
  return s.ttsStreaming || s.ttsChunkQueue.length > 0 || s.ttsTextBuffer.trim().length > 0;
}

const base: Estado = { pendingMs: 0, externalTts: true, ttsStreaming: false, ttsChunkQueue: [], ttsTextBuffer: "" };

describe("drenaje de la despedida antes de colgar", () => {
  it("player vacio pero sintesis EN CURSO -> sigue esperando (era el bug)", () => {
    expect(hasPendingSpeech({ ...base, ttsStreaming: true })).toBe(true);
  });

  it("player vacio pero frases EN COLA -> sigue esperando", () => {
    expect(hasPendingSpeech({ ...base, ttsChunkQueue: ["Gracias, que tengas buen dia."] })).toBe(true);
  });

  it("player vacio pero texto sin cerrar frase -> sigue esperando", () => {
    expect(hasPendingSpeech({ ...base, ttsTextBuffer: "Gracias por tu tiempo" })).toBe(true);
  });

  it("audio ya sonando -> espera (conducta previa intacta)", () => {
    expect(hasPendingSpeech({ ...base, pendingMs: 400 })).toBe(true);
  });

  it("nada pendiente -> puede colgar", () => {
    expect(hasPendingSpeech(base)).toBe(false);
    expect(hasPendingSpeech({ ...base, ttsTextBuffer: "   " })).toBe(false);
  });

  it("voz nativa (sin TTS externo): solo cuenta el player, sin falsos positivos", () => {
    const nativo = { ...base, externalTts: false, ttsStreaming: true, ttsChunkQueue: ["x"] };
    expect(hasPendingSpeech(nativo)).toBe(false);
    expect(hasPendingSpeech({ ...nativo, pendingMs: 120 })).toBe(true);
  });
});
