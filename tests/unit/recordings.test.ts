import { afterEach, beforeEach, describe, expect, it } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  PREFERRED_RECORDING_ORDER,
  RECORDING_KINDS,
  hasSessionRecording,
  listSessionRecordings,
  pickSessionRecording,
  readRecording,
  toMp3
} from "../../src/modules/voice/recordings.service.js";

const SESSION_ID = "11111111-2222-3333-4444-555555555555";

/** WAV PCM16 mono 8kHz minimo con unas muestras, valido para ffmpeg. */
function tinyWav(samples = 800): Buffer {
  const dataBytes = samples * 2;
  const header = Buffer.alloc(44);
  header.write("RIFF", 0, "ascii");
  header.writeUInt32LE(36 + dataBytes, 4);
  header.write("WAVE", 8, "ascii");
  header.write("fmt ", 12, "ascii");
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(1, 22);
  header.writeUInt32LE(8000, 24);
  header.writeUInt32LE(16000, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write("data", 36, "ascii");
  header.writeUInt32LE(dataBytes, 40);
  const body = Buffer.alloc(dataBytes);
  for (let i = 0; i < samples; i++) body.writeInt16LE(Math.round(Math.sin(i / 8) * 8000), i * 2);
  return Buffer.concat([header, body]);
}

describe("recordings.service", () => {
  let baseDir: string;

  beforeEach(() => {
    baseDir = fs.mkdtempSync(path.join(os.tmpdir(), "diana-rec-"));
    // DIANA (SessionRecorder): <base>/<day>/<sessionId>/*.wav
    const dianaDir = path.join(baseDir, "2026-07-27", SESSION_ID);
    fs.mkdirSync(dianaDir, { recursive: true });
    fs.writeFileSync(path.join(dianaDir, "inbound-raw.wav"), tinyWav());
    fs.writeFileSync(path.join(dianaDir, "inbound-fed.wav"), tinyWav());
    fs.writeFileSync(path.join(dianaDir, "outbound.wav"), tinyWav());
    // Puente (MixMonitor): <base>/bridge/<day>/<sessionId>.wav
    const bridgeDir = path.join(baseDir, "bridge", "2026-07-27");
    fs.mkdirSync(bridgeDir, { recursive: true });
    fs.writeFileSync(path.join(bridgeDir, `${SESSION_ID}.wav`), tinyWav());
  });

  afterEach(() => {
    fs.rmSync(baseDir, { recursive: true, force: true });
  });

  it("encuentra las grabaciones DIANA y la del puente", () => {
    const entries = listSessionRecordings(SESSION_ID, { baseDir });
    const kinds = entries.map((entry) => entry.kind).sort();
    expect(kinds).toEqual(["bridge", "inbound-fed", "inbound-raw", "outbound"]);
    for (const entry of entries) {
      expect(entry.exists).toBe(true);
      expect(entry.bytes).toBeGreaterThan(44);
      expect(entry.path.startsWith(baseDir)).toBe(true);
    }
  });

  it("devuelve vacio para una sesion sin grabaciones", () => {
    expect(listSessionRecordings("99999999-0000-0000-0000-000000000000", { baseDir })).toEqual([]);
  });

  it("rechaza sessionId con path traversal", () => {
    expect(() => listSessionRecordings("../../etc/passwd", { baseDir })).toThrow();
    expect(() => listSessionRecordings("..", { baseDir })).toThrow();
    expect(() => readRecording("../secret", "bridge", { baseDir })).toThrow();
  });

  it("readRecording resuelve el kind pedido y rechaza kind invalido", () => {
    const bridge = readRecording(SESSION_ID, "bridge", { baseDir });
    expect(bridge.kind).toBe("bridge");
    expect(fs.existsSync(bridge.path)).toBe(true);
    expect(() => readRecording(SESSION_ID, "nope", { baseDir })).toThrow();
  });

  it("readRecording lanza 404 cuando el kind no existe en disco", () => {
    fs.rmSync(path.join(baseDir, "bridge"), { recursive: true, force: true });
    expect(() => readRecording(SESSION_ID, "bridge", { baseDir })).toThrowError(/no encontrada/i);
  });

  it("pickSessionRecording sin kind prefiere bridge y degrada por el orden", () => {
    expect(pickSessionRecording(SESSION_ID, undefined, { baseDir }).kind).toBe("bridge");
    fs.rmSync(path.join(baseDir, "bridge"), { recursive: true, force: true });
    expect(pickSessionRecording(SESSION_ID, null, { baseDir }).kind).toBe("outbound");
    fs.rmSync(path.join(baseDir, "2026-07-27", SESSION_ID, "outbound.wav"), { force: true });
    expect(pickSessionRecording(SESSION_ID, "", { baseDir }).kind).toBe("inbound-raw");
  });

  it("pickSessionRecording sin archivos -> 404 (mismo contrato que readRecording)", () => {
    expect(() => pickSessionRecording("99999999-0000-0000-0000-000000000000", undefined, { baseDir })).toThrowError(
      /no encontrada/i
    );
    try {
      pickSessionRecording("99999999-0000-0000-0000-000000000000", undefined, { baseDir });
    } catch (error: any) {
      expect(error.statusCode).toBe(404);
    }
  });

  it("pickSessionRecording con kind explicito manda sobre la preferencia", () => {
    expect(pickSessionRecording(SESSION_ID, "inbound-raw", { baseDir }).kind).toBe("inbound-raw");
  });

  it("pickSessionRecording valida kind (400) y traversal (400) con y sin kind", () => {
    try {
      pickSessionRecording(SESSION_ID, "nope", { baseDir });
      throw new Error("deberia haber lanzado");
    } catch (error: any) {
      expect(error.statusCode).toBe(400);
    }
    expect(() => pickSessionRecording("../secret", "bridge", { baseDir })).toThrow();
    expect(() => pickSessionRecording("../secret", undefined, { baseDir })).toThrow();
  });

  it("PREFERRED_RECORDING_ORDER cubre exactamente los kinds soportados", () => {
    expect([...PREFERRED_RECORDING_ORDER].sort()).toEqual([...RECORDING_KINDS].sort());
  });

  it("hasSessionRecording: true con archivos, false sin ellos y false (sin lanzar) con traversal", () => {
    expect(hasSessionRecording(SESSION_ID, { baseDir })).toBe(true);
    expect(hasSessionRecording("99999999-0000-0000-0000-000000000000", { baseDir })).toBe(false);
    expect(hasSessionRecording("../secret", { baseDir })).toBe(false);
  });

  it("toMp3 transcodifica un WAV a MP3", async () => {
    const wavPath = path.join(baseDir, "bridge", "2026-07-27", `${SESSION_ID}.wav`);
    const mp3 = await toMp3(wavPath);
    expect(mp3.length).toBeGreaterThan(0);
    // Cabecera MP3: frame sync 0xFF 0xEx o etiqueta ID3.
    const head = mp3.subarray(0, 3).toString("ascii");
    expect(head === "ID3" || (mp3[0] === 0xff && (mp3[1] & 0xe0) === 0xe0)).toBe(true);
  }, 20_000);
});
