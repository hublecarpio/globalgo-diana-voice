// Feature aditiva: TTS por ElevenLabs para el modo generativo con voz custom.
// El modelo OpenAI Realtime genera TEXTO; aqui lo convertimos a audio con la voz
// de ElevenLabs y lo entregamos al PacedPlayer (AudioSocket = slin PCM16 8kHz).
// Pedimos ulaw_8000 (telefonia) y lo pasamos a PCM16 8kHz con el codec existente.
// La API key vive SOLO en env (nunca hardcodeada ni en git).
import { env } from "../../config/env.js";
import { logger } from "../../config/logger.js";
import { ulawToPcm16 } from "./ulaw.js";

export function isElevenLabsConfigured(): boolean {
  return Boolean(env.ELEVENLABS_API_KEY?.trim());
}

export interface ElevenLabsOptions {
  // Override de la voz/modelo (selector del dashboard). Si se omite, se usan los
  // defaults de env -> comportamiento previo intacto.
  voiceId?: string;
  model?: string;
}

/**
 * Corta el texto en fragmentos hablables en cuanto hay una frase completa, para
 * poder sintetizar SIN esperar a que el modelo termine todo el parrafo.
 * Devuelve [listos, resto]: los fragmentos cerrados por ., ?, !, : o ; y el
 * remanente que aun no forma frase. `minChars` evita trocear de mas (un trozo
 * demasiado corto suena entrecortado y gasta una peticion).
 */
export function splitSpeakableChunks(buffer: string, minChars = 40): [string[], string] {
  const chunks: string[] = [];
  let rest = buffer;
  // Corta tras el signo de puntuacion seguido de espacio o fin.
  const boundary = /[.!?:;](?=\s|$)/g;
  let lastCut = 0;
  let match: RegExpExecArray | null;
  while ((match = boundary.exec(rest)) !== null) {
    const end = match.index + 1;
    const candidate = rest.slice(lastCut, end).trim();
    if (candidate.length >= minChars) {
      chunks.push(candidate);
      lastCut = end;
    }
  }
  return [chunks, rest.slice(lastCut)];
}

/**
 * Sintesis en STREAMING: pide el audio al endpoint /stream y va entregando los
 * trozos por `onChunk` conforme llegan, en vez de esperar al audio completo.
 * Es lo que baja el TTFB de ~4.7s a ~1s: el primer trozo suena mientras
 * ElevenLabs sigue generando el resto.
 * Devuelve true si se entrego algo de audio. Nunca lanza.
 */
export async function streamElevenLabs(
  text: string,
  onChunk: (pcm: Buffer) => void,
  signal?: AbortSignal,
  opts?: ElevenLabsOptions
): Promise<boolean> {
  const apiKey = env.ELEVENLABS_API_KEY?.trim();
  if (!apiKey) return false;
  const trimmed = text.trim();
  if (!trimmed) return false;

  const voiceId = opts?.voiceId?.trim() || env.ELEVENLABS_VOICE_ID;
  const model = opts?.model?.trim() || env.ELEVENLABS_MODEL;
  const url = `https://api.elevenlabs.io/v1/text-to-speech/${encodeURIComponent(voiceId)}/stream?output_format=ulaw_8000`;
  try {
    const response = await fetch(url, {
      method: "POST",
      headers: { "xi-api-key": apiKey, "content-type": "application/json", accept: "audio/basic" },
      body: JSON.stringify({
        text: trimmed,
        model_id: model,
        voice_settings: { stability: 0.5, similarity_boost: 0.75 }
      }),
      signal
    });
    if (!response.ok || !response.body) {
      const detail = await response.text?.().catch(() => "") ?? "";
      logger.error({ status: response.status, detail: String(detail).slice(0, 200) }, "elevenlabs: stream TTS fallo");
      return false;
    }
    let delivered = false;
    // u-law es 1 byte por muestra: cualquier corte de chunk es valido, no hay
    // riesgo de partir una muestra a la mitad (si lo fuera PCM16, si lo habria).
    for await (const part of response.body as unknown as AsyncIterable<Uint8Array>) {
      if (signal?.aborted) break;
      if (!part?.length) continue;
      onChunk(ulawToPcm16(Buffer.from(part)));
      delivered = true;
    }
    return delivered;
  } catch (error) {
    if ((error as Error)?.name === "AbortError") return false; // barge-in: silencioso
    logger.error({ error: (error as Error)?.message }, "elevenlabs: error de red en stream");
    return false;
  }
}

/**
 * Sintetiza `text` con ElevenLabs y devuelve PCM16 LE mono 8kHz (o null si falla /
 * se aborta / no esta configurada). `signal` permite cancelar en barge-in.
 * `opts` permite inyectar una voz/modelo por sesion (selector de voz).
 */
export async function synthesizeElevenLabs(
  text: string,
  signal?: AbortSignal,
  opts?: ElevenLabsOptions
): Promise<Buffer | null> {
  const apiKey = env.ELEVENLABS_API_KEY?.trim();
  if (!apiKey) return null;
  const trimmed = text.trim();
  if (!trimmed) return null;

  const voiceId = opts?.voiceId?.trim() || env.ELEVENLABS_VOICE_ID;
  const model = opts?.model?.trim() || env.ELEVENLABS_MODEL;
  const url = `https://api.elevenlabs.io/v1/text-to-speech/${encodeURIComponent(voiceId)}?output_format=ulaw_8000`;
  try {
    const response = await fetch(url, {
      method: "POST",
      headers: { "xi-api-key": apiKey, "content-type": "application/json", accept: "audio/basic" },
      body: JSON.stringify({
        text: trimmed,
        model_id: model,
        // Ajustes conservadores para cobranza (voz estable, natural).
        voice_settings: { stability: 0.5, similarity_boost: 0.75 }
      }),
      signal
    });
    if (!response.ok) {
      const detail = await response.text().catch(() => "");
      logger.error({ status: response.status, detail: detail.slice(0, 200) }, "elevenlabs: TTS fallo");
      return null;
    }
    const ulaw = Buffer.from(await response.arrayBuffer());
    if (ulaw.length === 0) return null;
    return ulawToPcm16(ulaw); // -> PCM16 LE 8kHz para el PacedPlayer
  } catch (error) {
    if ((error as Error)?.name === "AbortError") return null; // barge-in / cancelacion: silencioso
    logger.error({ error: (error as Error)?.message }, "elevenlabs: error de red en TTS");
    return null;
  }
}
