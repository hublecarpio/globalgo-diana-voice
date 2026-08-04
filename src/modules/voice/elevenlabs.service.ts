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
