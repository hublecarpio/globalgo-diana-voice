import fs from "node:fs";
import os from "node:os";
import path from "node:path";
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
import { SessionRecorder, buildWavHeader } from "../../src/modules/voice/voice-recording.js";
import {
  SPEECH_LIKELY_WINDOW_MS,
  classifyOpenAIError,
  gateEmissionHasSignal,
  resolveGateMode,
  speechLikelyWithin
} from "../../src/modules/voice/realtime-session.js";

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

describe("gate en modo signal (helpers puros)", () => {
  it("VOICE_AUDIO_GATE_ENABLED=false equivale a modo off", () => {
    expect(resolveGateMode(false, "signal")).toBe("off");
    expect(resolveGateMode(false, "feed")).toBe("off");
    expect(resolveGateMode(true, "signal")).toBe("signal");
    expect(resolveGateMode(true, "feed")).toBe("feed");
    expect(resolveGateMode(true, "off")).toBe("off");
  });

  it("detecta voz confirmada solo cuando el gate emite frames con senal", () => {
    expect(gateEmissionHasSignal([])).toBe(false);
    expect(gateEmissionHasSignal([Buffer.alloc(SLIN_FRAME_BYTES)])).toBe(false); // silencio sintetico
    expect(gateEmissionHasSignal([Buffer.alloc(SLIN_FRAME_BYTES), loudFrame()])).toBe(true);
  });

  it("la emision del gate al confirmar habla cuenta como senal (frames originales recuperados)", () => {
    const gate = new AudioNoiseGate(GATE_OPTIONS);
    expect(gateEmissionHasSignal(gate.process(loudFrame()))).toBe(false); // retenido, aun sin confirmar
    expect(gateEmissionHasSignal(gate.process(loudFrame()))).toBe(true); // confirmado: pending + actual
  });

  it("speechLikely respeta la ventana de ~500ms y arranca en false", () => {
    const now = 100_000;
    expect(speechLikelyWithin(0, now)).toBe(false); // sin voz confirmada jamas
    expect(speechLikelyWithin(now - 100, now)).toBe(true);
    expect(speechLikelyWithin(now - SPEECH_LIKELY_WINDOW_MS, now)).toBe(true);
    expect(speechLikelyWithin(now - SPEECH_LIKELY_WINDOW_MS - 1, now)).toBe(false);
  });
});

describe("SessionRecorder (grabacion dual WAV)", () => {
  function makeTempDir() {
    return fs.mkdtempSync(path.join(os.tmpdir(), "diana-rec-"));
  }

  function readWav(filePath: string) {
    const raw = fs.readFileSync(filePath);
    return {
      raw,
      riffTag: raw.toString("ascii", 0, 4),
      riffSize: raw.readUInt32LE(4),
      waveTag: raw.toString("ascii", 8, 12),
      audioFormat: raw.readUInt16LE(20),
      channels: raw.readUInt16LE(22),
      sampleRate: raw.readUInt32LE(24),
      byteRate: raw.readUInt32LE(28),
      bitsPerSample: raw.readUInt16LE(34),
      dataTag: raw.toString("ascii", 36, 40),
      dataSize: raw.readUInt32LE(40)
    };
  }

  it("la cabecera placeholder es un WAV PCM16 mono 8k valido", () => {
    const header = buildWavHeader(0);
    expect(header.length).toBe(44);
    expect(header.toString("ascii", 0, 4)).toBe("RIFF");
    expect(header.readUInt32LE(4)).toBe(36);
    expect(header.readUInt32LE(24)).toBe(8000);
    expect(header.readUInt32LE(40)).toBe(0);
  });

  it("escribe los tres WAV y corrige RIFF/data con los tamanos reales al cerrar", async () => {
    const baseDir = makeTempDir();
    const now = () => new Date("2026-07-20T15:00:00.000Z");
    const recorder = new SessionRecorder("sesion-test", { enabled: true, baseDir, now });

    const rawFrames = 5;
    const outFrames = 3;
    for (let index = 0; index < rawFrames; index += 1) {
      const frame = Buffer.alloc(SLIN_FRAME_BYTES, index + 1);
      recorder.writeInboundRaw(frame);
      recorder.writeInboundFed(frame);
    }
    for (let index = 0; index < outFrames; index += 1) recorder.writeOutbound(Buffer.alloc(SLIN_FRAME_BYTES, 7));

    const result = await recorder.close();
    const dir = path.resolve(baseDir, "2026-07-20", "sesion-test");
    expect(result.files.sort()).toEqual([
      path.join(dir, "inbound-fed.wav"),
      path.join(dir, "inbound-raw.wav"),
      path.join(dir, "outbound.wav")
    ].sort());

    const inboundBytes = rawFrames * SLIN_FRAME_BYTES;
    const outboundBytes = outFrames * SLIN_FRAME_BYTES;
    expect(result.bytes).toBe(inboundBytes * 2 + outboundBytes + 3 * 44);

    for (const [file, dataBytes] of [
      ["inbound-raw.wav", inboundBytes],
      ["inbound-fed.wav", inboundBytes],
      ["outbound.wav", outboundBytes]
    ] as const) {
      const wav = readWav(path.join(dir, file));
      expect(wav.riffTag).toBe("RIFF");
      expect(wav.waveTag).toBe("WAVE");
      expect(wav.dataTag).toBe("data");
      expect(wav.audioFormat).toBe(1);
      expect(wav.channels).toBe(1);
      expect(wav.sampleRate).toBe(8000);
      expect(wav.byteRate).toBe(16_000);
      expect(wav.bitsPerSample).toBe(16);
      expect(wav.dataSize).toBe(dataBytes);
      expect(wav.riffSize).toBe(wav.raw.length - 8);
      expect(wav.raw.length).toBe(44 + dataBytes);
    }
    fs.rmSync(baseDir, { recursive: true, force: true });
  });

  it("no crea archivos para canales sin audio", async () => {
    const baseDir = makeTempDir();
    const recorder = new SessionRecorder("solo-inbound", { enabled: true, baseDir });
    recorder.writeInboundRaw(Buffer.alloc(SLIN_FRAME_BYTES, 3));
    recorder.writeInboundFed(Buffer.alloc(SLIN_FRAME_BYTES, 3));

    const result = await recorder.close();
    expect(result.files).toHaveLength(2);
    expect(result.files.some((file) => file.endsWith("outbound.wav"))).toBe(false);
    fs.rmSync(baseDir, { recursive: true, force: true });
  });

  it("es un no-op total cuando la grabacion esta deshabilitada", async () => {
    const baseDir = makeTempDir();
    const recorder = new SessionRecorder("apagado", { enabled: false, baseDir });
    recorder.writeInboundRaw(Buffer.alloc(SLIN_FRAME_BYTES, 9));
    recorder.writeInboundFed(Buffer.alloc(SLIN_FRAME_BYTES, 9));
    recorder.writeOutbound(Buffer.alloc(SLIN_FRAME_BYTES, 9));

    const result = await recorder.close();
    expect(result).toEqual({ files: [], bytes: 0 });
    expect(fs.readdirSync(baseDir)).toEqual([]); // ni siquiera crea el arbol de carpetas
    fs.rmSync(baseDir, { recursive: true, force: true });
  });

  it("ignora escrituras despues de close sin romper", async () => {
    const baseDir = makeTempDir();
    const recorder = new SessionRecorder("post-close", { enabled: true, baseDir });
    recorder.writeInboundRaw(Buffer.alloc(SLIN_FRAME_BYTES, 1));
    const first = await recorder.close();
    expect(first.files).toHaveLength(1);

    recorder.writeInboundRaw(Buffer.alloc(SLIN_FRAME_BYTES, 2)); // no debe lanzar ni escribir
    const again = await recorder.close();
    expect(again).toEqual({ files: [], bytes: 0 });

    const wavPath = first.files[0];
    expect(fs.readFileSync(wavPath).length).toBe(44 + SLIN_FRAME_BYTES);
    fs.rmSync(baseDir, { recursive: true, force: true });
  });
});

// Fase 2A: clasificacion del error del WS de OpenAI en un motivo estable, sin
// reintroducir el timer manual (el handshakeTimeout de ws emite "timed out").
describe("classifyOpenAIError (Fase 2A)", () => {
  it("handshake timeout -> openai_timeout (por mensaje de ws)", () => {
    expect(classifyOpenAIError(new Error("Opening handshake has timed out"))).toBe("openai_timeout");
  });
  it("ETIMEDOUT -> openai_timeout (por code)", () => {
    expect(classifyOpenAIError(Object.assign(new Error("connect ETIMEDOUT"), { code: "ETIMEDOUT" }))).toBe("openai_timeout");
  });
  it("ECONNREFUSED -> openai_connection_refused", () => {
    expect(classifyOpenAIError(Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" }))).toBe("openai_connection_refused");
  });
  it("ENOTFOUND -> openai_dns_error", () => {
    expect(classifyOpenAIError(Object.assign(new Error("getaddrinfo ENOTFOUND api.openai.com"), { code: "ENOTFOUND" }))).toBe("openai_dns_error");
  });
  it("EAI_AGAIN -> openai_dns_error", () => {
    expect(classifyOpenAIError(Object.assign(new Error("getaddrinfo EAI_AGAIN"), { code: "EAI_AGAIN" }))).toBe("openai_dns_error");
  });
  it("error generico -> openai_error", () => {
    expect(classifyOpenAIError(new Error("Unexpected server response: 500"))).toBe("openai_error");
  });
  it("tolera valores no-Error", () => {
    expect(classifyOpenAIError(undefined)).toBe("openai_error");
    expect(classifyOpenAIError("boom")).toBe("openai_error");
  });
});
