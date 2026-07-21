import { beforeEach, describe, expect, it, vi } from "vitest";

const customer = {
  fullName: "Luis Del Carpio",
  currentOverdueInstallments: 3,
  weeklyInstallmentAmount: "320.00",
  totalOverdueAmount: "960.00",
  delinquencyStage: 2
};

describe("OpenAI cognitive voice provider", () => {
  beforeEach(() => {
    vi.resetModules();
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    vi.stubEnv("NODE_ENV", "development");
    vi.stubEnv("OPENAI_API_KEY", "test-openai-key");
    vi.stubEnv("OPENAI_LLM_MODEL", "gpt-4.1-mini");
    vi.stubEnv("OPENAI_LLM_TIMEOUT_MS", "8000");
  });

  it("consults OpenAI even for an audio check and sends conversation memory", async () => {
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({
      output_text: JSON.stringify({
        text: "Si Luis, te escucho. Dime que dificultad tienes y la resolvemos desde ahi.",
        intent: "OTRO",
        confidence: 0.94
      })
    }), {
      status: 200,
      headers: { "content-type": "application/json", "x-request-id": "req_voice_1" }
    }));
    vi.stubGlobal("fetch", fetchMock);
    const { OpenAiVoiceProvider } = await import("../../src/modules/voice/voice-provider.js");

    const provider = new OpenAiVoiceProvider();
    const result = await provider.generate({
      customer,
      transcript: [{ speaker: "CUSTOMER", inputText: "No pude pagar ayer", outputText: "Te entiendo, revisemos que puedes abonar hoy." }],
      userText: "alo"
    });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    const body = JSON.parse(String(init.body));
    expect(body.store).toBe(false);
    expect(body.text.format).toEqual(expect.objectContaining({ type: "json_schema", strict: true }));
    expect(body.input).toEqual(expect.arrayContaining([
      { role: "user", content: "No pude pagar ayer" },
      { role: "assistant", content: "Te entiendo, revisemos que puedes abonar hoy." },
      { role: "user", content: "alo" }
    ]));
    expect(result).toEqual(expect.objectContaining({
      provider: "openai",
      model: "gpt-4.1-mini",
      requestId: "req_voice_1",
      intent: "OTRO"
    }));
  });

  it("still asks OpenAI but enforces the paid-claim business rule", async () => {
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({
      output_text: JSON.stringify({ text: "Perfecto, paga ahora.", intent: "PAGA_AHORA", confidence: 0.7 })
    }), { status: 200, headers: { "content-type": "application/json" } }));
    vi.stubGlobal("fetch", fetchMock);
    const { OpenAiVoiceProvider } = await import("../../src/modules/voice/voice-provider.js");

    const result = await new OpenAiVoiceProvider().generate({ customer, transcript: [], userText: "ok ya pague" });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(result.intent).toBe("YA_PAGO");
    expect(result.toolAction.name).toBe("register_payment_claim");
    expect(result.text).toContain("lo voy a verificar");
  });

  it("records a visible fallback reason when OpenAI is unavailable", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response("rate limited", { status: 429 })));
    const { OpenAiVoiceProvider } = await import("../../src/modules/voice/voice-provider.js");
    const { getStageStrategy } = await import("../../src/modules/conversation/stage.strategy.js");

    // Con la situacion del tramo ya comunicada (identidad validada), un motivo de no pago
    // requiere respuesta libre del LLM; el 429 debe degradar a mock con motivo visible.
    const result = await new OpenAiVoiceProvider().generate({
      customer,
      transcript: [{ speaker: "DIANA", inputText: "12 de marzo de 1990", outputText: getStageStrategy(customer).situationScript }],
      userText: "no tengo plata, estoy sin trabajo"
    });

    expect(result.provider).toBe("mock");
    expect(result.fallbackReason).toBe("OPENAI_HTTP_429");
  });
});
