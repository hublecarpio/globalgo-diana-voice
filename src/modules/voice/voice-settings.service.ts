// Feature aditiva: selector de voz desde el dashboard.
//
// Fuente de verdad = fila unica en `ProviderConfig` (provider="diana",
// service="voice-selection", campo `settings` JSON). NO requiere migracion:
// el modelo ya existe con `settings Json` y `@@unique([provider, service])`.
//
// Si no hay fila (o falla la DB) se cae a los defaults de `env` -> el
// comportamiento previo queda intacto. La sesion realtime resuelve esto UNA vez
// al arrancar (grano por-sesion), asi que un cambio en el dashboard aplica a las
// llamadas nuevas sin reiniciar el proceso.
import { prisma } from "../../config/database.js";
import { env } from "../../config/env.js";
import { logger } from "../../config/logger.js";

export const VOICE_SETTINGS_PROVIDER = "diana";
export const VOICE_SETTINGS_SERVICE = "voice-selection";

// Voces integradas de OpenAI Realtime (GA) que ofrecemos en el selector.
export const OPENAI_REALTIME_VOICES = [
  "cedar",
  "marin",
  "alloy",
  "ash",
  "ballad",
  "coral",
  "echo",
  "sage",
  "shimmer",
  "verse"
] as const;

export type VoiceTts = "openai" | "elevenlabs";

export interface ResolvedVoiceSettings {
  // "openai" = voice-to-voice nativo; "elevenlabs" = el modelo genera texto y
  // ElevenLabs lo habla (voz custom).
  tts: VoiceTts;
  openaiVoice: string;
  openaiVoiceId: string | null;
  elevenVoiceId: string;
  elevenModel: string;
  speed: number;
}

function envDefaults(): ResolvedVoiceSettings {
  return {
    tts: env.VOICE_REALTIME_TTS,
    openaiVoice: env.OPENAI_REALTIME_VOICE,
    openaiVoiceId: env.OPENAI_REALTIME_VOICE_ID?.trim() || null,
    elevenVoiceId: env.ELEVENLABS_VOICE_ID,
    elevenModel: env.ELEVENLABS_MODEL,
    speed: env.OPENAI_REALTIME_SPEED
  };
}

// Solo aceptamos claves conocidas del JSON persistido; el resto se ignora para
// no arrastrar basura de escrituras previas.
function mergeStored(base: ResolvedVoiceSettings, stored: unknown): ResolvedVoiceSettings {
  if (!stored || typeof stored !== "object") return base;
  const s = stored as Record<string, unknown>;
  const out: ResolvedVoiceSettings = { ...base };
  if (s.tts === "openai" || s.tts === "elevenlabs") out.tts = s.tts;
  if (typeof s.openaiVoice === "string" && s.openaiVoice.trim()) out.openaiVoice = s.openaiVoice.trim();
  if (typeof s.openaiVoiceId === "string") out.openaiVoiceId = s.openaiVoiceId.trim() || null;
  else if (s.openaiVoiceId === null) out.openaiVoiceId = null;
  if (typeof s.elevenVoiceId === "string" && s.elevenVoiceId.trim()) out.elevenVoiceId = s.elevenVoiceId.trim();
  if (typeof s.elevenModel === "string" && s.elevenModel.trim()) out.elevenModel = s.elevenModel.trim();
  if (typeof s.speed === "number" && Number.isFinite(s.speed)) {
    out.speed = Math.min(1.5, Math.max(0.25, s.speed));
  }
  return out;
}

/**
 * Resuelve la voz efectiva: fila de ProviderConfig sobre los defaults de env.
 * Nunca lanza: si la DB falla, devuelve los defaults de env (fail-open hacia el
 * comportamiento previo, que siempre fue leer env).
 */
export async function getVoiceSettings(): Promise<ResolvedVoiceSettings> {
  const base = envDefaults();
  try {
    const row = await prisma.providerConfig.findUnique({
      where: { provider_service: { provider: VOICE_SETTINGS_PROVIDER, service: VOICE_SETTINGS_SERVICE } }
    });
    if (!row || !row.active) return base;
    return mergeStored(base, row.settings);
  } catch (error) {
    logger.error({ error: (error as Error)?.message }, "voice-settings: fallo al leer; uso defaults de env");
    return base;
  }
}

export interface VoiceSettingsPatch {
  tts?: VoiceTts;
  openaiVoice?: string;
  openaiVoiceId?: string | null;
  elevenVoiceId?: string;
  elevenModel?: string;
  speed?: number;
}

/**
 * Persiste (upsert) la voz elegida y devuelve la config resuelta ya aplicada.
 * Parte de la config actual y aplica solo los campos presentes en `patch`.
 */
export async function saveVoiceSettings(patch: VoiceSettingsPatch): Promise<ResolvedVoiceSettings> {
  const current = await getVoiceSettings();
  const next = mergeStored(current, patch);
  await prisma.providerConfig.upsert({
    where: { provider_service: { provider: VOICE_SETTINGS_PROVIDER, service: VOICE_SETTINGS_SERVICE } },
    create: {
      provider: VOICE_SETTINGS_PROVIDER,
      service: VOICE_SETTINGS_SERVICE,
      mode: "custom",
      settings: next as unknown as object,
      active: true
    },
    update: { settings: next as unknown as object, active: true }
  });
  return next;
}
