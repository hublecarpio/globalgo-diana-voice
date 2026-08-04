import { afterAll, afterEach, describe, expect, it, vi } from "vitest";

// La API key SOLO desde env (stub); nunca hardcodeada. Se fija antes de importar env.
vi.hoisted(() => {
  vi.stubEnv("ELEVENLABS_API_KEY", "test-key");
});

import { buildRealtimeVoiceConfig, buildRealtimeOutputAudioConfig } from "../../src/modules/voice/realtime-session.js";
import { synthesizeElevenLabs } from "../../src/modules/voice/elevenlabs.service.js";
import type { ResolvedVoiceSettings } from "../../src/modules/voice/voice-settings.service.js";

function settings(partial: Partial<ResolvedVoiceSettings>): ResolvedVoiceSettings {
  return {
    tts: "openai",
    openaiVoice: "cedar",
    openaiVoiceId: null,
    elevenVoiceId: "voice-default",
    elevenModel: "eleven_flash_v2_5",
    speed: 1,
    ...partial
  };
}

afterEach(() => vi.unstubAllGlobals());
afterAll(() => vi.unstubAllEnvs());

describe("buildRealtimeVoiceConfig (override por-sesion)", () => {
  it("usa la voz integrada elegida en el dashboard", () => {
    expect(buildRealtimeVoiceConfig(settings({ openaiVoice: "marin" }))).toBe("marin");
  });

  it("usa la voz custom por ID cuando esta presente", () => {
    expect(buildRealtimeVoiceConfig(settings({ openaiVoiceId: "vx_123" }))).toEqual({ id: "vx_123" });
  });

  it("sin settings cae al default de env (comportamiento previo)", () => {
    // No debe lanzar y devuelve un valor no vacio (string o {id}).
    const v = buildRealtimeVoiceConfig();
    expect(v === undefined || v === null).toBe(false);
  });

  it("aplica la velocidad elegida en el output audio", () => {
    expect(buildRealtimeOutputAudioConfig(settings({ speed: 0.8 })).speed).toBe(0.8);
  });
});

describe("synthesizeElevenLabs (override de voz)", () => {
  it("usa el voiceId del override en la URL", async () => {
    const fetchMock = vi.fn(async () => ({ ok: true, status: 200, arrayBuffer: async () => Buffer.from([0x00]) }));
    vi.stubGlobal("fetch", fetchMock as any);
    await synthesizeElevenLabs("hola", undefined, { voiceId: "voz-elegida", model: "modelo-x" });
    const call = fetchMock.mock.calls[0] as any[];
    expect(String(call[0])).toContain("/voz-elegida");
    const body = JSON.parse(call[1].body);
    expect(body.model_id).toBe("modelo-x");
  });
});
