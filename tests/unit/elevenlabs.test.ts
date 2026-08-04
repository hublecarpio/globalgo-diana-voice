import { afterAll, afterEach, describe, expect, it, vi } from "vitest";

// La API key SOLO desde env (stub); nunca hardcodeada. Se fija antes de importar env.
vi.hoisted(() => {
  vi.stubEnv("ELEVENLABS_API_KEY", "test-key");
  vi.stubEnv("ELEVENLABS_VOICE_ID", "voice-x");
});

import { isElevenLabsConfigured, synthesizeElevenLabs } from "../../src/modules/voice/elevenlabs.service.js";

afterEach(() => vi.unstubAllGlobals());
afterAll(() => vi.unstubAllEnvs());

describe("elevenlabs.service", () => {
  it("configurada cuando hay API key", () => {
    expect(isElevenLabsConfigured()).toBe(true);
  });

  it("sintetiza: ulaw_8000 -> PCM16 8kHz (2 bytes por muestra)", async () => {
    const ulaw = Buffer.from([0x00, 0xff, 0x7f, 0x80]); // 4 muestras u-law
    vi.stubGlobal("fetch", vi.fn(async () => ({ ok: true, status: 200, arrayBuffer: async () => ulaw })) as any);
    const pcm = await synthesizeElevenLabs("hola");
    expect(pcm).toBeInstanceOf(Buffer);
    expect(pcm!.length).toBe(ulaw.length * 2); // PCM16 = 2 bytes/muestra
  });

  it("4xx del proveedor -> null (no rompe la llamada)", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => ({ ok: false, status: 401, text: async () => "unauthorized" })) as any);
    expect(await synthesizeElevenLabs("hola")).toBeNull();
  });

  it("abort (barge-in) -> null silencioso", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => { const e = new Error("aborted"); e.name = "AbortError"; throw e; }) as any);
    expect(await synthesizeElevenLabs("hola")).toBeNull();
  });

  it("texto vacio -> null (no llama al proveedor)", async () => {
    const f = vi.fn();
    vi.stubGlobal("fetch", f as any);
    expect(await synthesizeElevenLabs("   ")).toBeNull();
    expect(f).not.toHaveBeenCalled();
  });
});
