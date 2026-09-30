import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import { createRequire } from "node:module";
import { env } from "../../config/env.js";
import { HttpError } from "../../shared/errors/http-error.js";

const require = createRequire(import.meta.url);
const ffmpegPath = require("ffmpeg-static") as string | null;

/**
 * Grabaciones de una sesion. Dos origenes, mismo volumen `diana-storage`
 * (montado en /app/storage tanto en la API como en Asterisk):
 * - DIANA (SessionRecorder): <base>/<yyyy-mm-dd>/<sessionId>/{inbound-raw,inbound-fed,outbound}.wav
 * - Puente (MixMonitor): <base>/bridge/<yyyy-mm-dd>/<sessionId>.wav
 */
export type RecordingKind = "inbound-raw" | "inbound-fed" | "outbound" | "bridge";

export const RECORDING_KINDS: readonly RecordingKind[] = [
  "inbound-raw",
  "inbound-fed",
  "outbound",
  "bridge"
];

/**
 * Orden de preferencia cuando el consumidor NO pide un kind concreto:
 * bridge es el unico audio de DOS lados (MixMonitor, solo existe si hubo
 * operador humano); si no lo hay se sirve la pista del agente (outbound) y
 * despues la del cliente. NO se mezcla nada: outbound.wav se escribe solo
 * cuando hay audio que reproducir (sin relleno de silencio), asi que esta
 * comprimido en el tiempo y un amix produciria una conversacion falsa.
 */
export const PREFERRED_RECORDING_ORDER: readonly RecordingKind[] = [
  "bridge",
  "outbound",
  "inbound-raw",
  "inbound-fed"
];

const DIANA_KIND_FILES: Record<Exclude<RecordingKind, "bridge">, string> = {
  "inbound-raw": "inbound-raw.wav",
  "inbound-fed": "inbound-fed.wav",
  outbound: "outbound.wav"
};

export interface RecordingEntry {
  kind: RecordingKind;
  path: string;
  bytes: number;
  exists: boolean;
}

export interface RecordingLookupOptions {
  /** Override de VOICE_RECORDING_DIR (tests). */
  baseDir?: string;
}

/** Base absoluta de grabaciones (por defecto env.VOICE_RECORDING_DIR). */
function resolveBaseDir(options: RecordingLookupOptions): string {
  return path.resolve(options.baseDir ?? env.VOICE_RECORDING_DIR);
}

/**
 * sessionId seguro para componer rutas: sin separadores ni "..". Los sessionId
 * son UUID y el fallback de Asterisk es UNIQUEID (p.ej. "1690000000.42"), asi
 * que permitimos [A-Za-z0-9._-]. Rechaza cualquier intento de path traversal.
 */
function assertSafeSessionId(sessionId: string): void {
  if (!sessionId || !/^[A-Za-z0-9._-]+$/.test(sessionId) || sessionId.includes("..")) {
    throw new HttpError(400, "sessionId invalido");
  }
}

function assertValidKind(kind: string): asserts kind is RecordingKind {
  if (!RECORDING_KINDS.includes(kind as RecordingKind)) {
    throw new HttpError(400, `kind de grabacion invalido: ${kind}`);
  }
}

function statBytes(filePath: string): number | null {
  try {
    const stat = fs.statSync(filePath);
    return stat.isFile() ? stat.size : null;
  } catch {
    return null;
  }
}

/** Subdirectorios de fecha (todo lo que no sea "bridge") dentro de la base. */
function listDayDirs(baseDir: string): string[] {
  try {
    return fs
      .readdirSync(baseDir, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && entry.name !== "bridge")
      .map((entry) => entry.name);
  } catch {
    return [];
  }
}

function listBridgeDayDirs(baseDir: string): string[] {
  try {
    return fs
      .readdirSync(path.join(baseDir, "bridge"), { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name);
  } catch {
    return [];
  }
}

/**
 * Lista las grabaciones existentes de una sesion (DIANA + puente). Solo devuelve
 * archivos presentes en disco. No conoce la fecha, asi que barre las carpetas
 * yyyy-mm-dd. Rechaza sessionId con traversal.
 */
export function listSessionRecordings(
  sessionId: string,
  options: RecordingLookupOptions = {}
): RecordingEntry[] {
  assertSafeSessionId(sessionId);
  const baseDir = resolveBaseDir(options);
  const entries: RecordingEntry[] = [];

  // DIANA: <base>/<day>/<sessionId>/<kind>.wav
  for (const day of listDayDirs(baseDir)) {
    for (const [kind, fileName] of Object.entries(DIANA_KIND_FILES) as Array<
      [Exclude<RecordingKind, "bridge">, string]
    >) {
      const filePath = path.join(baseDir, day, sessionId, fileName);
      const bytes = statBytes(filePath);
      if (bytes !== null) {
        entries.push({ kind, path: filePath, bytes, exists: true });
      }
    }
  }

  // Puente: <base>/bridge/<day>/<sessionId>.wav
  for (const day of listBridgeDayDirs(baseDir)) {
    const filePath = path.join(baseDir, "bridge", day, `${sessionId}.wav`);
    const bytes = statBytes(filePath);
    if (bytes !== null) {
      entries.push({ kind: "bridge", path: filePath, bytes, exists: true });
    }
  }

  return entries;
}

/**
 * Resuelve la grabacion concreta (sessionId + kind). Valida kind y traversal.
 * Lanza 404 si no existe. El path devuelto siempre queda dentro de la base.
 */
export function readRecording(
  sessionId: string,
  kind: string,
  options: RecordingLookupOptions = {}
): RecordingEntry {
  assertSafeSessionId(sessionId);
  assertValidKind(kind);
  const baseDir = resolveBaseDir(options);
  const match = listSessionRecordings(sessionId, options).find((entry) => entry.kind === kind);
  if (!match) {
    throw new HttpError(404, "Grabacion no encontrada");
  }
  assertInsideBase(match, baseDir);
  return match;
}

/** Defensa en profundidad: el path resuelto no puede salir de la base. */
function assertInsideBase(entry: RecordingEntry, baseDir: string): void {
  const resolved = path.resolve(entry.path);
  if (resolved !== entry.path || !resolved.startsWith(baseDir + path.sep)) {
    throw new HttpError(400, "Ruta de grabacion invalida");
  }
}

/**
 * Elige la grabacion a servir. Con `kind` delega en readRecording (valida kind
 * -> 400 y ausencia -> 404). Sin `kind` aplica PREFERRED_RECORDING_ORDER sobre
 * lo que hay en disco. No duplica el barrido de carpetas: todo sale de
 * listSessionRecordings.
 */
export function pickSessionRecording(
  sessionId: string,
  kind?: string | null,
  options: RecordingLookupOptions = {}
): RecordingEntry {
  if (kind) return readRecording(sessionId, kind, options);
  const baseDir = resolveBaseDir(options);
  const entries = listSessionRecordings(sessionId, options);
  for (const preferido of PREFERRED_RECORDING_ORDER) {
    const match = entries.find((entry) => entry.kind === preferido);
    if (match) {
      assertInsideBase(match, baseDir);
      return match;
    }
  }
  throw new HttpError(404, "Grabacion no encontrada");
}

/**
 * ¿Hay alguna grabacion de la sesion? El catch es deliberado: lo usa el
 * serializador y un sessionId raro o un directorio ilegible nunca debe tumbar
 * GET /v1/calls/:id ni un webhook.
 */
export function hasSessionRecording(sessionId: string, options: RecordingLookupOptions = {}): boolean {
  try {
    return listSessionRecordings(sessionId, options).length > 0;
  } catch {
    return false;
  }
}

/** Stream de lectura de un WAV ya resuelto. */
export function openRecordingStream(entry: RecordingEntry): fs.ReadStream {
  return fs.createReadStream(entry.path);
}

/**
 * Transcodifica un WAV a MP3 con ffmpeg-static (mismo patron que
 * openai-audio.service). Devuelve el MP3 en memoria; las grabaciones de llamada
 * son pequenas. Lanza si ffmpeg no esta disponible o falla.
 */
export function toMp3(wavPath: string): Promise<Buffer> {
  if (!ffmpegPath) {
    throw new HttpError(500, "ffmpeg-static no disponible para convertir audio");
  }
  return new Promise<Buffer>((resolve, reject) => {
    const chunks: Buffer[] = [];
    const errChunks: Buffer[] = [];
    const ffmpeg = spawn(
      ffmpegPath,
      ["-y", "-i", wavPath, "-f", "mp3", "-codec:a", "libmp3lame", "-qscale:a", "2", "pipe:1"],
      { stdio: ["ignore", "pipe", "pipe"] }
    );
    ffmpeg.stdout.on("data", (chunk: Buffer) => chunks.push(chunk));
    ffmpeg.stderr.on("data", (chunk: Buffer) => errChunks.push(chunk));
    ffmpeg.once("error", reject);
    ffmpeg.once("close", (code: number | null) => {
      if (code === 0) {
        resolve(Buffer.concat(chunks));
      } else {
        reject(new Error(`ffmpeg fallo con codigo ${code}: ${Buffer.concat(errChunks).toString("utf8").slice(0, 500)}`));
      }
    });
  });
}
