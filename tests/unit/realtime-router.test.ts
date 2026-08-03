import { afterEach, describe, expect, it, vi } from "vitest";

// Modulos de los Agentes E y F (en paralelo): se mockea la CLASE FlowEngine para
// verificar la logica del router contra los contratos sin depender de su
// implementacion; parsePromiseDate (funcion pura) se conserva real porque el
// normalizador de fechas del router se apoya en ella.
vi.mock("../../src/modules/voice/flow-engine.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../src/modules/voice/flow-engine.js")>();
  return {
    ...actual,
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
  };
});
const renderTextToPcmMock = vi.hoisted(() =>
  vi.fn(async (text: string) => ({ pcm: Buffer.from(`render:${text}`, "utf8"), voice: "voz-clonada" })));
vi.mock("../../src/modules/scripts/script.service.js", () => ({
  prismaScriptRepository: {
    getActiveBlock: vi.fn(async () => null),
    markUsed: vi.fn(async () => undefined)
  },
  renderTextToPcm: renderTextToPcmMock,
  applyScriptVars: (text: string, vars: Record<string, string>) =>
    Object.entries(vars ?? {}).reduce((acc, [key, value]) => acc.split(`[${key}]`).join(value), text)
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
  normalizeScheduledAtArg,
  normalizeSpokenDateTime,
  normalizeToolArgs,
  parseValidateIdentityOutput,
  routerToolDefinitions,
  spokenDateOf,
  spokenNameOf,
  toolOutputFailed,
  type FlowActionDeps,
  type FlowRouterHost
} from "../../src/modules/voice/realtime-router.js";
import type { ToolClaim, ToolExecutionStore } from "../../src/modules/voice/tool-idempotency.js";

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
  // El mock actualiza `state` al despachar (como el FlowEngine real): el ack de la
  // clasificacion se emite DESPUES de dispatch con el estado fresco (hallazgo 7).
  const engine: any = {
    state: "GANCHO",
    onCallStart: vi.fn(() => ({ actions: [{ type: "play", key: "t2.opener" }] as FlowAction[], state: "GANCHO" })),
    onSilence: vi.fn(() => ({ actions: [] as FlowAction[], state: "GANCHO" }))
  };
  const handler = onIntent ?? (() => ({ actions: [{ type: "none" }] as FlowAction[], state: "VALIDACION" as const }));
  engine.onIntent = vi.fn((intent: { name: string; slots?: Record<string, unknown> }) => {
    const result = handler(intent);
    engine.state = result.state;
    return result;
  });
  return engine as FlowEngineApi;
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
      trustVoteUsed: false,
      mode: "collections"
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
  const TUESDAY = new Date(2026, 6, 21, 10, 0, 0); // martes 21 de julio de 2026

  it("vars habladas: N, Monto y MontoTotal en palabras; [fecha] normalizada y hablada (hallazgo 8)", () => {
    const ctx = buildFlowCustomerContext(makeSession());
    const vars = buildFlowVars(ctx, { fecha: "el viernes", monto: 300 }, TUESDAY);
    expect(vars).toEqual({
      Nombre: "Luis",
      N: "tres",
      Monto: "doscientos cincuenta soles",
      MontoTotal: "setecientos cincuenta soles",
      fecha: "viernes veinticuatro de julio", // próxima ocurrencia desde el martes 21
      monto: "trescientos soles"
    });
    // Fecha no interpretable: se conserva tal cual la dijo.
    expect(buildFlowVars(ctx, { fecha: "cuando cobre" }, TUESDAY).fecha).toBe("cuando cobre");
  });

  it("spokenDateOf habla la fecha en español peruano", () => {
    expect(spokenDateOf(new Date(2026, 6, 24))).toBe("viernes veinticuatro de julio");
    expect(spokenDateOf(new Date(2026, 0, 1))).toBe("jueves uno de enero");
  });

  it("applyRouterVars reemplaza [Var] y placeholders heredados del guion", () => {
    const out = applyRouterVars("Hola [Nombre], pagas [MONTO_PROMETIDO] el [FECHA_PROMETIDA]", {
      Nombre: "Luis",
      monto: "trescientos soles",
      fecha: "viernes veinticuatro de julio"
    });
    expect(out).toBe("Hola Luis, pagas trescientos soles el viernes veinticuatro de julio");
  });

  it("sanea la duplicación de artículo: 'el [fecha]' con valor 'el viernes' nunca habla 'el el viernes' (hallazgo 8)", () => {
    expect(applyRouterVars("Quedamos el [fecha] entonces.", { fecha: "el viernes" }))
      .toBe("Quedamos el viernes entonces.");
    expect(applyRouterVars("Cumples el [FECHA_PROMETIDA], ¿ya?", { fecha: "el viernes" }))
      .toBe("Cumples el viernes, ¿ya?");
    // Sin artículo previo el valor pasa completo.
    expect(applyRouterVars("Quedamos para [fecha].", { fecha: "el viernes" }))
      .toBe("Quedamos para el viernes.");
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

  // Hallazgo H2: barge-in real. Si shouldAbort() pasa a true mientras se resolvia
  // o sintetizaba el audio, applyFlowActions NO debe encolarlo (era audio obsoleto
  // tras el flush del player).
  it("hallazgo H2: play no encola el bloque si shouldAbort() es true tras resolver", async () => {
    const deps = makeDeps({ getActiveBlock: repoHit("bloque", 2), shouldAbort: () => true });
    const { spoke } = await applyFlowActions([{ type: "play", key: "t2.opener" }], deps);
    expect(deps.enqueuePcm).not.toHaveBeenCalled();
    expect(spoke).toBe(false);
    expect(deps.metrics.blocksPlayed).toBe(0);
  });

  it("hallazgo H2: fallback sintetizado no se encola si shouldAbort() es true", async () => {
    const deps = makeDeps({
      getActiveBlock: vi.fn(async () => null),
      fallbackText: vi.fn(() => "texto contingencia"),
      synthesize: vi.fn(async () => PCM),
      shouldAbort: () => true
    });
    const { spoke } = await applyFlowActions([{ type: "play", key: "g.sigues_ahi" }], deps);
    expect(deps.enqueuePcm).not.toHaveBeenCalled();
    expect(spoke).toBe(false);
  });

  it("hallazgo H2: speakText no encola si shouldAbort() es true", async () => {
    const deps = makeDeps({ synthesize: vi.fn(async () => PCM), shouldAbort: () => true });
    const { spoke } = await applyFlowActions([{ type: "speakText", text: "una frase" }], deps);
    expect(deps.enqueuePcm).not.toHaveBeenCalled();
    expect(spoke).toBe(false);
  });

  it("hallazgo H2: sin shouldAbort (default, sin barge-in) el audio se encola normalmente", async () => {
    const deps = makeDeps({ getActiveBlock: repoHit("bloque", 2) });
    const { spoke } = await applyFlowActions([{ type: "play", key: "t2.opener" }], deps);
    expect(deps.enqueuePcm).toHaveBeenCalledWith(PCM);
    expect(spoke).toBe(true);
    expect(deps.metrics.blocksPlayed).toBe(1);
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

  it("hallazgo 7: el ack se emite DESPUES de dispatch, con estado e identidad frescos", async () => {
    const host = makeHost({ runTool: vi.fn(async () => ({ output: JSON.stringify({ valid: true }) })) });
    const engine = makeEngine((intent) => {
      if (intent.name === "FECHA_NACIMIENTO") {
        return { actions: [{ type: "tool", name: "validate_identity", args: { birth_date: String(intent.slots?.fecha ?? "") } }], state: "VALIDACION" };
      }
      return { actions: [{ type: "play", key: "t2.situacion" }], state: "SITUACION" };
    });
    const router = createRealtimeFlowRouter(makeSession(), host, {
      engine,
      repo: { getActiveBlock: repoHit("situacion", 1), markUsed: vi.fn(async () => undefined) },
      synthesize: vi.fn(async () => PCM)
    });
    await router.onFunctionCall({
      name: "clasificar",
      call_id: "fresh1",
      arguments: JSON.stringify({ intent: "FECHA_NACIMIENTO", slots: { fecha: "doce de mayo del noventa" } })
    });
    const ack = (host.sendEvent as any).mock.calls.map((c: any[]) => c[0]).find((e: any) => e.item?.type === "function_call_output");
    const payload = JSON.parse(ack.item.output);
    // El estado ya avanzo por la reinyeccion de validate_identity y la identidad viaja true.
    expect(payload.estado).toBe("SITUACION");
    expect(payload.identidadValidada).toBe(true);
    // El ack salio despues de encolar el audio del dispatch (no antes).
    const ackOrder = (host.sendEvent as any).mock.invocationCallOrder[0];
    const audioOrder = (host.enqueuePcm as any).mock.invocationCallOrder[0];
    expect(ackOrder).toBeGreaterThan(audioOrder);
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
    // "el viernes" viaja normalizada y hablada ("viernes veinticinco de julio").
    expect(opts.vars.fecha).toMatch(/^viernes /);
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

  it("hallazgo H2: barge-in durante la resolucion del bloque descarta el audio obsoleto", async () => {
    // getActiveBlock queda pendiente para simular resolucion asincrona lenta.
    let resolveBlock!: (v: any) => void;
    const blockPromise = new Promise<any>((resolve) => { resolveBlock = resolve; });
    const host = makeHost({ playbackBusy: vi.fn(() => true) });
    const engine = makeEngine(() => ({ actions: [{ type: "play", key: "t2.opener" }], state: "SITUACION" }));
    const router = createRealtimeFlowRouter(makeSession(), host, {
      engine,
      repo: { getActiveBlock: vi.fn(() => blockPromise), markUsed: vi.fn(async () => undefined) },
      synthesize: vi.fn(async () => PCM)
    });
    // Dispatch en vuelo: la clasificacion dispara play, que espera getActiveBlock.
    const inflight = router.onFunctionCall({ name: "clasificar", call_id: "bi1", arguments: JSON.stringify({ intent: "ACEPTA" }) });
    // El cliente interrumpe mientras el bloque aun se resuelve -> flush + epoch++.
    router.onSpeechStarted();
    expect(host.flushPlayback).toHaveBeenCalledTimes(1);
    // El bloque termina de resolver: su audio ya es obsoleto y NO debe encolarse.
    resolveBlock({ block: { variant: 1, text: "hola" }, pcm: PCM });
    await inflight;
    expect(host.enqueuePcm).not.toHaveBeenCalled();
    expect(router.summary().blocksPlayed).toBe(0);
    router.dispose();
  });

  it("hallazgo H2: sin barge-in la misma resolucion asincrona SI encola", async () => {
    let resolveBlock!: (v: any) => void;
    const blockPromise = new Promise<any>((resolve) => { resolveBlock = resolve; });
    const host = makeHost();
    const engine = makeEngine(() => ({ actions: [{ type: "play", key: "t2.opener" }], state: "SITUACION" }));
    const router = createRealtimeFlowRouter(makeSession(), host, {
      engine,
      repo: { getActiveBlock: vi.fn(() => blockPromise), markUsed: vi.fn(async () => undefined) },
      synthesize: vi.fn(async () => PCM)
    });
    const inflight = router.onFunctionCall({ name: "clasificar", call_id: "ok1", arguments: JSON.stringify({ intent: "ACEPTA" }) });
    resolveBlock({ block: { variant: 1, text: "hola" }, pcm: PCM });
    await inflight;
    expect(host.enqueuePcm).toHaveBeenCalledWith(PCM);
    expect(router.summary().blocksPlayed).toBe(1);
    router.dispose();
  });

  it("hallazgo H3: dedupe sin call_id usa item_id y evita doble clasificacion", async () => {
    const host = makeHost();
    const engine = makeEngine();
    const router = createRealtimeFlowRouter(makeSession(), host, {
      engine,
      repo: { getActiveBlock: vi.fn(async () => null), markUsed: vi.fn(async () => undefined) },
      synthesize: vi.fn(async () => PCM)
    });
    // Evento granular SIN call_id pero con item_id.
    await router.onFunctionCall({ name: "clasificar", item_id: "item-9", arguments: JSON.stringify({ intent: "ACEPTA" }) });
    // Red de seguridad: el MISMO item (id=item-9) llega en response.done. Sin la
    // clave de dedupe por item_id se reclasificaria; ahora se descarta.
    await router.onResponseDone({
      response: {
        id: "resp-9",
        output: [{ type: "function_call", name: "clasificar", id: "item-9", arguments: JSON.stringify({ intent: "ACEPTA" }) }]
      }
    });
    const intents = (engine.onIntent as any).mock.calls.map((c: any[]) => c[0].name);
    expect(intents).toEqual(["ACEPTA"]);
    expect(router.summary().intents).toBe(1);
    router.dispose();
  });

  it("hallazgo H3: dedupe cae a response_id:output_index cuando faltan call_id e item_id", async () => {
    const host = makeHost();
    const engine = makeEngine();
    const router = createRealtimeFlowRouter(makeSession(), host, {
      engine,
      repo: { getActiveBlock: vi.fn(async () => null), markUsed: vi.fn(async () => undefined) },
      synthesize: vi.fn(async () => PCM)
    });
    await router.onFunctionCall({ name: "clasificar", response_id: "resp-7", output_index: 0, arguments: JSON.stringify({ intent: "RECHAZA" }) });
    await router.onResponseDone({
      response: {
        id: "resp-7",
        output: [{ type: "function_call", name: "clasificar", arguments: JSON.stringify({ intent: "RECHAZA" }) }]
      }
    });
    expect(router.summary().intents).toBe(1);
    router.dispose();
  });
});

// ---------------------------------------------------------------------------
// Hallazgo 1a: normalizador deterministico de fechas/horarios hablados
// ---------------------------------------------------------------------------
describe("normalizeSpokenDateTime / normalizeScheduledAtArg", () => {
  const TUESDAY = new Date(2026, 6, 21, 9, 0, 0); // martes 21 de julio, 9am

  it("entiende relativos, dias de semana y franjas horarias", () => {
    const t = (said: string) => normalizeSpokenDateTime(said, TUESDAY);
    expect(t("mañana en la tarde")).toEqual(new Date(2026, 6, 22, 15, 0, 0));
    expect(t("mañana al mediodía")).toEqual(new Date(2026, 6, 22, 12, 0, 0));
    expect(t("mañana en la noche")).toEqual(new Date(2026, 6, 22, 19, 0, 0));
    expect(t("mañana en la mañana")).toEqual(new Date(2026, 6, 22, 10, 0, 0));
    expect(t("el viernes")).toEqual(new Date(2026, 6, 24, 10, 0, 0)); // sin franja -> 10:00
    expect(t("el viernes en la tarde")).toEqual(new Date(2026, 6, 24, 15, 0, 0));
    expect(t("el martes")).toEqual(new Date(2026, 6, 28, 10, 0, 0)); // hoy es martes -> +7
    expect(t("pasado mañana")).toEqual(new Date(2026, 6, 23, 10, 0, 0));
    expect(t("hoy")).toEqual(new Date(2026, 6, 21, 10, 0, 0));
    expect(t("22/07/2026")).toEqual(new Date(2026, 6, 22, 10, 0, 0));
  });

  it("respeta ISO con hora, nunca agenda en el pasado y devuelve null si no entiende", () => {
    expect(normalizeSpokenDateTime("2026-07-22T18:30:00-05:00", TUESDAY))
      .toEqual(new Date("2026-07-22T18:30:00-05:00"));
    // "hoy en la mañana" dicho a las 4pm: rueda al dia siguiente.
    const afternoon = new Date(2026, 6, 21, 16, 0, 0);
    expect(normalizeSpokenDateTime("hoy en la mañana", afternoon)).toEqual(new Date(2026, 6, 22, 10, 0, 0));
    expect(normalizeSpokenDateTime("", TUESDAY)).toBeNull();
    expect(normalizeSpokenDateTime("el otro mes", TUESDAY)).toBeNull();
    expect(normalizeSpokenDateTime(undefined, TUESDAY)).toBeNull();
  });

  it("normalizeScheduledAtArg: inparseable/vacio cae al default mañana 10:00 y loguea", () => {
    const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
    expect(normalizeScheduledAtArg("mañana en la tarde", TUESDAY, log))
      .toBe(new Date(2026, 6, 22, 15, 0, 0).toISOString());
    expect(log.warn).not.toHaveBeenCalled();
    expect(normalizeScheduledAtArg("", TUESDAY, log)).toBe(new Date(2026, 6, 22, 10, 0, 0).toISOString());
    expect(normalizeScheduledAtArg("cuando pueda", TUESDAY, log)).toBe(new Date(2026, 6, 22, 10, 0, 0).toISOString());
    expect(log.warn).toHaveBeenCalledTimes(2);
  });

  it("normalizeToolArgs: schedule_callback y register_promise reciben ISO, el resto pasa intacto", () => {
    const sched = normalizeToolArgs("schedule_callback", { scheduled_at: "mañana en la tarde", reason: "x" }, TUESDAY);
    expect(sched.scheduled_at).toBe(new Date(2026, 6, 22, 15, 0, 0).toISOString());
    expect(sched.reason).toBe("x");
    const promise = normalizeToolArgs("register_promise", { promised_date: "el viernes", amount: 300 }, TUESDAY);
    expect(promise.promised_date).toBe("2026-07-24");
    // ISO ya normalizada no se toca; otras tools tampoco.
    expect(normalizeToolArgs("register_promise", { promised_date: "2026-07-23" }, TUESDAY).promised_date).toBe("2026-07-23");
    const other = { birth_date: "12/05/1990" };
    expect(normalizeToolArgs("validate_identity", other, TUESDAY)).toBe(other);
  });

  it("toolOutputFailed detecta ok:false y tolera salidas no JSON", () => {
    expect(toolOutputFailed(JSON.stringify({ ok: false, error: "x" }))).toBe(true);
    expect(toolOutputFailed(JSON.stringify({ ok: true }))).toBe(false);
    expect(toolOutputFailed("no-json")).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// Hallazgo 1c: un registro fallido nunca se celebra
// ---------------------------------------------------------------------------
describe("applyFlowActions — ok:false en tools de registro", () => {
  it("register_promise ok:false corta la cadena (sin cierre/hangup) y pide el dato de nuevo", async () => {
    const getActiveBlock = vi.fn(async () => null);
    const onToolFailure = vi.fn(async () => [{ type: "speakText", text: "¿Me repites la fecha?" }] as FlowAction[]);
    const deps = makeDeps({
      getActiveBlock,
      runTool: vi.fn(async () => ({ output: JSON.stringify({ ok: false, error: "fecha invalida" }) })),
      onToolFailure
    });
    const { spoke } = await applyFlowActions(
      [
        { type: "tool", name: "register_promise", args: { promised_date: "2026-07-22" } },
        { type: "play", key: "t2.cierre" },
        { type: "tool", name: "finalizar_llamada", args: {} },
        { type: "hangup" }
      ],
      deps
    );
    expect(onToolFailure).toHaveBeenCalledWith("register_promise");
    expect(deps.synthesize).toHaveBeenCalledWith("¿Me repites la fecha?"); // recuperacion hablada
    expect(getActiveBlock).not.toHaveBeenCalled(); // el cierre NO sono
    expect(deps.requestEnd).not.toHaveBeenCalled(); // no colgo como exito
    expect((deps.runTool as any).mock.calls.map((c: any[]) => c[0])).toEqual(["register_promise"]); // finalizar no corrio
    expect(spoke).toBe(true);
  });

  it("schedule_callback ok:false tambien corta la cadena", async () => {
    const deps = makeDeps({
      runTool: vi.fn(async (name: string) =>
        name === "schedule_callback" ? { output: JSON.stringify({ ok: false }) } : { output: "{}" }),
      onToolFailure: vi.fn(async () => [] as FlowAction[])
    });
    await applyFlowActions(
      [{ type: "tool", name: "schedule_callback", args: { scheduled_at: "mañana" } }, { type: "hangup" }],
      deps
    );
    expect(deps.onToolFailure).toHaveBeenCalledWith("schedule_callback");
    expect(deps.requestEnd).not.toHaveBeenCalled();
  });

  it("ok:true sigue la cadena normal (cierre + hangup)", async () => {
    const deps = makeDeps({ runTool: vi.fn(async () => ({ output: JSON.stringify({ ok: true }) })) });
    await applyFlowActions(
      [{ type: "tool", name: "register_promise", args: {} }, { type: "hangup" }],
      deps
    );
    expect(deps.requestEnd).toHaveBeenCalledWith("hangup");
  });

  it("applyFlowActions normaliza scheduled_at hablado antes de runTool", async () => {
    const now = new Date(2026, 6, 21, 9, 0, 0);
    const deps = makeDeps({ now: () => now, runTool: vi.fn(async () => ({ output: "{}" })) });
    await applyFlowActions(
      [{ type: "tool", name: "schedule_callback", args: { scheduled_at: "mañana en la tarde", reason: "r" } }],
      deps
    );
    expect(deps.runTool).toHaveBeenCalledWith("schedule_callback", {
      scheduled_at: new Date(2026, 6, 22, 15, 0, 0).toISOString(),
      reason: "r"
    });
  });
});

// ---------------------------------------------------------------------------
// Hallazgo 2: el watchdog de silencio no corre mientras el cliente habla
// ---------------------------------------------------------------------------
describe("RealtimeFlowRouter — watchdog con speechInProgress", () => {
  it("un monologo largo del cliente no dispara ¿Sigues ahi? ni el corte", async () => {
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
    router.onSpeechStarted(); // el cliente empieza a hablar...
    await vi.advanceTimersByTimeAsync(15_000); // ...y sigue hablando 15s
    expect(engine.onSilence).not.toHaveBeenCalled();
    router.onSpeechStopped(); // termino de hablar: ahora si corre el reloj
    await vi.advanceTimersByTimeAsync(6_000);
    expect(engine.onSilence).toHaveBeenCalledWith(1);
    router.dispose();
  });

  it("hallazgo 9: tras onSilence(2) el timer queda detenido definitivamente", async () => {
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
    await vi.advanceTimersByTimeAsync(12_000);
    expect(engine.onSilence).toHaveBeenCalledWith(2);
    expect(vi.getTimerCount()).toBe(0); // sin intervalos vivos hasta el dispose
    router.dispose();
  });
});

// ---------------------------------------------------------------------------
// Hallazgo 3: la sintesis de contingencia usa renderTextToPcm (voz + 8k)
// ---------------------------------------------------------------------------
describe("RealtimeFlowRouter — defaultSynthesize", () => {
  it("sin override delega en renderTextToPcm del registro de guiones", async () => {
    const host = makeHost();
    const engine = makeEngine();
    (engine.onCallStart as any) = vi.fn(() => ({
      actions: [{ type: "speakText", text: "frase de contingencia" }] as FlowAction[],
      state: "GANCHO"
    }));
    const router = createRealtimeFlowRouter(makeSession(), host, {
      engine,
      repo: { getActiveBlock: vi.fn(async () => null), markUsed: vi.fn(async () => undefined) }
      // sin synthesize: se usa defaultSynthesize
    });
    await router.onCallStart();
    expect(renderTextToPcmMock).toHaveBeenCalledWith("frase de contingencia");
    expect(host.enqueuePcm).toHaveBeenCalledWith(Buffer.from("render:frase de contingencia", "utf8"));
    router.dispose();
  });

  it("si renderTextToPcm falla, no encola y loguea", async () => {
    renderTextToPcmMock.mockRejectedValueOnce(new Error("tts caido"));
    const host = makeHost();
    const engine = makeEngine();
    (engine.onCallStart as any) = vi.fn(() => ({
      actions: [{ type: "speakText", text: "otra frase" }] as FlowAction[],
      state: "GANCHO"
    }));
    const router = createRealtimeFlowRouter(makeSession(), host, {
      engine,
      repo: { getActiveBlock: vi.fn(async () => null), markUsed: vi.fn(async () => undefined) }
    });
    await router.onCallStart();
    expect(host.enqueuePcm).not.toHaveBeenCalled();
    expect(host.log.error).toHaveBeenCalled();
    router.dispose();
  });
});

// ---------------------------------------------------------------------------
// Hallazgo 4: barge-in de flow con protecciones anti-ruido
// ---------------------------------------------------------------------------
describe("RealtimeFlowRouter — gating de barge-in", () => {
  function makeRouter(hostOverrides: Partial<FlowRouterHost>) {
    const host = makeHost(hostOverrides);
    const router = createRealtimeFlowRouter(makeSession(), host, {
      engine: makeEngine(),
      repo: { getActiveBlock: vi.fn(async () => null), markUsed: vi.fn(async () => undefined) },
      synthesize: vi.fn(async () => PCM)
    });
    return { host, router };
  }

  it("sin voz confirmada por el gate (ruido) NO hace flush y cuenta bargeInsIgnored", () => {
    const now = 100_000;
    const { host, router } = makeRouter({
      playbackBusy: vi.fn(() => true),
      lastSpeechSignalAt: vi.fn(() => now - 5_000), // señal vieja: ruido
      playingMs: vi.fn(() => 1_000)
    });
    router.onSpeechStarted(now);
    expect(host.flushPlayback).not.toHaveBeenCalled();
    expect(router.summary().bargeInsIgnored).toBe(1);
    expect(router.summary().bargeIns).toBe(0);
    router.dispose();
  });

  it("con voz confirmada pero reproduccion minima aun no alcanzada, ignora el corte", () => {
    const now = 100_000;
    const { host, router } = makeRouter({
      playbackBusy: vi.fn(() => true),
      lastSpeechSignalAt: vi.fn(() => now - 100), // voz reciente
      playingMs: vi.fn(() => 10) // < VOICE_BARGE_IN_MIN_PLAYBACK_MS (120)
    });
    router.onSpeechStarted(now);
    expect(host.flushPlayback).not.toHaveBeenCalled();
    expect(router.summary().bargeInsIgnored).toBe(1);
    router.dispose();
  });

  it("voz confirmada + reproduccion suficiente: flush (barge-in real)", () => {
    const now = 100_000;
    const { host, router } = makeRouter({
      playbackBusy: vi.fn(() => true),
      lastSpeechSignalAt: vi.fn(() => now - 100),
      playingMs: vi.fn(() => 500)
    });
    router.onSpeechStarted(now);
    expect(host.flushPlayback).toHaveBeenCalledTimes(1);
    expect(router.summary().bargeIns).toBe(1);
    expect(router.summary().bargeInsIgnored).toBe(0);
    router.dispose();
  });

  it("host sin accessors (wiring actual): conserva el comportamiento previo (flush directo)", () => {
    const { host, router } = makeRouter({ playbackBusy: vi.fn(() => true) });
    router.onSpeechStarted();
    expect(host.flushPlayback).toHaveBeenCalledTimes(1);
    router.dispose();
  });
});

// ---------------------------------------------------------------------------
// Hallazgo 9: cap FIFO del dedupe de call_ids
// ---------------------------------------------------------------------------
describe("RealtimeFlowRouter — cap de processedCallIds", () => {
  it("mantiene maximo 200 ids: los mas viejos se podan (FIFO) y los recientes siguen deduplicando", async () => {
    const host = makeHost();
    const engine = makeEngine();
    const router = createRealtimeFlowRouter(makeSession(), host, {
      engine,
      repo: { getActiveBlock: vi.fn(async () => null), markUsed: vi.fn(async () => undefined) },
      synthesize: vi.fn(async () => PCM)
    });
    for (let i = 0; i < 201; i += 1) {
      await router.onFunctionCall({ name: "clasificar", call_id: `id-${i}`, arguments: JSON.stringify({ intent: "ACEPTA" }) });
    }
    expect((engine.onIntent as any).mock.calls).toHaveLength(201);
    // id-200 (reciente) sigue dedupe; id-0 fue podado y se reprocesa.
    await router.onFunctionCall({ name: "clasificar", call_id: "id-200", arguments: JSON.stringify({ intent: "ACEPTA" }) });
    expect((engine.onIntent as any).mock.calls).toHaveLength(201);
    await router.onFunctionCall({ name: "clasificar", call_id: "id-0", arguments: JSON.stringify({ intent: "ACEPTA" }) });
    expect((engine.onIntent as any).mock.calls).toHaveLength(202);
    router.dispose();
  });
});

// ---------------------------------------------------------------------------
// Fase 2A: TURNO LOGICO vs PLAYBACK. Un barge-in invalida el audio pero no el
// turno; una intervencion nueva (clasificacion/silencio) sustituye al turno y
// bloquea requestEnd/transfer/hangup y el avance de FSM de resultados obsoletos.
// ---------------------------------------------------------------------------
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => { resolve = r; });
  return { promise, resolve };
}

describe("Fase 2A — turno logico, tools y requestEnd", () => {
  it("T1: requestEnd (hangup) de un turno superado NO se ejecuta", async () => {
    const toolGate = deferred<{ output: string }>();
    const host = makeHost({ runTool: vi.fn(() => toolGate.promise) });
    const engine = makeEngine((intent) =>
      intent.name === "PROMESA"
        ? { actions: [{ type: "tool", name: "register_promise", args: {} }, { type: "hangup" }], state: "CIERRE" }
        : { actions: [{ type: "none" }], state: "SITUACION" });
    const router = createRealtimeFlowRouter(makeSession(), host, {
      engine, repo: { getActiveBlock: vi.fn(async () => null), markUsed: vi.fn(async () => undefined) }, synthesize: vi.fn(async () => PCM)
    });
    const turn1 = router.onFunctionCall({ name: "clasificar", call_id: "t1", arguments: JSON.stringify({ intent: "PROMESA", slots: { fecha: "el viernes", monto: 100 } }) });
    // Turno 2 llega mientras la tool del turno 1 sigue en vuelo.
    await router.onFunctionCall({ name: "clasificar", call_id: "t2", arguments: JSON.stringify({ intent: "ACEPTA" }) });
    toolGate.resolve({ output: JSON.stringify({ ok: true }) });
    await turn1;
    expect(host.runTool).toHaveBeenCalledTimes(1);   // el efecto durable si corrio
    expect(host.requestEnd).not.toHaveBeenCalled();  // el hangup obsoleto NO
    router.dispose();
  });

  it("T2: transfer (endCall) de un turno superado NO comienza", async () => {
    const toolGate = deferred<{ output: string; endCall: "transfer" }>();
    const host = makeHost({ runTool: vi.fn(() => toolGate.promise) });
    const engine = makeEngine((intent) =>
      intent.name === "HUMANO"
        ? { actions: [{ type: "tool", name: "transferir_humano", args: {} }], state: "CIERRE" }
        : { actions: [{ type: "none" }], state: "SITUACION" });
    const router = createRealtimeFlowRouter(makeSession(), host, {
      engine, repo: { getActiveBlock: vi.fn(async () => null), markUsed: vi.fn(async () => undefined) }, synthesize: vi.fn(async () => PCM)
    });
    const turn1 = router.onFunctionCall({ name: "clasificar", call_id: "t1", arguments: JSON.stringify({ intent: "HUMANO" }) });
    await router.onFunctionCall({ name: "clasificar", call_id: "t2", arguments: JSON.stringify({ intent: "ACEPTA" }) });
    toolGate.resolve({ output: JSON.stringify({ ok: true }), endCall: "transfer" });
    await turn1;
    expect(host.requestEnd).not.toHaveBeenCalled();
    router.dispose();
  });

  it("T3: tool durable + barge-in → promesa 1 vez, TTS de confirmacion cancelado", async () => {
    const blockGate = deferred<any>();
    const host = makeHost({ playbackBusy: vi.fn(() => true), runTool: vi.fn(async () => ({ output: JSON.stringify({ ok: true }) })) });
    const engine = makeEngine(() => ({ actions: [{ type: "tool", name: "register_promise", args: {} }, { type: "play", key: "t2.cierre" }], state: "CIERRE" }));
    const router = createRealtimeFlowRouter(makeSession(), host, {
      engine, repo: { getActiveBlock: vi.fn(() => blockGate.promise), markUsed: vi.fn(async () => undefined) }, synthesize: vi.fn(async () => PCM)
    });
    const turn1 = router.onFunctionCall({ name: "clasificar", call_id: "p1", arguments: JSON.stringify({ intent: "PROMESA", slots: { fecha: "el viernes", monto: 100 } }) });
    // El cliente interrumpe mientras se resuelve el bloque de cierre.
    router.onSpeechStarted();
    blockGate.resolve({ block: { variant: 1, text: "cierre" }, pcm: PCM });
    await turn1;
    expect(host.runTool).toHaveBeenCalledTimes(1);   // promesa guardada 1 vez
    expect(host.enqueuePcm).not.toHaveBeenCalled();  // TTS viejo cancelado por barge-in
    router.dispose();
  });

  it("T4/T5: validate_identity obsoleto NO avanza la FSM del turno nuevo", async () => {
    const toolGate = deferred<{ output: string }>();
    const host = makeHost({ runTool: vi.fn(() => toolGate.promise) });
    const engine = makeEngine((intent) => {
      if (intent.name === "FECHA_NACIMIENTO") return { actions: [{ type: "tool", name: "validate_identity", args: {} }], state: "VALIDACION" };
      if (intent.name === "QUIEN_ERES") return { actions: [{ type: "none" }], state: "SITUACION" };
      return { actions: [{ type: "none" }], state: "GANCHO" };
    });
    const router = createRealtimeFlowRouter(makeSession(), host, {
      engine, repo: { getActiveBlock: vi.fn(async () => null), markUsed: vi.fn(async () => undefined) }, synthesize: vi.fn(async () => PCM)
    });
    const turn1 = router.onFunctionCall({ name: "clasificar", call_id: "v1", arguments: JSON.stringify({ intent: "FECHA_NACIMIENTO", slots: { fecha: "doce de mayo" } }) });
    // Turno 2 fija el estado conversacional en SITUACION.
    await router.onFunctionCall({ name: "clasificar", call_id: "v2", arguments: JSON.stringify({ intent: "QUIEN_ERES" }) });
    expect(engine.state).toBe("SITUACION");
    // El validate_identity del turno 1 termina AHORA (obsoleto).
    toolGate.resolve({ output: JSON.stringify({ valid: true }) });
    await turn1;
    const intents = (engine.onIntent as any).mock.calls.map((c: any[]) => c[0].name);
    expect(intents).not.toContain("ACEPTA");  // no se reinyecto la validacion
    expect(engine.state).toBe("SITUACION");   // turno 1 no piso el estado del turno 2
    expect(host.enqueuePcm).not.toHaveBeenCalled(); // sin audio del seguimiento obsoleto
    router.dispose();
  });

  it("T6: mismo call_id en evento granular y en response.done → efecto 1 vez", async () => {
    const host = makeHost({ runTool: vi.fn(async () => ({ output: JSON.stringify({ ok: true }) })) });
    const engine = makeEngine(() => ({ actions: [{ type: "tool", name: "register_promise", args: {} }], state: "CIERRE" }));
    const router = createRealtimeFlowRouter(makeSession(), host, {
      engine, repo: { getActiveBlock: vi.fn(async () => null), markUsed: vi.fn(async () => undefined) }, synthesize: vi.fn(async () => PCM)
    });
    await router.onFunctionCall({ name: "clasificar", call_id: "dup", arguments: JSON.stringify({ intent: "PROMESA", slots: { fecha: "el viernes", monto: 100 } }) });
    await router.onResponseDone({ response: { id: "r1", output: [{ type: "function_call", name: "clasificar", call_id: "dup", arguments: JSON.stringify({ intent: "PROMESA", slots: { fecha: "el viernes", monto: 100 } }) }] } });
    expect(host.runTool).toHaveBeenCalledTimes(1);       // efecto 1 vez
    expect(host.persistToolTurn).toHaveBeenCalledTimes(1); // persistencia 1 vez
    router.dispose();
  });

  it("T7: dos function_call sin call_id/item_id en la misma response → ambos procesados", async () => {
    const host = makeHost();
    const engine = makeEngine();
    const router = createRealtimeFlowRouter(makeSession(), host, {
      engine, repo: { getActiveBlock: vi.fn(async () => null), markUsed: vi.fn(async () => undefined) }, synthesize: vi.fn(async () => PCM)
    });
    await router.onResponseDone({
      response: {
        id: "r1",
        output: [
          { type: "function_call", name: "clasificar", arguments: JSON.stringify({ intent: "ACEPTA" }) },
          { type: "function_call", name: "clasificar", arguments: JSON.stringify({ intent: "RECHAZA" }) }
        ]
      }
    });
    const intents = (engine.onIntent as any).mock.calls.map((c: any[]) => c[0].name);
    expect(intents).toEqual(["ACEPTA", "RECHAZA"]);  // resp:r1:0 y resp:r1:1 distintos
    expect(router.summary().intents).toBe(2);
    router.dispose();
  });

  it("idempotencia durable: mismo tool+args reejecutado en el mismo turno no repite el efecto", async () => {
    // Engine emite el MISMO tool durable dos veces en un solo turno (cadena):
    // el efecto debe correr una sola vez (runToolOnce lo memoiza por turno).
    const host = makeHost({ runTool: vi.fn(async () => ({ output: JSON.stringify({ ok: true }) })) });
    const engine = makeEngine(() => ({
      actions: [
        { type: "tool", name: "escalate_human", args: { reason: "x" } },
        { type: "tool", name: "escalate_human", args: { reason: "x" } }
      ],
      state: "CIERRE"
    }));
    const router = createRealtimeFlowRouter(makeSession(), host, {
      engine, repo: { getActiveBlock: vi.fn(async () => null), markUsed: vi.fn(async () => undefined) }, synthesize: vi.fn(async () => PCM)
    });
    await router.onFunctionCall({ name: "clasificar", call_id: "e1", arguments: JSON.stringify({ intent: "ENFERMO_SIN_TRABAJO" }) });
    expect(host.runTool).toHaveBeenCalledTimes(1);
    router.dispose();
  });
});

// ---------------------------------------------------------------------------
// Fase 2B-1: la DB (toolStore inyectable) es la AUTORIDAD de idempotencia de
// efectos durables; el Map local es solo el fast-path. Aqui se inyecta un store
// para verificar que el router lo consulta y respeta sus veredictos.
// ---------------------------------------------------------------------------
describe("Fase 2B-1 — idempotencia persistente (toolStore)", () => {
  it("store 'done' -> el efecto NO corre y se reusa el resultado persistido", async () => {
    const persisted = { output: JSON.stringify({ ok: true, source: "db" }) };
    const toolStore: ToolExecutionStore = {
      claim: vi.fn(async (): Promise<ToolClaim> => ({ state: "done", result: persisted })),
      markDone: vi.fn(async () => undefined),
      markFailed: vi.fn(async () => undefined)
    };
    const host = makeHost({ runTool: vi.fn(async () => ({ output: JSON.stringify({ ok: true, source: "live" }) })) });
    const engine = makeEngine(() => ({ actions: [{ type: "tool", name: "register_promise", args: {} }], state: "CIERRE" }));
    const router = createRealtimeFlowRouter(makeSession(), host, {
      engine, repo: { getActiveBlock: vi.fn(async () => null), markUsed: vi.fn(async () => undefined) }, synthesize: vi.fn(async () => PCM), toolStore
    });
    await router.onFunctionCall({ name: "clasificar", call_id: "p1", arguments: JSON.stringify({ intent: "PROMESA", slots: { fecha: "el viernes", monto: 100 } }) });
    expect(toolStore.claim).toHaveBeenCalledTimes(1);
    expect(host.runTool).not.toHaveBeenCalled();   // autoridad DB: efecto no repetido
    router.dispose();
  });

  it("store 'fresh' -> corre el efecto y persiste el resultado (markDone)", async () => {
    const toolStore: ToolExecutionStore = {
      claim: vi.fn(async (): Promise<ToolClaim> => ({ state: "fresh" })),
      markDone: vi.fn(async () => undefined),
      markFailed: vi.fn(async () => undefined)
    };
    const host = makeHost({ runTool: vi.fn(async () => ({ output: JSON.stringify({ ok: true }) })) });
    const engine = makeEngine(() => ({ actions: [{ type: "tool", name: "escalate_human", args: {} }], state: "CIERRE" }));
    const router = createRealtimeFlowRouter(makeSession(), host, {
      engine, repo: { getActiveBlock: vi.fn(async () => null), markUsed: vi.fn(async () => undefined) }, synthesize: vi.fn(async () => PCM), toolStore
    });
    await router.onFunctionCall({ name: "clasificar", call_id: "e1", arguments: JSON.stringify({ intent: "ENFERMO_SIN_TRABAJO" }) });
    expect(host.runTool).toHaveBeenCalledTimes(1);
    expect(toolStore.markDone).toHaveBeenCalledTimes(1);
    router.dispose();
  });

  it("las tools NO durables (validate_identity) no consultan el store", async () => {
    const toolStore: ToolExecutionStore = {
      claim: vi.fn(async (): Promise<ToolClaim> => ({ state: "fresh" })),
      markDone: vi.fn(async () => undefined),
      markFailed: vi.fn(async () => undefined)
    };
    const host = makeHost({ runTool: vi.fn(async () => ({ output: JSON.stringify({ valid: true }) })) });
    const engine = makeEngine((intent) =>
      intent.name === "FECHA_NACIMIENTO"
        ? { actions: [{ type: "tool", name: "validate_identity", args: {} }], state: "VALIDACION" }
        : { actions: [{ type: "none" }], state: "SITUACION" });
    const router = createRealtimeFlowRouter(makeSession(), host, {
      engine, repo: { getActiveBlock: vi.fn(async () => null), markUsed: vi.fn(async () => undefined) }, synthesize: vi.fn(async () => PCM), toolStore
    });
    await router.onFunctionCall({ name: "clasificar", call_id: "v1", arguments: JSON.stringify({ intent: "FECHA_NACIMIENTO", slots: { fecha: "doce de mayo" } }) });
    expect(host.runTool).toHaveBeenCalledTimes(1);
    expect(toolStore.claim).not.toHaveBeenCalled(); // validate_identity no es durable
    router.dispose();
  });
});
