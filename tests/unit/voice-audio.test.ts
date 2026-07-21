import { beforeEach, describe, expect, it, vi } from "vitest";
import { MockVoiceProvider } from "../../src/modules/voice/voice-provider.js";

vi.mock("../../src/config/database.js", () => ({
  prisma: {
    paymentPromise: { create: vi.fn(async ({ data }: any) => ({ id: "promise-1", ...data })) },
    paymentClaim: { create: vi.fn(async ({ data }: any) => ({ id: "claim-1", ...data })) },
    humanEscalation: { create: vi.fn(async ({ data }: any) => ({ id: "escalation-1", ...data })) },
    customer: { update: vi.fn(async () => ({ id: "customer-1", doNotCall: true })) },
    call: { update: vi.fn(async () => ({ id: "call-1" })) }
  }
}));

vi.mock("../../src/modules/whatsapp/whatsapp.adapter.js", () => ({
  whatsappAdapter: { send: vi.fn(async () => ({ id: "wa-1" })) }
}));

describe("voice audio helpers", () => {
  beforeEach(() => {
    vi.unstubAllEnvs();
    vi.resetModules();
    vi.stubEnv("OPENAI_API_KEY", "test-key");
    vi.stubEnv("STT_PROVIDER", "openai");
    vi.stubEnv("TTS_PROVIDER", "openai");
  });

  it("wraps AudioSocket PCM as WAV before sending it to transcription", async () => {
    const fetchMock = vi.fn(async (_url: string, init: RequestInit) => {
      const form = init.body as FormData;
      const file = form.get("file") as File;
      const bytes = Buffer.from(await file.arrayBuffer());

      expect(file.name).toBe("audiosocket.wav");
      expect(file.type).toBe("audio/wav");
      expect(bytes.subarray(0, 4).toString("ascii")).toBe("RIFF");
      expect(bytes.subarray(8, 12).toString("ascii")).toBe("WAVE");
      expect(bytes.readUInt32LE(24)).toBe(8000);

      return new Response(JSON.stringify({ text: "puedo pagar manana" }), { status: 200 });
    });
    vi.stubGlobal("fetch", fetchMock);

    const { transcribePcm16leBase64 } = await import("../../src/modules/voice/openai-audio.service.js");
    const pcm = Buffer.alloc(320, 1);
    const result = await transcribePcm16leBase64({ audioBase64: pcm.toString("base64"), sampleRate: 8000 });

    expect(result.text).toBe("puedo pagar manana");
    expect(fetchMock).toHaveBeenCalledWith("https://api.openai.com/v1/audio/transcriptions", expect.objectContaining({ method: "POST" }));
  }, 15_000);

  it("can use Deepgram as the STT provider in the modular pipeline", async () => {
    vi.stubEnv("STT_PROVIDER", "deepgram");
    vi.stubEnv("DEEPGRAM_API_KEY", "dg-key");
    vi.stubEnv("DEEPGRAM_STT_MODEL", "nova-3");
    vi.stubEnv("DEEPGRAM_STT_LANGUAGE", "es");
    const fetchMock = vi.fn(async (url: string, init: RequestInit) => {
      expect(url).toContain("https://api.deepgram.com/v1/listen?");
      expect(url).toContain("model=nova-3");
      expect(url).toContain("language=es");
      expect(init.headers).toEqual(expect.objectContaining({ authorization: "Token dg-key" }));
      return new Response(JSON.stringify({
        results: { channels: [{ alternatives: [{ transcript: "si puedo pagar hoy", confidence: 0.94 }] }] }
      }), { status: 200 });
    });
    vi.stubGlobal("fetch", fetchMock);

    const { transcribeAudioBase64 } = await import("../../src/modules/voice/openai-audio.service.js");
    const result = await transcribeAudioBase64({
      audioBase64: Buffer.from("wav").toString("base64"),
      mimeType: "audio/wav"
    });

    expect(result.provider).toBe("deepgram");
    expect(result.text).toBe("si puedo pagar hoy");
  });

  it("can use Cartesia as the TTS provider and request raw 8k PCM for Asterisk", async () => {
    vi.stubEnv("TTS_PROVIDER", "cartesia");
    vi.stubEnv("CARTESIA_API_KEY", "cartesia-key");
    vi.stubEnv("CARTESIA_TTS_MODEL", "sonic-2");
    vi.stubEnv("CARTESIA_TTS_VOICE_ID", "voice-123");
    const fetchMock = vi.fn(async (_url: string, init: RequestInit) => {
      expect(_url).toBe("https://api.cartesia.ai/tts/bytes");
      expect(init.headers).toEqual(expect.objectContaining({
        authorization: "Bearer cartesia-key",
        "cartesia-version": "2025-04-16"
      }));
      const body = JSON.parse(String(init.body));
      expect(body.model_id).toBe("sonic-2");
      expect(body.voice.id).toBe("voice-123");
      expect(body.output_format).toEqual({ container: "raw", encoding: "pcm_s16le", sample_rate: 8000 });
      return new Response(Buffer.from([1, 2, 3, 4]), { status: 200 });
    });
    vi.stubGlobal("fetch", fetchMock);

    const { synthesizeSpeech } = await import("../../src/modules/voice/openai-audio.service.js");
    const result = await synthesizeSpeech({ text: "Hola, soy DIANA.", responseFormat: "pcm" });

    expect(result.provider).toBe("cartesia");
    expect((result as any).sampleRate).toBe(8000);
    expect(Buffer.from(result.audioBase64, "base64")).toEqual(Buffer.from([1, 2, 3, 4]));
  });

  it("reports the separated voice pipeline providers", async () => {
    vi.stubEnv("VOICE_PIPELINE_MODE", "modular");
    vi.stubEnv("STT_PROVIDER", "deepgram");
    vi.stubEnv("DEEPGRAM_API_KEY", "dg-key");
    vi.stubEnv("VOICE_MODE", "openai");
    vi.stubEnv("TTS_PROVIDER", "cartesia");
    vi.stubEnv("CARTESIA_API_KEY", "cartesia-key");
    vi.stubEnv("CARTESIA_TTS_VOICE_ID", "voice-123");

    const { getVoiceProviderStatus } = await import("../../src/modules/voice/openai-audio.service.js");
    const status = getVoiceProviderStatus();

    expect(status.pipelineMode).toBe("modular");
    expect(status.stt).toEqual(expect.objectContaining({ provider: "deepgram", configured: true }));
    expect(status.llm).toEqual(expect.objectContaining({ provider: "openai", configured: true }));
    expect(status.tts).toEqual(expect.objectContaining({ provider: "cartesia", configured: true }));
  });

  it("uses the built-in OpenAI realtime voice when no custom voice id is configured", async () => {
    vi.stubEnv("OPENAI_REALTIME_VOICE", "shimmer");
    vi.stubEnv("OPENAI_REALTIME_VOICE_ID", "");

    const { buildRealtimeOutputAudioConfig } = await import("../../src/modules/voice/realtime-session.js");
    const output = buildRealtimeOutputAudioConfig();

    expect(output.voice).toBe("shimmer");
  });

  it("uses an OpenAI custom voice id for realtime audio output when configured", async () => {
    vi.stubEnv("OPENAI_REALTIME_VOICE", "shimmer");
    vi.stubEnv("OPENAI_REALTIME_VOICE_ID", "voice_123abc");

    const { buildRealtimeOutputAudioConfig } = await import("../../src/modules/voice/realtime-session.js");
    const output = buildRealtimeOutputAudioConfig();

    expect(output.voice).toEqual({ id: "voice_123abc" });
  });

  it("downsamples realtime PCM output from 24kHz to 8kHz", async () => {
    vi.stubEnv("VOICE_REALTIME_OUTPUT_FORMAT", "pcm16");
    vi.stubEnv("VOICE_REALTIME_PCM_SAMPLE_RATE", "24000");
    const { resamplePcm16 } = await import("../../src/modules/voice/audio-processing.js");
    const pcm24k = Buffer.alloc(6 * 2);
    [300, 600, 900, -300, -600, -900].forEach((sample, index) => pcm24k.writeInt16LE(sample, index * 2));

    const pcm8k = resamplePcm16(pcm24k, 24000, 8000);

    expect(pcm8k.length).toBe(4);
    expect(pcm8k.readInt16LE(0)).toBe(600);
    expect(pcm8k.readInt16LE(2)).toBe(-600);
  }, 15_000);

  it("smooths chunk boundaries using the configured gain without clipping", async () => {
    const { smoothPcm16 } = await import("../../src/modules/voice/audio-processing.js");
    const input = Buffer.alloc(20);
    for (let index = 0; index < 10; index += 1) input.writeInt16LE(20_000, index * 2);

    const output = smoothPcm16(input, -20_000, 0.92);

    expect(output.readInt16LE(0)).toBeGreaterThan(-20_000);
    expect(output.readInt16LE(0)).toBeLessThan(18_400);
    expect(output.readInt16LE(18)).toBe(18_400);
  });
});

describe("modular Diana dialogue", () => {
  const customer = {
    fullName: "Luis Del Carpio",
    birthDate: "1990-01-15",
    currentOverdueInstallments: 3,
    weeklyInstallmentAmount: "320.00",
    totalOverdueAmount: "960.00",
    delinquencyStage: 2
  };

  it("asks for the birth date first and reveals no financial data before validation", async () => {
    const provider = new MockVoiceProvider();
    const result = await provider.generate({ customer, transcript: [], userText: "alo" });

    expect(result.text).toContain("fecha de nacimiento");
    expect(result.text).not.toContain("cuotas");
    expect(result.text).not.toMatch(/S\/|960|soles/);
  });

  it("reveals the situation in installments only after the birth date matches", async () => {
    const provider = new MockVoiceProvider();
    const result = await provider.generate({
      customer,
      transcript: [{ speaker: "DIANA", inputText: null, outputText: "Antes de seguir, ¿me confirmas tu fecha de nacimiento por favor?" }],
      userText: "quince de enero de mil novecientos noventa"
    });

    expect(result.intent).toBe("IDENTIDAD_VALIDADA");
    expect(result.text).toContain("tres cuotas vencidas");
    expect(result.text).not.toMatch(/S\/|960\.00/);
  });

  it("closes with crossed-data wording and reveals nothing when the birth date does not match", async () => {
    const provider = new MockVoiceProvider();
    const result = await provider.generate({
      customer,
      transcript: [{ speaker: "DIANA", inputText: null, outputText: "Antes de seguir, ¿me confirmas tu fecha de nacimiento por favor?" }],
      userText: "doce de marzo de mil novecientos ochenta"
    });

    expect(result.intent).toBe("IDENTIDAD_NO_VALIDADA");
    expect(result.text).toContain("datos cruzados");
    expect(result.text).not.toContain("cuotas");
    expect(result.text).not.toMatch(/S\/|960|soles/);
  });

  it("does not restart the greeting once the conversation already has turns", async () => {
    const provider = new MockVoiceProvider();
    const result = await provider.generate({
      customer,
      transcript: [{ speaker: "CUSTOMER", inputText: "hola", outputText: "Si Luis, te escucho." }],
      userText: "bueno ok"
    });

    expect(result.text).toContain("Perfecto Luis");
    expect(result.text).not.toContain("Hola Luis");
    expect(result.text).not.toMatch(/S\/|960\.00/);
  });

  it("does not repeat the amount when the customer only checks audio after amount was said", async () => {
    const provider = new MockVoiceProvider();
    const result = await provider.generate({
      customer,
      transcript: [{ speaker: "CUSTOMER", inputText: "si", outputText: "Hola Luis, tienes tres cuotas vencidas por novecientos sesenta soles." }],
      userText: "hola"
    });

    expect(result.text).toContain("Si Luis, te escucho");
    expect(result.text).not.toContain("novecientos sesenta soles");
    expect(result.text).not.toContain("tres cuotas");
  });

  it("treats ok ya pague as a payment claim instead of continuing collection", async () => {
    const provider = new MockVoiceProvider();
    const result = await provider.generate({
      customer,
      transcript: [{ speaker: "CUSTOMER", inputText: "hola", outputText: "Hola Luis, tienes tres cuotas vencidas por novecientos sesenta soles." }],
      userText: "ok ya pague"
    });

    expect(result.intent).toBe("YA_PAGO");
    expect(result.toolAction.name).toBe("register_payment_claim");
    expect(result.text).toContain("lo voy a verificar");
    expect(result.text).toContain("te vuelvo a contactar");
    expect(result.text).not.toContain("Te envio el enlace");
    expect(result.text).not.toContain("hagamos el pago ahora");
  });
});

describe("executeToolAction deferred whatsapp (optimistic tools)", () => {
  const session = {
    customer: {
      id: "customer-1",
      fullName: "Luis Del Carpio",
      phonePrimary: "999999999",
      phoneWhatsapp: "999999999",
      weeklyInstallmentAmount: "250.00",
      delinquencyStage: 2
    },
    call: { id: "call-1" }
  };

  async function loadModules() {
    const { executeToolAction } = await import("../../src/modules/voice/voice-orchestrator.service.js");
    const { whatsappAdapter } = await import("../../src/modules/whatsapp/whatsapp.adapter.js");
    const sendMock = whatsappAdapter.send as unknown as ReturnType<typeof vi.fn>;
    sendMock.mockClear();
    return { executeToolAction, sendMock };
  }

  it("keeps the legacy blocking behavior by default (awaits whatsapp send)", async () => {
    const { executeToolAction, sendMock } = await loadModules();
    sendMock.mockResolvedValueOnce({ id: "wa-sync" });

    const result: any = await executeToolAction(
      { name: "send_payment_link", payload: { channel: "WHATSAPP" } } as any,
      session,
      ""
    );

    expect(sendMock).toHaveBeenCalledTimes(1);
    expect(result.whatsapp).toEqual({ id: "wa-sync" });
  });

  it("returns immediately with queued whatsapp when defer is true, without awaiting delivery", async () => {
    const { executeToolAction, sendMock } = await loadModules();
    let resolveSend!: (value: unknown) => void;
    sendMock.mockReturnValueOnce(new Promise((resolve) => { resolveSend = resolve; }));

    const result: any = await executeToolAction(
      { name: "send_payment_link", payload: { channel: "WHATSAPP" } } as any,
      session,
      "",
      { defer: true }
    );

    // resolved while the whatsapp promise is still pending: no dead air on the call
    expect(result.whatsapp).toEqual({ queued: true });
    expect(sendMock).toHaveBeenCalledTimes(1);
    resolveSend({ id: "wa-late" });
  });

  it("still awaits the fast DB write for promises and only defers the whatsapp send", async () => {
    const { executeToolAction, sendMock } = await loadModules();
    sendMock.mockRejectedValueOnce(new Error("whatsapp down"));

    const result: any = await executeToolAction(
      { name: "register_promise", payload: { amount: 250, promisedDate: "2026-07-22", reason: "test" } } as any,
      session,
      "",
      { defer: true }
    );

    expect(result.promise.id).toBe("promise-1");
    expect(result.whatsapp).toEqual({ queued: true });
    // the rejected send is caught and logged in background; flush microtasks so it never surfaces
    await new Promise((resolve) => setImmediate(resolve));
  });

  it("defers the proof-request whatsapp for payment claims too", async () => {
    const { executeToolAction, sendMock } = await loadModules();
    let resolveSend!: (value: unknown) => void;
    sendMock.mockReturnValueOnce(new Promise((resolve) => { resolveSend = resolve; }));

    const result: any = await executeToolAction(
      { name: "register_payment_claim", payload: { reason: "dice que ya pago", proofRequired: true } } as any,
      session,
      "",
      { defer: true }
    );

    expect(result.claim.id).toBe("claim-1");
    expect(result.whatsapp).toEqual({ queued: true });
    resolveSend({ id: "wa-late" });
  });
});
