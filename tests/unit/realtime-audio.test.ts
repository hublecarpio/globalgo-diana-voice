import { describe, expect, it } from "vitest";
import {
  AudioNoiseGate,
  FRAME_DURATION_MS,
  SLIN_FRAME_BYTES,
  computeAudioEndMs,
  computeFramesDue,
  computePrebufferBytes,
  frameRms
} from "../../src/modules/voice/audio-processing.js";

const GATE_OPTIONS = {
  enabled: true,
  minRms: 260,
  noiseMultiplier: 1.8,
  speechStartFrames: 2,
  hangoverFrames: 2,
  lookaheadFrames: 3
};

function pcmFrame(sampleValue: number, bytes = SLIN_FRAME_BYTES) {
  const frame = Buffer.alloc(bytes);
  for (let offset = 0; offset + 1 < bytes; offset += 2) frame.writeInt16LE(sampleValue, offset);
  return frame;
}

const loudFrame = () => pcmFrame(8000);
const quietFrame = () => pcmFrame(40);

describe("AudioNoiseGate con lookahead", () => {
  it("passthrough directo cuando el gate esta deshabilitado", () => {
    const gate = new AudioNoiseGate({ ...GATE_OPTIONS, enabled: false });
    const frame = quietFrame();
    expect(gate.process(frame)).toEqual([frame]);
    expect(gate.stats().totalFrames).toBe(0);
  });

  it("recupera los frames ORIGINALES retenidos al confirmar habla", () => {
    const gate = new AudioNoiseGate(GATE_OPTIONS);
    const first = loudFrame();
    const second = loudFrame();

    // Primer frame candidato: retenido (aun no confirma habla).
    expect(gate.process(first)).toEqual([]);
    // Segundo candidato: confirma habla -> emite pending original + frame actual.
    const out = gate.process(second);
    expect(out).toHaveLength(2);
    expect(out[0]).toBe(first);
    expect(out[1]).toBe(second);
    expect(frameRms(out[0])).toBeGreaterThan(0); // original, no silencio

    const stats = gate.stats();
    expect(stats.recoveredFrames).toBe(1);
    expect(stats.gatedFrames).toBe(0);
    expect(stats.totalFrames).toBe(2);
  });

  it("emite silencio del mismo tamano cuando el pending supera el lookahead", () => {
    const gate = new AudioNoiseGate(GATE_OPTIONS);

    // Los primeros `lookaheadFrames` frames de silencio quedan retenidos.
    for (let index = 0; index < GATE_OPTIONS.lookaheadFrames; index += 1) {
      expect(gate.process(quietFrame())).toEqual([]);
    }
    // El siguiente desborda el FIFO: sale el mas antiguo como SILENCIO.
    const out = gate.process(quietFrame());
    expect(out).toHaveLength(1);
    expect(out[0].length).toBe(SLIN_FRAME_BYTES);
    expect(out[0].every((byte) => byte === 0)).toBe(true);

    const again = gate.process(quietFrame());
    expect(again).toHaveLength(1);
    expect(again[0].every((byte) => byte === 0)).toBe(true);

    expect(gate.stats().gatedFrames).toBe(2);
    expect(gate.stats().recoveredFrames).toBe(0);
  });

  it("mantiene cadencia: frames no-habla emitidos como silencio tras llenar el lookahead", () => {
    const gate = new AudioNoiseGate(GATE_OPTIONS);
    let emitted = 0;
    const total = 50;
    for (let index = 0; index < total; index += 1) emitted += gate.process(quietFrame()).length;
    // Solo quedan retenidos los `lookaheadFrames` del FIFO.
    expect(emitted).toBe(total - GATE_OPTIONS.lookaheadFrames);
  });

  it("durante el hangover los frames salen originales y el pending se vacia", () => {
    const gate = new AudioNoiseGate(GATE_OPTIONS);
    gate.process(loudFrame());
    gate.process(loudFrame()); // confirma habla, hangover = 2

    const quiet = quietFrame();
    const out = gate.process(quiet); // hangover activo -> original
    expect(out).toEqual([quiet]);
    const secondQuiet = quietFrame();
    const out2 = gate.process(secondQuiet); // hangover restante
    expect(out2).toHaveLength(1);
    expect(out2[0]).toBe(secondQuiet); // frame original, contenido intacto
    // Agotado el hangover, vuelve a retener.
    expect(gate.process(quietFrame())).toEqual([]);
  });
});

describe("computeAudioEndMs (conversation.item.truncate)", () => {
  it("convierte bytes reproducidos del item en ms (320 bytes = 20ms)", () => {
    // 10 frames escritos desde el inicio del item -> 200ms.
    expect(computeAudioEndMs(3200, 0)).toBe(200);
    // El item empezo con 1600 bytes ya encolados de items previos.
    expect(computeAudioEndMs(3200, 1600)).toBe(100);
  });

  it("nunca es negativo aunque no se haya escrito nada del item", () => {
    expect(computeAudioEndMs(1000, 5000)).toBe(0);
    expect(computeAudioEndMs(0, 0)).toBe(0);
  });

  it("redondea fracciones de frame", () => {
    expect(computeAudioEndMs(480, 0)).toBe(30); // frame y medio
    expect(computeAudioEndMs(330, 0)).toBe(21);
  });
});

describe("computePrebufferBytes", () => {
  it("convierte ms de prebuffer a bytes en multiplos de frame", () => {
    expect(computePrebufferBytes(120)).toBe((120 / FRAME_DURATION_MS) * SLIN_FRAME_BYTES); // 1920
    expect(computePrebufferBytes(20)).toBe(SLIN_FRAME_BYTES);
  });

  it("redondea hacia arriba al frame siguiente", () => {
    expect(computePrebufferBytes(50)).toBe(3 * SLIN_FRAME_BYTES);
  });

  it("devuelve 0 con prebuffer no positivo o invalido", () => {
    expect(computePrebufferBytes(0)).toBe(0);
    expect(computePrebufferBytes(-10)).toBe(0);
    expect(computePrebufferBytes(Number.NaN)).toBe(0);
  });
});

describe("computeFramesDue (reloj absoluto de reproduccion)", () => {
  it("calcula frames adeudados desde el arranque del reloj", () => {
    const start = 10_000;
    expect(computeFramesDue(start, start)).toBe(0);
    expect(computeFramesDue(start, start + 19)).toBe(0);
    expect(computeFramesDue(start, start + 20)).toBe(1);
    expect(computeFramesDue(start, start + 85)).toBe(4);
    expect(computeFramesDue(start, start + 1000)).toBe(50);
  });

  it("no devuelve valores negativos si el reloj aun no avanza", () => {
    expect(computeFramesDue(10_000, 9_000)).toBe(0);
  });
});
