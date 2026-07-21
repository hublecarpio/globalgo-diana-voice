import { logger } from "../../config/logger.js";

/**
 * Escucha de supervision de calidad (QA, brief §12.3): un supervisor puede
 * escuchar EN VIVO el audio de una llamada de cobranza activa desde el dashboard
 * interno. Este modulo es el registro en memoria del "tap" de audio por sesion.
 *
 * Cada sesion de voz publica dos pistas PCM16LE mono a 8 kHz:
 *  - inbound: lo que dice el cliente (frame entrante, ANTES del gate).
 *  - outbound: lo que reproduce DIANA / el operador (post-smooth/gain).
 * El tap acumula un pequeno buffer por pista y cada ~100ms emite a los
 * suscriptores la SUMA SATURADA (clamp int16) de ambas pistas alineadas; si una
 * pista falta en la ventana, se emite la otra tal cual.
 *
 * Sin oyentes el tap es un no-op barato: no se acumula nada (los buffers se
 * descartan) para no gastar memoria en llamadas que nadie esta escuchando.
 */

const SAMPLE_RATE = 8000;
const CHANNELS = 1;
/** Cadencia de emision de la mezcla, en ms (contrato del dashboard: ~100ms). */
export const MIX_INTERVAL_MS = 100;
/** Bytes por ms de PCM16 mono 8 kHz = 8000 * 2 / 1000. */
const BYTES_PER_MS = (SAMPLE_RATE * 2) / 1000;
const FRAME_BYTES = MIX_INTERVAL_MS * BYTES_PER_MS; // 1600 bytes ~ 100ms
/**
 * Tope por pista: si un tick se retrasa o un suscriptor es lento, se descarta el
 * audio mas antiguo y se conservan ~500ms recientes. Evita crecimiento ilimitado.
 */
const MAX_TRACK_BYTES = 5 * FRAME_BYTES;

/** Primer mensaje del contrato WS: describe el formato del stream binario que sigue. */
export const LISTEN_HEADER = { sampleRate: SAMPLE_RATE, channels: CHANNELS, format: "pcm16" as const };

export type ListenFrameCallback = (chunk: Buffer) => void;
type Subscriber = { onFrame: ListenFrameCallback; onClose?: () => void };

type SessionTap = {
  subscribers: Set<Subscriber>;
  inbound: Buffer;
  outbound: Buffer;
  timer: NodeJS.Timeout | null;
};

const sessions = new Map<string, SessionTap>();

/**
 * Mezcla dos pistas PCM16LE con suma saturada muestra a muestra. Alinea por
 * offset desde el inicio; la pista mas corta se rellena con silencio (0). Si una
 * pista viene vacia, el resultado es la otra pista intacta.
 */
export function mixSaturated(inbound: Buffer, outbound: Buffer): Buffer {
  const len = Math.max(inbound.length, outbound.length);
  const evenLen = len - (len % 2);
  if (evenLen === 0) return Buffer.alloc(0);
  const out = Buffer.alloc(evenLen);
  for (let i = 0; i + 2 <= evenLen; i += 2) {
    const a = i + 2 <= inbound.length ? inbound.readInt16LE(i) : 0;
    const b = i + 2 <= outbound.length ? outbound.readInt16LE(i) : 0;
    let sum = a + b;
    if (sum > 32767) sum = 32767;
    else if (sum < -32768) sum = -32768;
    out.writeInt16LE(sum, i);
  }
  return out;
}

function appendBounded(track: Buffer, pcm: Buffer): Buffer {
  const combined = track.length ? Buffer.concat([track, pcm]) : Buffer.from(pcm);
  if (combined.length > MAX_TRACK_BYTES) return Buffer.from(combined.subarray(combined.length - MAX_TRACK_BYTES));
  return combined;
}

function emit(sessionId: string) {
  const tap = sessions.get(sessionId);
  if (!tap) return;
  if (tap.inbound.length === 0 && tap.outbound.length === 0) return;
  const mixed = mixSaturated(tap.inbound, tap.outbound);
  tap.inbound = Buffer.alloc(0);
  tap.outbound = Buffer.alloc(0);
  if (mixed.length === 0) return;
  for (const sub of tap.subscribers) {
    try {
      sub.onFrame(mixed);
    } catch (error) {
      logger.warn({ error: (error as Error).message, sessionId }, "live-listen: fallo enviando frame a suscriptor");
    }
  }
}

function teardown(sessionId: string) {
  const tap = sessions.get(sessionId);
  if (!tap) return;
  if (tap.timer) {
    clearInterval(tap.timer);
    tap.timer = null;
  }
  sessions.delete(sessionId);
}

/** True si hay al menos un supervisor escuchando esta sesion. */
export function hasListeners(sessionId: string): boolean {
  const tap = sessions.get(sessionId);
  return !!tap && tap.subscribers.size > 0;
}

/** Registra audio entrante (cliente). No-op barato si nadie escucha. */
export function tapInbound(sessionId: string, pcm16_8k: Buffer): void {
  const tap = sessions.get(sessionId);
  if (!tap || tap.subscribers.size === 0 || pcm16_8k.length === 0) return;
  tap.inbound = appendBounded(tap.inbound, pcm16_8k);
}

/** Registra audio saliente (DIANA / operador). No-op barato si nadie escucha. */
export function tapOutbound(sessionId: string, pcm16_8k: Buffer): void {
  const tap = sessions.get(sessionId);
  if (!tap || tap.subscribers.size === 0 || pcm16_8k.length === 0) return;
  tap.outbound = appendBounded(tap.outbound, pcm16_8k);
}

/**
 * Suscribe un supervisor a la mezcla en vivo de una sesion. `onFrame` recibe
 * cada frame mezclado (~100ms). `onClose` se invoca cuando la sesion termina via
 * closeSession(). Devuelve una funcion para desuscribirse.
 */
export function subscribe(sessionId: string, onFrame: ListenFrameCallback, onClose?: () => void): () => void {
  let tap = sessions.get(sessionId);
  if (!tap) {
    tap = { subscribers: new Set(), inbound: Buffer.alloc(0), outbound: Buffer.alloc(0), timer: null };
    sessions.set(sessionId, tap);
  }
  const subscriber: Subscriber = { onFrame, onClose };
  tap.subscribers.add(subscriber);
  if (!tap.timer) {
    tap.timer = setInterval(() => emit(sessionId), MIX_INTERVAL_MS);
    tap.timer.unref?.();
  }
  return () => {
    const current = sessions.get(sessionId);
    if (!current) return;
    current.subscribers.delete(subscriber);
    if (current.subscribers.size === 0) teardown(sessionId);
  };
}

/**
 * Cierra el tap de una sesion (la llamada termino): descarga el audio residual,
 * notifica a los suscriptores via onClose y limpia el registro. Idempotente.
 */
export function closeSession(sessionId: string): void {
  const tap = sessions.get(sessionId);
  if (!tap) return;
  emit(sessionId);
  const subscribers = [...tap.subscribers];
  teardown(sessionId);
  for (const subscriber of subscribers) {
    try {
      subscriber.onClose?.();
    } catch (error) {
      logger.warn({ error: (error as Error).message, sessionId }, "live-listen: fallo cerrando suscriptor");
    }
  }
}
