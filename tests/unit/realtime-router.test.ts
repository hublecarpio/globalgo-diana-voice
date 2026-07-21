import { afterEach, describe, expect, it, vi } from "vitest";

// Modulos de los Agentes E y F (en paralelo): se mockean para verificar la
// logica del router contra los contratos sin depender de sus implementaciones.
vi.mock("../../src/modules/voice/flow-engine.js", () => ({
  FlowEngine: class {
    state = "GANCHO";
    constructor(public ctx: unknown) {}
    onCallStart() {
      return { actions: [], state: "GANCHO" };
    }
    onIntent() {
      return { actions: [], state: "GANCHO" };
    }
    onSilence() {
      return { actions: [], state: "GANCHO" };
    }
  }
}));
vi.mock("../../src/modules/scripts/script.service.js", () => ({
  prismaScriptRepository: {
    getActiveBlock: vi.fn(async () => null),
    markUsed: vi.fn(async () => undefined)
  }
}));
vi.mock("../../src/modules/voice/openai-audio.service.js", () => ({
  synthesizeSpeech: vi.fn(async () => ({ audioBase64: Buffer.from("tts").toString("base64") }))
}));

import type { FlowAction, FlowEngineApi, FlowResult } from "../../src/modules/voice/flow.types.js";
import {
  INTENT_NAMES,
  applyFlowActions,
  applyRouterVars,
  buildFlowCustomerContext,
  buildFlowSessionConfig,
  buildFlowVars,
  buildRouterInstructions,
  createFlowMetrics,
  createRealtimeFlowRouter,
  fallbackTextForKey,
  isFlowMode,
  normalizeIntentName,
  parseValidateIdentityOutput,
  routerToolDefinitions,
  spokenNameOf,
  type FlowActionDeps,
  type FlowRouterHost
} from "../../src/modules/voice/realtime-router.js";

const PCM = Buffer.from([1, 2, 3, 4]);

function makeSession(customerOverrides: Record<string, unknown> = {}) {
  return {
    id: "s1",
    callId: "call1",
    customer: {
      id: "c1",
      fullName: "Luis Ramirez Diaz",
      birthDate: new Date("1990-05-12T05:00:00Z"),
      currentOverdueInstallments: 3,
      weeklyInstallmentAmount: "250",
      totalOverdueAmount: "750",
      brokenPromisesCount: 2,
      trustVoteUsed: false,
      delinquencyStage: 2,
      ...customerOverrides
    }
  };
}

function makeDeps(overrides: Partial<FlowActionDeps> = {}): FlowActionDeps {
  return {
    customerId: "c1",
    vars: { Nombre: "Luis" },
    getActiveBlock: vi.fn(async () => null),
    markUsed: vi.fn(async () => undefined),
    fallbackText: vi.fn(() => null),
    synthesize: vi.fn(async () => PCM),
    enqueuePcm: vi.fn(),
    runTool: vi.fn(async () => ({ output: "{}" })),
    persistDianaText: vi.fn(async () => undefined),
    persistToolTurn: vi.fn(async () => undefined),
    onIdentityValidated: vi.fn(async () => [] as FlowAction[]),
    requestEnd: vi.fn(),
    metrics: createFlowMetrics(),
    log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    ...overrides
  };
}

function makeHost(overrides: Partial<FlowRouterHost> = {}): FlowRouterHost {
  return {
    enqueuePcm: vi.fn(),
    flushPlayback: vi.fn(),
    playbackBusy: vi.fn(() => false),
    sendEvent: vi.fn(),
    runTool: vi.fn(async () => ({ output: "{}" })),
    persistDianaText: vi.fn(async () => undefined),
    persistToolTurn: vi.fn(async () => undefined),
    requestEnd: vi.fn(),
    log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    ...overrides
  };
}

function makeEngine(onIntent?: (intent: { name: string; slots?: Record<string, unknown> }) => FlowResult): FlowEngineApi {
  return {
    state: "GANCHO",
    onCallStart: vi.fn(() => ({ actions: [{ type: "play", key: "t2.opener" }] as FlowAction[], state: "GANCHO" })),
    onIntent: vi.fn(onIntent ?? (() => ({ actions: [{ type: "none" }] as FlowAction[], state: "VALIDACION" }))),
    onSilence: vi.fn(() => ({ actions: [] as FlowAction[], state: "GANCHO" }))
  } as unknown as FlowEngineApi;
}

const repoHit = (text = "hola bloque", variant = 2) =>
  vi.fn(async () => ({
    block: {
      id: "b1",
      key: "t2.opener",
      stage: 2,
      etapa: "GANCHO",
      variant,
      text,
      audioPath: "x.wav",
      audioStatus: "RENDERED" as const,
      active: true
    },
    pcm: PCM
  }));

afterEach(() => {
  vi.useRealTimers();
  vi.clearAllMocks();
});

describe("modo generative intacto", () => {
  it("isFlowMode es false con el default VOICE_ORCHESTRATION_MODE=generative", () => {
    expect(isFlowMode()).toBe(false);
  });
});

describe("configuracion del router", () => {
  it("session config de flow: solo texto, tool unica clasificar, tool_choice auto y mismo audio input", () => {
    const audioInput = { format: { type: "audio/pcmu" } };
    const config = buildFlowSessionConfig(makeSession(), audioInput) as any;
    expect(config.output_modalities).toEqual(["text"]);
    expect(config.audio).toEqual({ input: audioInput });
    expect(config.tools).toHaveLength(1);
    expect(config.tools[0].name).toBe("clasificar");
    expect(config.tool_choice).toBe("auto");
    expect(config.instructions).toContain("clasificar");
  });

  it("la tool clasificar enumera los 24 intents del contrato", () => {
    const [tool] = routerToolDefinitions() as any[];
    expect(tool.parameters.properties.intent.enum).toEqual([...INTENT_NAMES]);
    expect(INTENT_NAMES).toHaveLength(24);
  });

  it("el prompt del clasificador exige clasificar siempre y protege la identidad no validada", () => {
    const prompt = buildRouterInstructions(makeSession());
    expect(prompt).toContain("SIEMPRE");
    expect(prompt).toContain("PREGUNTA_LIBRE");
    expect(prompt).toContain("respuestaSugerida");
    expect(prompt).toContain("identidadValidada es false");
    for (const intent of INTENT_NAMES) expect(prompt).toContain(intent);
  });

  it("normalizeIntentName cae a INAUDIBLE ante nombres desconocidos", () => {
    expect(normalizeIntentName("PROMESA")).toBe("PROMESA");
    expect(normalizeIntentName("promesa")).toBe("PROMESA");
    expect(normalizeIntentName("CUALQUIERA")).toBe("INAUDIBLE");
    expect(normalizeIntentName(undefined)).toBe("INAUDIBLE");
  });
});

describe("buildFlowCustomerContext", () => {
  it("mapea el snapshot con tramo efectivo por cuotas y birthDate ISO", () => {
    const ctx = buildFlowCustomerContext(makeSession());
    expect(ctx).toEqual({
      customerId: "c1",
      firstName: "Luis",
      stage: 2,
      birthDate: "1990-05-12",
      weeklyInstallmentAmount: 250,
      totalOverdueAmount: 750,
      currentOverdueInstallments: 3,
      brokenPromisesCount: 2,
      trustVoteUsed: false
    });
  });

  it("regla de tramo: 1 -> 1, 2-4 -> 2, 5-7 -> 3, 8+ -> 4", () => {
    for (const [overdue, stage] of [[1, 1], [4, 2], [6, 3], [9, 4]] as const) {
      expect(buildFlowCustomerContext(makeSession({ currentOverdueInstallments: overdue })).stage).toBe(stage);
    }
  });

  it("firstName usa la logica spokenNameOf (Iam -> señor Apellido)", () => {
    expect(spokenNameOf("Iam Carpio")).toBe("señor Carpio");
    expect(buildFlowCustomerContext(makeSession({ fullName: "Iam Carpio" })).firstName).toBe("señor Carpio");
  });

  it("sin cliente devuelve contexto vacio seguro", () => {
    expect(buildFlowCustomerContext({}).customerId).toBeNull();
  });
});

describe("buildFlowVars / applyRouterVars", () => {
  it("vars habladas: N, Monto y MontoTotal en palabras; fecha desde slots de promesa", () => {
    const ctx = buildFlowCustomerContext(makeSession());
    const vars = buildFlowVars(ctx, { fecha: "el viernes", monto: 300 });
    expect(vars).toEqual({
      Nombre: "Luis",
      N: "tres",
      Monto: "doscientos cincuenta soles",
      MontoTotal: "setecientos cincuenta soles",
      fecha: "el viernes",
      monto: "trescientos soles"
    });
  });

  it("applyRouterVars reemplaza [Var] y placeholders heredados del guion", () => {
    const out = applyRouterVars("Hola [Nombre], pagas [MONTO_PROMETIDO] el [FECHA_PROMETIDA]", {
      Nombre: "Luis",
      monto: "trescientos soles",
      fecha: "el viernes"
    });
    expect(out).toBe("Hola Luis, pagas trescientos soles el el viernes");
  });
});

describe("fallbackTextForKey", () => {
  it("bloques globales usan el texto canonico con vars", () => {
    expect(fallbackTextForKey("g.te_escucho", makeSession(), {})).toBe("Sí, te escucho.");
    expect(fallbackTextForKey("g.enfermo", makeSession(), { Nombre: "Luis" })).toContain("Luis, lamento mucho");
  });

  it("bloques de tramo salen de stage.strategy con los datos del cliente", () => {
    const text = fallbackTextForKey("t2.situacion", makeSession(), {});
    expect(text).toContain("tres cuotas vencidas");
    const opener = fallbackTextForKey("t2.opener", makeSession(), {});
    expect(opener).toContain("Luis");
  });

  it("clave desconocida o sin cliente devuelve null", () => {
    expect(fallbackTextForKey("t2.inexistente", makeSession(), {})).toBeNull();
    expect(fallbackTextForKey("t2.opener", {}, {})).toBeNull();
  });
});

describe("applyFlowActions", () => {
  it("play con repo hit: encola pcm, markUsed y persiste el texto del bloque", async () => {
    const deps = makeDeps({ getActiveBlock: repoHit("texto del bloque", 3) });
    const { spoke } = await applyFlowActions([{ type: "play", key: "t2.opener" }], deps);
    expect(spoke).toBe(true);
    expect(deps.getActiveBlock).toHaveBeenCalledWith("t2.opener", { customerId: "c1", vars: deps.vars });
    expect(deps.enqueuePcm).toHaveBeenCalledWith(PCM);
    expect(deps.markUsed).toHaveBeenCalledWith("c1", "t2.opener", 3);
    expect(deps.persistDianaText).toHaveBeenCalledWith("texto del bloque");
    expect(deps.metrics.blocksPlayed).toBe(1);
    expect(deps.metrics.fallbackSynth).toBe(0);
  });

  it("play sin audio renderizado: FALLBACK sintetiza el texto de contingencia", async () => {
    const deps = makeDeps({ fallbackText: vi.fn(() => "texto contingencia") });
    const { spoke } = await applyFlowActions([{ type: "play", key: "g.sigues_ahi" }], deps);
    expect(spoke).toBe(true);
    expect(deps.synthesize).toHaveBeenCalledWith("texto contingencia");
    expect(deps.enqueuePcm).toHaveBeenCalledWith(PCM);
    expect(deps.persistDianaText).toHaveBeenCalledWith("texto contingencia");
    expect(deps.metrics.fallbackSynth).toBe(1);
    expect(deps.metrics.blocksPlayed).toBe(0);
  });

  it("play sin audio ni texto de contingencia: loguea error y no encola", async () => {
    const deps = makeDeps();
    const { spoke } = await applyFlowActions([{ type: "play", key: "x.y" }], deps);
    expect(spoke).toBe(false);
    expect(deps.enqueuePcm).not.toHaveBeenCalled();
    expect(deps.log.error).toHaveBeenCalled();
  });

  it("play con fallback pero sintesis caida: loguea error", async () => {
    const deps = makeDeps({ fallbackText: vi.fn(() => "algo"), synthesize: vi.fn(async () => null) });
    await applyFlowActions([{ type: "play", key: "g.robot" }], deps);
    expect(deps.enqueuePcm).not.toHaveBeenCalled();
    expect(deps.log.error).toHaveBeenCalled();
  });

  it("speakText sintetiza, encola y persiste", async () => {
    const deps = makeDeps();
    const { spoke } = await applyFlowActions([{ type: "speakText", text: "una frase" }], deps);
    expect(spoke).toBe(true);
    expect(deps.synthesize).toHaveBeenCalledWith("una frase");
    expect(deps.enqueuePcm).toHaveBeenCalledWith(PCM);
    expect(deps.persistDianaText).toHaveBeenCalledWith("una frase");
  });

  it("tool validate_identity valida reinyecta ACEPTA y ejecuta las acciones de seguimiento", async () => {
    const onIdentityValidated = vi.fn(async (valid: boolean) =>
      (valid ? [{ type: "play", key: "t2.situacion" }] : []) as FlowAction[]);
    const deps = makeDeps({
      runTool: vi.fn(async () => ({ output: JSON.stringify({ valid: true }) })),
      getActiveBlock: repoHit("situacion", 1),
      onIdentityValidated
    });
    const { spoke } = await applyFlowActions(
      [{ type: "tool", name: "validate_identity", args: { birth_date: "12 de mayo de 1990" } }],
      deps
    );
    expect(deps.runTool).toHaveBeenCalledWith("validate_identity", { birth_date: "12 de mayo de 1990" });
    expect(onIdentityValidated).toHaveBeenCalledWith(true);
    expect(deps.enqueuePcm).toHaveBeenCalledWith(PCM); // el bloque de seguimiento sono
    expect(deps.persistToolTurn).toHaveBeenCalledWith("validate_identity");
    expect(spoke).toBe(true);
  });

  it("tool validate_identity invalida reinyecta RECHAZA", async () => {
    const deps = makeDeps({ runTool: vi.fn(async () => ({ output: JSON.stringify({ valid: false }) })) });
    await applyFlowActions([{ type: "tool", name: "validate_identity", args: {} }], deps);
    expect(deps.onIdentityValidated).toHaveBeenCalledWith(false);
  });

  it("tool con endCall drena via requestEnd (afterFarewell)", async () => {
    const deps = makeDeps({ runTool: vi.fn(async () => ({ output: "{}", endCall: "hangup" as const })) });
    await applyFlowActions([{ type: "tool", name: "finalizar_llamada", args: {} }], deps);
    expect(deps.requestEnd).toHaveBeenCalledWith("hangup");
  });

  it("acciones hangup y transfer reutilizan requestEnd", async () => {
    const deps = makeDeps();
    await applyFlowActions([{ type: "hangup" }], deps);
    expect(deps.requestEnd).toHaveBeenCalledWith("hangup");
    await applyFlowActions([{ type: "transfer" }], deps);
    expect(deps.requestEnd).toHaveBeenCalledWith("transfer");
  });

  it("parseValidateIdentityOutput tolera salidas invalidas", () => {
    expect(parseValidateIdentityOutput(JSON.stringify({ valid: true }))).toBe(true);
    expect(parseValidateIdentityOutput(JSON.stringify({ valid: false }))).toBe(false);
    expect(parseValidateIdentityOutput("no-json")).toBe(false);
  });
});

describe("RealtimeFlowRouter", () => {
  it("onCallStart reproduce el opener pre-renderizado del engine", async () => {
    const host = makeHost();
    const engine = makeEngine();
    const router = createRealtimeFlowRouter(makeSession(), host, {
      engine,
      repo: { getActiveBlock: repoHit("gancho", 1), markUsed: vi.fn(async () => undefined) },
      synthesize: vi.fn(async () => PCM)
    });
    await router.onCallStart();
    expect(engine.onCallStart).toHaveBeenCalled();
    expect(host.enqueuePcm).toHaveBeenCalledWith(PCM);
    expect(router.summary().blocksPlayed).toBe(1);
    router.dispose();
  });

  it("clasificar responde con function_call_output (estado) y sin response.create", async () => {
    const host = makeHost();
    const engine = makeEngine();
    const router = createRealtimeFlowRouter(makeSession(), host, {
      engine,
      repo: { getActiveBlock: vi.fn(async () => null), markUsed: vi.fn(async () => undefined) },
      synthesize: vi.fn(async () => PCM)
    });
    await router.onFunctionCall({ name: "clasificar", call_id: "fc1", arguments: JSON.stringify({ intent: "TITULAR_SI" }) });
    expect(engine.onIntent).toHaveBeenCalledWith({ name: "TITULAR_SI", slots: {} });
    const events = (host.sendEvent as any).mock.calls.map((c: any[]) => c[0]);
    expect(events).toHaveLength(1);
    expect(events[0].type).toBe("conversation.item.create");
    expect(events[0].item.type).toBe("function_call_output");
    expect(events[0].item.call_id).toBe("fc1");
    expect(JSON.parse(events[0].item.output)).toEqual({ ok: true, estado: "VALIDACION", identidadValidada: false });
    router.dispose();
  });

  it("PROMESA guarda slots y los pasa como vars a los siguientes bloques", async () => {
    const host = makeHost();
    const getActiveBlock = vi.fn(async (_key: string, _opts?: { customerId?: string | null; vars?: Record<string, string> }) => null);
    const engine = makeEngine(() => ({ actions: [{ type: "play", key: "t2.cierre" }], state: "CIERRE" }));
    const router = createRealtimeFlowRouter(makeSession(), host, {
      engine,
      repo: { getActiveBlock, markUsed: vi.fn(async () => undefined) },
      synthesize: vi.fn(async () => PCM)
    });
    await router.onFunctionCall({
      name: "clasificar",
      call_id: "fc2",
      arguments: JSON.stringify({ intent: "PROMESA", slots: { fecha: "el viernes", monto: 300 } })
    });
    const opts = getActiveBlock.mock.calls[0]?.[1] as any;
    expect(opts.customerId).toBe("c1");
    expect(opts.vars.fecha).toBe("el viernes");
    expect(opts.vars.monto).toBe("trescientos soles");
    router.dispose();
  });

  it("PREGUNTA_LIBRE: si el engine no habla, DIANA dice la respuestaSugerida sintetizada", async () => {
    const host = makeHost();
    const synthesize = vi.fn(async () => PCM);
    const engine = makeEngine(() => ({ actions: [{ type: "none" }], state: "SITUACION" }));
    const router = createRealtimeFlowRouter(makeSession(), host, {
      engine,
      repo: { getActiveBlock: vi.fn(async () => null), markUsed: vi.fn(async () => undefined) },
      synthesize
    });
    await router.onFunctionCall({
      name: "clasificar",
      call_id: "fc3",
      arguments: JSON.stringify({
        intent: "PREGUNTA_LIBRE",
        slots: { texto: "¿esto me afecta en Infocorp?", respuestaSugerida: "Ponerte al día te ayuda a cuidar tu historial, Luis." }
      })
    });
    expect(synthesize).toHaveBeenCalledWith("Ponerte al día te ayuda a cuidar tu historial, Luis.");
    expect(host.enqueuePcm).toHaveBeenCalledWith(PCM);
    expect(host.persistDianaText).toHaveBeenCalledWith("Ponerte al día te ayuda a cuidar tu historial, Luis.");
    router.dispose();
  });

  it("intent desconocido se normaliza a INAUDIBLE", async () => {
    const host = makeHost();
    const engine = makeEngine();
    const router = createRealtimeFlowRouter(makeSession(), host, {
      engine,
      repo: { getActiveBlock: vi.fn(async () => null), markUsed: vi.fn(async () => undefined) },
      synthesize: vi.fn(async () => PCM)
    });
    await router.onFunctionCall({ name: "clasificar", call_id: "fc4", arguments: JSON.stringify({ intent: "COSA_RARA" }) });
    expect(engine.onIntent).toHaveBeenCalledWith({ name: "INAUDIBLE", slots: {} });
    router.dispose();
  });

  it("validate_identity valida: reinyecta ACEPTA al engine y marca identidadValidada", async () => {
    const host = makeHost({
      runTool: vi.fn(async () => ({ output: JSON.stringify({ valid: true }) }))
    });
    const onIntent = vi.fn((intent: any): FlowResult => {
      if (intent.name === "FECHA_NACIMIENTO") {
        return { actions: [{ type: "tool", name: "validate_identity", args: { birth_date: String(intent.slots?.fecha ?? "") } }], state: "VALIDACION" };
      }
      return { actions: [{ type: "play", key: "t2.situacion" }], state: "SITUACION" };
    });
    const engine = makeEngine();
    (engine.onIntent as any) = onIntent;
    const router = createRealtimeFlowRouter(makeSession(), host, {
      engine,
      repo: { getActiveBlock: repoHit("situacion", 1), markUsed: vi.fn(async () => undefined) },
      synthesize: vi.fn(async () => PCM)
    });
    await router.onFunctionCall({
      name: "clasificar",
      call_id: "fc5",
      arguments: JSON.stringify({ intent: "FECHA_NACIMIENTO", slots: { fecha: "doce de mayo del noventa" } })
    });
    expect(host.runTool).toHaveBeenCalledWith("validate_identity", { birth_date: "doce de mayo del noventa" });
    expect(onIntent).toHaveBeenCalledWith({ name: "ACEPTA", slots: { origen: "validate_identity", valido: true } });
    expect(host.enqueuePcm).toHaveBeenCalledWith(PCM); // t2.situacion sono tras validar
    expect(router.summary().identidadValidada).toBe(true);
    router.dispose();
  });

  it("barge-in: si el cliente habla mientras suena un bloque se hace flush del player", async () => {
    const host = makeHost({ playbackBusy: vi.fn(() => true) });
    const router = createRealtimeFlowRouter(makeSession(), host, {
      engine: makeEngine(),
      repo: { getActiveBlock: vi.fn(async () => null), markUsed: vi.fn(async () => undefined) },
      synthesize: vi.fn(async () => PCM)
    });
    router.onSpeechStarted();
    expect(host.flushPlayback).toHaveBeenCalledTimes(1);
    expect(router.summary().bargeIns).toBe(1);
    router.dispose();
  });

  it("silencios: 5s tras terminar de reproducir -> onSilence(1); +5s -> onSilence(2) y no mas", async () => {
    vi.useFakeTimers();
    const host = makeHost();
    const engine = makeEngine();
    (engine.onCallStart as any) = vi.fn(() => ({ actions: [], state: "GANCHO" }));
    const router = createRealtimeFlowRouter(makeSession(), host, {
      engine,
      repo: { getActiveBlock: vi.fn(async () => null), markUsed: vi.fn(async () => undefined) },
      synthesize: vi.fn(async () => PCM)
    });
    await router.onCallStart();
    await vi.advanceTimersByTimeAsync(6_000);
    expect(engine.onSilence).toHaveBeenCalledWith(1);
    await vi.advanceTimersByTimeAsync(6_000);
    expect(engine.onSilence).toHaveBeenCalledWith(2);
    await vi.advanceTimersByTimeAsync(20_000);
    expect((engine.onSilence as any).mock.calls).toHaveLength(2);
    router.dispose();
  });

  it("el contador de silencio se reinicia cuando el cliente habla", async () => {
    vi.useFakeTimers();
    const host = makeHost();
    const engine = makeEngine();
    (engine.onCallStart as any) = vi.fn(() => ({ actions: [], state: "GANCHO" }));
    const router = createRealtimeFlowRouter(makeSession(), host, {
      engine,
      repo: { getActiveBlock: vi.fn(async () => null), markUsed: vi.fn(async () => undefined) },
      synthesize: vi.fn(async () => PCM)
    });
    await router.onCallStart();
    await vi.advanceTimersByTimeAsync(4_000);
    router.onSpeechStarted(); // el cliente hablo: reinicia
    await vi.advanceTimersByTimeAsync(4_000);
    expect(engine.onSilence).not.toHaveBeenCalled();
    router.dispose();
  });

  it("onResponseDone extrae clasificar no procesado y dedupe por call_id", async () => {
    const host = makeHost();
    const engine = makeEngine();
    const router = createRealtimeFlowRouter(makeSession(), host, {
      engine,
      repo: { getActiveBlock: vi.fn(async () => null), markUsed: vi.fn(async () => undefined) },
      synthesize: vi.fn(async () => PCM)
    });
    await router.onFunctionCall({ name: "clasificar", call_id: "dup1", arguments: JSON.stringify({ intent: "ACEPTA" }) });
    await router.onResponseDone({
      response: {
        output: [
          { type: "function_call", name: "clasificar", call_id: "dup1", arguments: JSON.stringify({ intent: "ACEPTA" }) },
          { type: "function_call", name: "clasificar", call_id: "nuevo1", arguments: JSON.stringify({ intent: "RECHAZA" }) }
        ]
      }
    });
    const intents = (engine.onIntent as any).mock.calls.map((c: any[]) => c[0].name);
    expect(intents).toEqual(["ACEPTA", "RECHAZA"]);
    expect(router.summary().intents).toBe(2);
    router.dispose();
  });

  it("respuesta con output pero sin clasificar cuenta como unclassified", async () => {
    const host = makeHost();
    const router = createRealtimeFlowRouter(makeSession(), host, {
      engine: makeEngine(),
      repo: { getActiveBlock: vi.fn(async () => null), markUsed: vi.fn(async () => undefined) },
      synthesize: vi.fn(async () => PCM)
    });
    await router.onCallStart();
    await router.onResponseDone({ response: { output: [{ type: "message", content: [] }] } });
    expect(router.summary().unclassified).toBe(1);
    router.dispose();
  });
});
