import { env } from "../../config/env.js";
import { readFile, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const ffmpegPath = require("ffmpeg-static") as string | null;

export type OpenAiStatus = {
  configured: boolean;
  ok: boolean;
  status?: number;
  message: string;
};

export type VoiceProviderStatus = {
  stt: {
    provider: typeof env.STT_PROVIDER;
    configured: boolean;
    model: string;
  };
  llm: {
    provider: typeof env.VOICE_MODE;
    configured: boolean;
    model: string;
    adaptiveRouting: boolean;
    reasoningModel: string;
    reasoningEffort: typeof env.OPENAI_REASONING_EFFORT;
  };
  tts: {
    provider: typeof env.TTS_PROVIDER;
    configured: boolean;
    model: string;
    voice?: string;
  };
  pipelineMode: typeof env.VOICE_PIPELINE_MODE;
  realtimeEnabled: boolean;
};

function requireOpenAiKey() {
  if (!env.OPENAI_API_KEY) throw new Error("OPENAI_API_KEY no configurada");
  return env.OPENAI_API_KEY;
}

function apiErrorMessage(payload: string) {
  try {
    const parsed = JSON.parse(payload) as { error?: { message?: string; type?: string; code?: string } };
    return [parsed.error?.type, parsed.error?.code, parsed.error?.message].filter(Boolean).join(" | ");
  } catch {
    return payload.slice(0, 300);
  }
}

export async function checkOpenAiStatus(): Promise<OpenAiStatus> {
  if (!env.OPENAI_API_KEY) return { configured: false, ok: false, message: "OPENAI_API_KEY no configurada" };
  const response = await fetch("https://api.openai.com/v1/responses", {
    method: "POST",
    headers: {
      authorization: `Bearer ${env.OPENAI_API_KEY}`,
      "content-type": "application/json"
    },
    body: JSON.stringify({ model: env.OPENAI_LLM_MODEL, input: "Responde exactamente DIANA_OK" })
  });
  const text = await response.text();
  if (!response.ok) {
    return { configured: true, ok: false, status: response.status, message: apiErrorMessage(text) };
  }
  return { configured: true, ok: true, status: response.status, message: "OpenAI operativo" };
}

export function getVoiceProviderStatus(): VoiceProviderStatus {
  const sttConfigured = env.STT_PROVIDER === "deepgram"
    ? Boolean(env.DEEPGRAM_API_KEY)
    : env.STT_PROVIDER === "auto"
      ? Boolean(env.DEEPGRAM_API_KEY || env.OPENAI_API_KEY)
      : Boolean(env.OPENAI_API_KEY);
  const ttsConfigured = env.TTS_PROVIDER === "cartesia"
    ? Boolean(env.CARTESIA_API_KEY && env.CARTESIA_TTS_VOICE_ID)
    : env.TTS_PROVIDER === "openai"
      ? Boolean(env.OPENAI_API_KEY)
      : env.TTS_PROVIDER === "auto"
        ? Boolean((env.CARTESIA_API_KEY && env.CARTESIA_TTS_VOICE_ID) || env.OPENAI_API_KEY)
        : true;
  return {
    stt: {
      provider: env.STT_PROVIDER,
      configured: sttConfigured,
      model: env.STT_PROVIDER === "deepgram" ? env.DEEPGRAM_STT_MODEL : env.OPENAI_STT_MODEL
    },
    llm: {
      provider: env.VOICE_MODE,
      configured: env.VOICE_MODE === "openai" ? Boolean(env.OPENAI_API_KEY) : true,
      model: env.OPENAI_LLM_MODEL,
      adaptiveRouting: env.OPENAI_ADAPTIVE_ROUTING_ENABLED,
      reasoningModel: env.OPENAI_REASONING_MODEL,
      reasoningEffort: env.OPENAI_REASONING_EFFORT
    },
    tts: {
      provider: env.TTS_PROVIDER,
      configured: ttsConfigured,
      model: env.TTS_PROVIDER === "cartesia"
        ? env.CARTESIA_TTS_MODEL
        : env.TTS_PROVIDER === "edge"
          ? "microsoft-edge-tts"
          : env.OPENAI_TTS_MODEL,
      voice: env.TTS_PROVIDER === "cartesia"
        ? env.CARTESIA_TTS_VOICE_ID
        : env.TTS_PROVIDER === "edge"
          ? env.EDGE_TTS_VOICE
          : env.OPENAI_TTS_VOICE
    },
    pipelineMode: env.VOICE_PIPELINE_MODE,
    realtimeEnabled: env.VOICE_REALTIME_ENABLED
  };
}

export async function transcribeAudioBase64(input: { audioBase64: string; mimeType?: string; filename?: string; prompt?: string }) {
  if (env.STT_PROVIDER === "deepgram") return transcribeDeepgramAudioBase64(input);
  if (env.STT_PROVIDER === "auto") {
    if (env.DEEPGRAM_API_KEY) {
      try {
        return await transcribeDeepgramAudioBase64(input);
      } catch {
        if (!env.OPENAI_API_KEY) throw new Error("Deepgram STT fallo y OPENAI_API_KEY no esta configurada para fallback");
      }
    }
    return transcribeOpenAiAudioBase64(input);
  }
  return transcribeOpenAiAudioBase64(input);
}

async function transcribeOpenAiAudioBase64(input: { audioBase64: string; mimeType?: string; filename?: string; prompt?: string }) {
  const key = requireOpenAiKey();
  const binary = Buffer.from(input.audioBase64, "base64");
  const mimeType = input.mimeType ?? "audio/wav";
  const filename = input.filename ?? (mimeType.includes("mpeg") ? "audio.mp3" : "audio.wav");
  const form = new FormData();
  form.append("model", env.OPENAI_STT_MODEL);
  form.append("response_format", "json");
  if (input.prompt) form.append("prompt", input.prompt);
  form.append("file", new Blob([binary], { type: mimeType }), filename);

  const response = await fetch("https://api.openai.com/v1/audio/transcriptions", {
    method: "POST",
    headers: { authorization: `Bearer ${key}` },
    body: form
  });
  const text = await response.text();
  if (!response.ok) {
    throw new Error(apiErrorMessage(text));
  }
  const parsed = JSON.parse(text) as { text?: string };
  return {
    provider: "openai",
    model: env.OPENAI_STT_MODEL,
    text: parsed.text ?? "",
    bytes: binary.byteLength
  };
}

async function transcribeDeepgramAudioBase64(input: { audioBase64: string; mimeType?: string; filename?: string; prompt?: string }) {
  if (!env.DEEPGRAM_API_KEY) throw new Error("DEEPGRAM_API_KEY no configurada");
  const binary = Buffer.from(input.audioBase64, "base64");
  const mimeType = input.mimeType ?? "audio/wav";
  const params = new URLSearchParams({
    model: env.DEEPGRAM_STT_MODEL,
    language: env.DEEPGRAM_STT_LANGUAGE,
    smart_format: "true",
    punctuate: "true",
    endpointing: String(env.DEEPGRAM_ENDPOINTING_MS)
  });
  if (input.prompt) params.set("keywords", input.prompt.slice(0, 180));
  const response = await fetch(`https://api.deepgram.com/v1/listen?${params.toString()}`, {
    method: "POST",
    headers: {
      authorization: `Token ${env.DEEPGRAM_API_KEY}`,
      "content-type": mimeType
    },
    body: binary
  });
  const text = await response.text();
  if (!response.ok) throw new Error(apiErrorMessage(text));
  const parsed = JSON.parse(text) as {
    results?: { channels?: Array<{ alternatives?: Array<{ transcript?: string; confidence?: number }> }> };
  };
  const alternative = parsed.results?.channels?.[0]?.alternatives?.[0];
  return {
    provider: "deepgram",
    model: env.DEEPGRAM_STT_MODEL,
    text: alternative?.transcript ?? "",
    confidence: alternative?.confidence,
    bytes: binary.byteLength
  };
}

function pcm16leToWav(pcm: Buffer, sampleRate = 8000) {
  const header = Buffer.alloc(44);
  const byteRate = sampleRate * 2;
  header.write("RIFF", 0);
  header.writeUInt32LE(36 + pcm.length, 4);
  header.write("WAVE", 8);
  header.write("fmt ", 12);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(1, 22);
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(byteRate, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write("data", 36);
  header.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([header, pcm]);
}

export async function transcribePcm16leBase64(input: { audioBase64: string; sampleRate?: number; prompt?: string }) {
  const pcm = Buffer.from(input.audioBase64, "base64");
  const wav = pcm16leToWav(pcm, input.sampleRate ?? 8000);
  return transcribeAudioBase64({
    audioBase64: wav.toString("base64"),
    mimeType: "audio/wav",
    filename: "audiosocket.wav",
    prompt: input.prompt
  });
}

export async function synthesizeSpeech(input: {
  text: string;
  voice?: string;
  responseFormat?: "mp3" | "wav" | "pcm";
  instructions?: string;
  /** Fuerza un proveedor concreto (p.ej. pre-render de guiones con Cartesia). Si se omite, se resuelve por env como siempre. */
  provider?: "cartesia" | "openai" | "edge";
}) {
  if (input.provider === "cartesia") return synthesizeCartesiaSpeech(input);
  if (input.provider === "openai") return synthesizeOpenAiSpeech(input);
  if (input.provider === "edge") return synthesizeEdgeSpeech(input);
  if (env.TTS_PROVIDER === "edge") return synthesizeEdgeSpeech(input);
  if (env.TTS_PROVIDER === "cartesia") return synthesizeCartesiaSpeech(input);
  if (env.TTS_PROVIDER === "auto") {
    try {
      if (env.CARTESIA_API_KEY && env.CARTESIA_TTS_VOICE_ID) return await synthesizeCartesiaSpeech(input);
      if (env.OPENAI_API_KEY) return await synthesizeOpenAiSpeech(input);
    } catch {
      return synthesizeEdgeSpeech(input);
    }
    return synthesizeEdgeSpeech(input);
  }
  return synthesizeOpenAiSpeech(input);
}

async function synthesizeCartesiaSpeech(input: { text: string; voice?: string; responseFormat?: "mp3" | "wav" | "pcm"; instructions?: string }) {
  if (!env.CARTESIA_API_KEY) throw new Error("CARTESIA_API_KEY no configurada");
  const voiceId = input.voice ?? env.CARTESIA_TTS_VOICE_ID;
  if (!voiceId) throw new Error("CARTESIA_TTS_VOICE_ID no configurada");
  const responseFormat = input.responseFormat ?? "wav";
  const outputFormat = responseFormat === "pcm"
    ? { container: "raw", encoding: "pcm_s16le", sample_rate: 8000 }
    : responseFormat === "mp3"
      ? { container: "mp3" }
      : { container: "wav", encoding: "pcm_s16le", sample_rate: 24000 };
  const response = await fetch("https://api.cartesia.ai/tts/bytes", {
    method: "POST",
    headers: {
      authorization: `Bearer ${env.CARTESIA_API_KEY}`,
      "cartesia-version": env.CARTESIA_VERSION,
      "content-type": "application/json"
    },
    body: JSON.stringify({
      model_id: env.CARTESIA_TTS_MODEL,
      transcript: input.text,
      voice: { mode: "id", id: voiceId },
      output_format: outputFormat,
      speed: env.CARTESIA_TTS_SPEED
    })
  });
  if (!response.ok) throw new Error(apiErrorMessage(await response.text()));
  const buffer = Buffer.from(await response.arrayBuffer());
  return {
    provider: "cartesia",
    model: env.CARTESIA_TTS_MODEL,
    voice: voiceId,
    mimeType: responseFormat === "mp3" ? "audio/mpeg" : responseFormat === "pcm" ? "audio/pcm" : "audio/wav",
    audioBase64: buffer.toString("base64"),
    bytes: buffer.byteLength,
    sampleRate: responseFormat === "pcm" ? 8000 : undefined
  };
}

async function synthesizeOpenAiSpeech(input: { text: string; voice?: string; responseFormat?: "mp3" | "wav" | "pcm"; instructions?: string }) {
  const key = requireOpenAiKey();
  const responseFormat = input.responseFormat ?? "wav";
  const response = await fetch("https://api.openai.com/v1/audio/speech", {
    method: "POST",
    headers: {
      authorization: `Bearer ${key}`,
      "content-type": "application/json"
    },
    body: JSON.stringify({
      model: env.OPENAI_TTS_MODEL,
      voice: input.voice ?? env.OPENAI_TTS_VOICE,
      input: input.text,
      instructions: input.instructions ?? "Voz telefonica peruana, amable, clara, breve y profesional.",
      response_format: responseFormat
    })
  });
  if (!response.ok) {
    throw new Error(apiErrorMessage(await response.text()));
  }
  const buffer = Buffer.from(await response.arrayBuffer());
  return {
    provider: "openai",
    model: env.OPENAI_TTS_MODEL,
    voice: input.voice ?? env.OPENAI_TTS_VOICE,
    mimeType: responseFormat === "mp3" ? "audio/mpeg" : responseFormat === "pcm" ? "audio/pcm" : "audio/wav",
    audioBase64: buffer.toString("base64"),
    bytes: buffer.byteLength
  };
}

async function synthesizeEdgeSpeech(input: { text: string; voice?: string; responseFormat?: "mp3" | "wav" | "pcm"; instructions?: string }) {
  const { EdgeTTS } = await import("node-edge-tts");
  const primaryVoice = input.voice ?? env.EDGE_TTS_VOICE;
  const responseFormat = input.responseFormat ?? "mp3";
  try {
    const tts = new EdgeTTS({
      voice: primaryVoice,
      lang: primaryVoice.slice(0, 5),
      outputFormat: "audio-24khz-96kbitrate-mono-mp3",
      rate: env.EDGE_TTS_RATE,
      pitch: env.EDGE_TTS_PITCH,
      timeout: 20_000
    });
    const mp3Buffer = await synthesizeEdgeToBuffer(tts, input.text);
    const buffer = responseFormat === "pcm" ? await mp3ToPcm8k(mp3Buffer) : mp3Buffer;
    return {
      provider: "edge",
      model: "microsoft-edge-tts",
      voice: primaryVoice,
      mimeType: responseFormat === "pcm" ? "audio/pcm" : "audio/mpeg",
      audioBase64: buffer.toString("base64"),
      bytes: buffer.byteLength,
      sampleRate: responseFormat === "pcm" ? 8000 : undefined
    };
  } catch {
    const fallbackVoice = "es-ES-ElviraNeural";
    const tts = new EdgeTTS({
      voice: fallbackVoice,
      lang: "es-ES",
      outputFormat: "audio-24khz-96kbitrate-mono-mp3",
      rate: env.EDGE_TTS_RATE,
      pitch: env.EDGE_TTS_PITCH,
      timeout: 20_000
    });
    const mp3Buffer = await synthesizeEdgeToBuffer(tts, input.text);
    const buffer = responseFormat === "pcm" ? await mp3ToPcm8k(mp3Buffer) : mp3Buffer;
    return {
      provider: "edge",
      model: "microsoft-edge-tts",
      voice: fallbackVoice,
      mimeType: responseFormat === "pcm" ? "audio/pcm" : "audio/mpeg",
      audioBase64: buffer.toString("base64"),
      bytes: buffer.byteLength,
      sampleRate: responseFormat === "pcm" ? 8000 : undefined
    };
  }
}

async function synthesizeEdgeToBuffer(tts: { ttsPromise(text: string, audioPath: string): Promise<unknown> }, text: string) {
  const audioPath = join(tmpdir(), `diana-edge-${randomUUID()}.mp3`);
  await tts.ttsPromise(text, audioPath);
  const buffer = await readFile(audioPath);
  await unlink(audioPath).catch(() => undefined);
  return buffer;
}

async function mp3ToPcm8k(mp3Buffer: Buffer) {
  if (!ffmpegPath) throw new Error("ffmpeg-static no disponible para convertir audio");
  const id = randomUUID();
  const inputPath = join(tmpdir(), `diana-${id}.mp3`);
  const outputPath = join(tmpdir(), `diana-${id}.pcm`);
  try {
    await writeFile(inputPath, mp3Buffer);
    await new Promise<void>((resolve, reject) => {
      const ffmpeg = spawn(ffmpegPath, [
        "-y",
        "-i",
        inputPath,
        "-f",
        "s16le",
        "-acodec",
        "pcm_s16le",
        "-ac",
        "1",
        "-ar",
        "8000",
        outputPath
      ], { stdio: "ignore" });
      ffmpeg.once("error", reject);
      ffmpeg.once("close", (code: number | null) => code === 0 ? resolve() : reject(new Error(`ffmpeg fallo con codigo ${code}`)));
    });
    return await readFile(outputPath);
  } finally {
    await unlink(inputPath).catch(() => undefined);
    await unlink(outputPath).catch(() => undefined);
  }
}
