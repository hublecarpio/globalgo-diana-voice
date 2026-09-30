import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const prismaMock = vi.hoisted(() => ({
  apiKey: { create: vi.fn(), findUnique: vi.fn(), update: vi.fn() },
  apiAgent: { findUnique: vi.fn() },
  apiCall: { findUnique: vi.fn(), update: vi.fn(), create: vi.fn() },
  voiceSession: { create: vi.fn(), update: vi.fn() },
  outboxEvent: { create: vi.fn(), updateMany: vi.fn() }
}));
vi.mock("../../src/config/database.js", () => ({ prisma: prismaMock }));

// Mocks del transporte: originate controlable por test; preconexion no-op.
const amiMock = vi.hoisted(() => ({
  originateAsteriskCall: vi.fn(),
  normalizeOutboundPhoneNumber: (n: string) => n.replace(/\D/g, "")
}));
vi.mock("../../src/modules/asterisk/ami.client.js", () => amiMock);
vi.mock("../../src/modules/voice/realtime-session.js", () => ({ prepareRealtimeSession: vi.fn() }));

// Grabaciones mockeadas: nada de disco real en los tests de /v1.
const recordingsMock = vi.hoisted(() => ({
  pickSessionRecording: vi.fn(),
  hasSessionRecording: vi.fn(),
  listSessionRecordings: vi.fn()
}));
vi.mock("../../src/modules/voice/recordings.service.js", () => recordingsMock);

const closureMock = vi.hoisted(() => ({ summarizeTranscript: vi.fn() }));
vi.mock("../../src/modules/voice/call-closure.service.js", () => closureMock);

import { env } from "../../src/config/env.js";
import {
  apiCallRecordingUrl,
  buildApiCallFingerprint,
  buildApiCallIdempotencyKey,
  closeApiCall,
  createApiCall,
  resolveApiCallRecording,
  createApiKey,
  renderAgentPrompt,
  serializeApiCall,
  signWebhookBody,
  stableJson,
  verifyApiKey
} from "../../src/modules/voiceapi/voice-api.service.js";
import { buildRealtimeInstructions, realtimeToolDefinitions, handleRealtimeTool } from "../../src/modules/voice/realtime-tools.js";

beforeEach(() => {
  vi.clearAllMocks();
  prismaMock.apiKey.update.mockResolvedValue({});
});

describe("API keys", () => {
  it("crea key sk_diana_* y guarda SOLO el hash", async () => {
    prismaMock.apiKey.create.mockImplementation(async ({ data }: any) => ({ id: "k1", ...data }));
    const key = await createApiKey("CRM ventas", "u-1");
    expect(key.token).toMatch(/^sk_diana_[0-9a-f]{48}$/);
    const stored = prismaMock.apiKey.create.mock.calls[0][0].data;
    expect(stored.tokenHash).not.toContain(key.token);
    expect(stored.tokenHash).toHaveLength(64); // sha256 hex
    expect(key.prefix.startsWith("sk_diana_")).toBe(true);
  });

  it("verifyApiKey: valida activa, rechaza revocada y formato invalido", async () => {
    prismaMock.apiKey.findUnique.mockResolvedValue({ id: "k1", name: "x", active: true });
    expect(await verifyApiKey("sk_diana_abc")).toMatchObject({ id: "k1" });
    prismaMock.apiKey.findUnique.mockResolvedValue({ id: "k1", name: "x", active: false });
    expect(await verifyApiKey("sk_diana_abc")).toBeNull();
    expect(await verifyApiKey("jwt-cualquiera")).toBeNull();
    expect(await verifyApiKey(undefined)).toBeNull();
  });
});

describe("prompt del agente", () => {
  it("renderiza {{variables}} y deja vacio lo no provisto", () => {
    const out = renderAgentPrompt("Hola {{nombre}}, tu orden {{orden}} de {{faltante}}.", { nombre: "Carlos", orden: 123 });
    expect(out).toBe("Hola Carlos, tu orden 123 de .");
  });

  it("las instrucciones del motor usan el prompt del agente (no cobranzas)", () => {
    const session = {
      apiAgent: { prompt: "Eres un asesor de ventas de {{empresa}}.", language: "es" },
      metadata: { dynamicVariables: { empresa: "Acme" } }
    };
    const instructions = buildRealtimeInstructions(session);
    expect(instructions).toContain("Eres un asesor de ventas de Acme.");
    expect(instructions).not.toContain("Global Go");
    expect(instructions).toContain("end_call");
  });

  it("tools del agente custom = solo end_call; y end_call cuelga", async () => {
    const session = { apiAgent: { prompt: "x" } };
    const tools = realtimeToolDefinitions(session);
    expect(tools.map((t: any) => t.name)).toEqual(["end_call"]);
    const result = await handleRealtimeTool(session, "end_call", {});
    expect(result.endCall).toBe("hangup");
    const blocked = await handleRealtimeTool(session, "register_promise", {});
    expect(blocked.endCall).toBeUndefined();
    expect(JSON.parse(blocked.output).ok).toBe(false);
  });

  it("sin apiAgent las tools de cobranza siguen intactas", () => {
    const tools = realtimeToolDefinitions({ customer: {} });
    expect(tools.map((t: any) => t.name)).toContain("validate_identity");
  });
});

describe("createApiCall: cierre del rechazo CONFIRMADO sin cerrar en falso lo ambiguo", () => {
  const AGENT = { id: "a1", name: "Agente", prompt: "x", active: true, voice: null };
  const DIAL = "51956763583";
  // El mismo sufijo que construye ami.client.ts:247 con los valores del runtime.
  // Si el helper cambiara su literal, este test (mockeado) NO lo detectaria: el
  // discriminador degradaria en produccion al comportamiento previo (sin endedAt).
  const rechazoDelHelper = () => new Error(`Originate failed para ${DIAL} via ${env.ASTERISK_TRUNK_ENDPOINT}`);

  function armarMocks() {
    vi.clearAllMocks(); // cada ejecucion cuenta desde cero (permite 2 ejecuciones por test)
    prismaMock.apiAgent.findUnique.mockResolvedValue(AGENT);
    prismaMock.voiceSession.create.mockResolvedValue({ id: "sess-1" });
    prismaMock.voiceSession.update.mockResolvedValue({});
    prismaMock.apiCall.create.mockImplementation(async ({ data }: any) => ({ ...data }));
    prismaMock.apiCall.update.mockResolvedValue({});
  }

  async function ejecutarFallo(error: Error) {
    armarMocks();
    amiMock.originateAsteriskCall.mockRejectedValue(error);
    await expect(createApiCall({ agentId: "a1", toNumber: DIAL })).rejects.toMatchObject({ status: 502 });
    expect(amiMock.originateAsteriskCall).toHaveBeenCalledTimes(1); // una llamada al transporte, cero reintentos
    const callUpdate = prismaMock.apiCall.update.mock.calls[0][0].data;
    const sessionUpdate = prismaMock.voiceSession.update.mock.calls[0][0].data;
    return { callUpdate, sessionUpdate };
  }

  it("rechazo real (mensaje del helper) -> endedAt presente, razon integra, sin startedAt inventado", async () => {
    const { callUpdate, sessionUpdate } = await ejecutarFallo(rechazoDelHelper());
    expect(callUpdate.status).toBe("error");
    expect(callUpdate.endedAt).toBeInstanceOf(Date);
    expect(callUpdate.disconnectionReason).toBe(`originate_failed: Originate failed para ${DIAL} via ${env.ASTERISK_TRUNK_ENDPOINT}`);
    expect("startedAt" in callUpdate).toBe(false);
    // Conducta previa conservada en la sesion (no es parte del cambio nuevo).
    expect(sessionUpdate.status).toBe("FAILED");
    expect(sessionUpdate.endedAt).toBeInstanceOf(Date);
  });

  it("fallback del helper (respuesta vacia): 'Asterisk no acepto Originate ...' -> SIN endedAt nuevo", async () => {
    const { callUpdate } = await ejecutarFallo(new Error(`Asterisk no acepto Originate para ${DIAL} via ${env.ASTERISK_TRUNK_ENDPOINT}`));
    expect(callUpdate.status).toBe("error");
    expect("endedAt" in callUpdate).toBe(false);
    expect(callUpdate.disconnectionReason).toBe(`originate_failed: Asterisk no acepto Originate para ${DIAL} via ${env.ASTERISK_TRUNK_ENDPOINT}`);
  });

  it("respuesta desconocida con el MISMO sufijo -> SIN endedAt nuevo (el sufijo no prueba rechazo)", async () => {
    const { callUpdate } = await ejecutarFallo(new Error(`Unknown outcome para ${DIAL} via ${env.ASTERISK_TRUNK_ENDPOINT}`));
    expect("endedAt" in callUpdate).toBe(false);
  });

  it("mensaje de rechazo con destino/troncal DISTINTOS -> SIN endedAt nuevo (igualdad estricta)", async () => {
    const { callUpdate: otroDestino } = await ejecutarFallo(new Error(`Originate failed para 51999999999 via ${env.ASTERISK_TRUNK_ENDPOINT}`));
    expect("endedAt" in otroDestino).toBe(false);
    const { callUpdate: otraTroncal } = await ejecutarFallo(new Error(`Originate failed para ${DIAL} via otra-troncal`));
    expect("endedAt" in otraTroncal).toBe(false);
  });

  it("timeout AMI literal -> SIN endedAt nuevo (ambiguo: el Originate pudo ejecutarse); resto igual al baseline", async () => {
    const { callUpdate } = await ejecutarFallo(new Error("Timeout esperando respuesta AMI"));
    expect(callUpdate.status).toBe("error"); // comportamiento previo, defecto separado visible
    expect("endedAt" in callUpdate).toBe(false);
    expect(callUpdate.disconnectionReason).toBe("originate_failed: Timeout esperando respuesta AMI");
  });

  it("error generico de socket -> SIN endedAt nuevo; razon preservada", async () => {
    const { callUpdate } = await ejecutarFallo(new Error("read ECONNRESET"));
    expect(callUpdate.status).toBe("error");
    expect("endedAt" in callUpdate).toBe(false);
    expect(callUpdate.disconnectionReason).toBe("originate_failed: read ECONNRESET");
  });

  it("camino exitoso: registered sin update posterior (no se falsea inicio ni cierre)", async () => {
    armarMocks();
    amiMock.originateAsteriskCall.mockResolvedValue({ response: "Success" });
    const call = await createApiCall({ agentId: "a1", toNumber: DIAL });
    expect(call.status).toBe("registered");
    expect(amiMock.originateAsteriskCall).toHaveBeenCalledTimes(1);
    expect(prismaMock.apiCall.update).not.toHaveBeenCalled();
    const created = prismaMock.apiCall.create.mock.calls[0][0].data;
    expect("startedAt" in created).toBe(false);
    expect("endedAt" in created).toBe(false);
  });

  it("agente inexistente/inactivo -> 404 sin tocar el transporte", async () => {
    prismaMock.apiAgent.findUnique.mockResolvedValue(null);
    await expect(createApiCall({ agentId: "a1", toNumber: DIAL })).rejects.toMatchObject({ status: 404 });
    expect(amiMock.originateAsteriskCall).not.toHaveBeenCalled();
  });
});

describe("createApiCall: idempotencia", () => {
  const AGENT = { id: "a1", name: "Agente", prompt: "x", active: true, voice: null };
  const DIAL = "51956763583";
  const p2002 = (target: string[]) =>
    Object.assign(new Error("Unique constraint failed"), { code: "P2002", meta: { target } });

  function armarMocks() {
    vi.clearAllMocks();
    prismaMock.apiAgent.findUnique.mockResolvedValue(AGENT);
    prismaMock.voiceSession.create.mockResolvedValue({ id: "sess-1" });
    prismaMock.voiceSession.update.mockResolvedValue({});
    prismaMock.apiCall.findUnique.mockResolvedValue(null);
    prismaMock.apiCall.create.mockImplementation(async ({ data }: any) => ({ ...data }));
    prismaMock.apiCall.update.mockResolvedValue({});
    amiMock.originateAsteriskCall.mockResolvedValue({ response: "Success" });
  }

  it("SIN clave: baseline intacto (no consulta reserva ni persiste columnas nuevas)", async () => {
    armarMocks();
    const call = await createApiCall({ agentId: "a1", toNumber: DIAL });
    expect(prismaMock.apiCall.findUnique).not.toHaveBeenCalled();
    const data = prismaMock.apiCall.create.mock.calls[0][0].data;
    expect("idempotencyKey" in data).toBe(false);
    expect("requestFingerprint" in data).toBe(false);
    expect(call.status).toBe("registered");
    expect(amiMock.originateAsteriskCall).toHaveBeenCalledTimes(1);
  });

  it("CON clave nueva: reserva en BD ANTES de marcar", async () => {
    armarMocks();
    await createApiCall({ agentId: "a1", toNumber: DIAL, idempotencyKey: "k-123", apiKeyId: "key-A" });
    const data = prismaMock.apiCall.create.mock.calls[0][0].data;
    expect(data.idempotencyKey).toBe("key-A:k-123");
    expect(data.requestFingerprint).toMatch(/^[0-9a-f]{64}$/);
    expect(prismaMock.apiCall.create.mock.invocationCallOrder[0]).toBeLessThan(
      amiMock.originateAsteriskCall.mock.invocationCallOrder[0]
    );
  });

  it("REPLAY (fast-path): misma clave y mismo payload -> misma fila, CERO efectos", async () => {
    armarMocks();
    const fingerprint = buildApiCallFingerprint({ agentId: "a1", dialNumber: DIAL });
    prismaMock.apiCall.findUnique.mockResolvedValue({ id: "c-viejo", status: "registered", requestFingerprint: fingerprint });
    const call = await createApiCall({ agentId: "a1", toNumber: DIAL, idempotencyKey: "k-1", apiKeyId: "key-A" });
    expect(call.id).toBe("c-viejo");
    expect(call.idempotentReplayed).toBe(true);
    expect(prismaMock.voiceSession.create).not.toHaveBeenCalled();
    expect(prismaMock.apiCall.create).not.toHaveBeenCalled();
    expect(amiMock.originateAsteriskCall).not.toHaveBeenCalled();
  });

  it("PAYLOAD DISTINTO -> 409 y sin originate (numero, dynamic_variables y metadata)", async () => {
    const base = { agentId: "a1", toNumber: DIAL, idempotencyKey: "k-1", apiKeyId: "key-A" } as const;
    const fingerprint = buildApiCallFingerprint({ agentId: "a1", dialNumber: DIAL });
    const variantes = [
      { ...base, toNumber: "51999888777" },
      { ...base, dynamicVariables: { nombre: "Ana" } },
      { ...base, metadata: { origen: "crm" } }
    ];
    for (const variante of variantes) {
      armarMocks();
      prismaMock.apiCall.findUnique.mockResolvedValue({ id: "c-viejo", requestFingerprint: fingerprint });
      await expect(createApiCall(variante)).rejects.toMatchObject({ status: 409 });
      expect(amiMock.originateAsteriskCall).not.toHaveBeenCalled();
    }
  });

  it("CANONICALIZACION: orden de llaves irrelevante; undefined == null", () => {
    const a = buildApiCallFingerprint({
      agentId: "a1",
      dialNumber: DIAL,
      metadata: { b: 2, a: { z: 1, y: { n: 0, m: 1 } } },
      dynamicVariables: { x: 1, w: 2 }
    });
    const b = buildApiCallFingerprint({
      agentId: "a1",
      dialNumber: DIAL,
      metadata: { a: { y: { m: 1, n: 0 }, z: 1 }, b: 2 },
      dynamicVariables: { w: 2, x: 1 }
    });
    expect(a).toBe(b);
    expect(buildApiCallFingerprint({ agentId: "a1", dialNumber: DIAL, metadata: undefined })).toBe(
      buildApiCallFingerprint({ agentId: "a1", dialNumber: DIAL, metadata: null })
    );
    expect(stableJson({ b: 1, a: undefined })).toBe('{"a":null,"b":1}');
  });

  it("CANONICALIZACION en el flujo: metadata con otro orden -> replay, no 409", async () => {
    armarMocks();
    const fingerprint = buildApiCallFingerprint({
      agentId: "a1",
      dialNumber: DIAL,
      metadata: { a: 1, b: { c: 2, d: 3 } }
    });
    prismaMock.apiCall.findUnique.mockResolvedValue({ id: "c-viejo", requestFingerprint: fingerprint });
    const call = await createApiCall({
      agentId: "a1",
      toNumber: DIAL,
      metadata: { b: { d: 3, c: 2 }, a: 1 },
      idempotencyKey: "k-1"
    });
    expect(call.idempotentReplayed).toBe(true);
  });

  it("NUMERO EQUIVALENTE: '+51 956 763 583' y '51956763583' comparten fingerprint -> replay", async () => {
    armarMocks();
    const fingerprint = buildApiCallFingerprint({ agentId: "a1", dialNumber: DIAL });
    prismaMock.apiCall.findUnique.mockResolvedValue({ id: "c-viejo", requestFingerprint: fingerprint });
    const call = await createApiCall({ agentId: "a1", toNumber: "+51 956 763 583", idempotencyKey: "k-1" });
    expect(call.idempotentReplayed).toBe(true);
    expect(amiMock.originateAsteriskCall).not.toHaveBeenCalled();
  });

  it("CARRERA (P2002): gana el otro request -> replay, sesion huerfana cerrada, sin originate", async () => {
    armarMocks();
    const fingerprint = buildApiCallFingerprint({ agentId: "a1", dialNumber: DIAL });
    prismaMock.apiCall.findUnique
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({ id: "c-ganador", requestFingerprint: fingerprint });
    prismaMock.apiCall.create.mockRejectedValue(p2002(["idempotency_key"]));
    const call = await createApiCall({ agentId: "a1", toNumber: DIAL, idempotencyKey: "k-1" });
    expect(call.id).toBe("c-ganador");
    expect(call.idempotentReplayed).toBe(true);
    expect(amiMock.originateAsteriskCall).not.toHaveBeenCalled();
    const sessionUpdate = prismaMock.voiceSession.update.mock.calls[0][0].data;
    expect(sessionUpdate.status).toBe("FAILED");
    expect(sessionUpdate.endedAt).toBeInstanceOf(Date);
  });

  it("CARRERA con fingerprint distinto -> 409 y sin originate", async () => {
    armarMocks();
    prismaMock.apiCall.findUnique
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({ id: "c-ganador", requestFingerprint: "otro".padEnd(64, "0") });
    prismaMock.apiCall.create.mockRejectedValue(p2002(["idempotency_key"]));
    await expect(createApiCall({ agentId: "a1", toNumber: DIAL, idempotencyKey: "k-1" })).rejects.toMatchObject({ status: 409 });
    expect(amiMock.originateAsteriskCall).not.toHaveBeenCalled();
  });

  it("P2002 de OTRA unica (session_id) -> se re-lanza tal cual, no se disfraza de replay", async () => {
    armarMocks();
    prismaMock.apiCall.findUnique.mockResolvedValue(null);
    prismaMock.apiCall.create.mockRejectedValue(p2002(["session_id"]));
    await expect(createApiCall({ agentId: "a1", toNumber: DIAL, idempotencyKey: "k-1" })).rejects.toMatchObject({ code: "P2002" });
    expect(amiMock.originateAsteriskCall).not.toHaveBeenCalled();
  });

  it("FALLO DE MARCACION NO LIBERA LA CLAVE: el reintento replica el error sin volver a marcar", async () => {
    armarMocks();
    amiMock.originateAsteriskCall.mockRejectedValue(new Error("read ECONNRESET"));
    await expect(createApiCall({ agentId: "a1", toNumber: DIAL, idempotencyKey: "k-9" })).rejects.toMatchObject({ status: 502 });
    const errorUpdate = prismaMock.apiCall.update.mock.calls[0][0].data;
    expect("idempotencyKey" in errorUpdate).toBe(false); // la clave sobrevive al fallo
    expect(amiMock.originateAsteriskCall).toHaveBeenCalledTimes(1);

    // 2o intento con la MISMA clave: la fila en error se replica, cero marcaciones extra.
    const fingerprint = buildApiCallFingerprint({ agentId: "a1", dialNumber: DIAL });
    prismaMock.apiCall.findUnique.mockResolvedValue({
      id: "c-err",
      status: "error",
      disconnectionReason: "originate_failed: read ECONNRESET",
      requestFingerprint: fingerprint
    });
    const replay = await createApiCall({ agentId: "a1", toNumber: DIAL, idempotencyKey: "k-9" });
    expect(replay.status).toBe("error");
    expect(replay.idempotentReplayed).toBe(true);
    expect(amiMock.originateAsteriskCall).toHaveBeenCalledTimes(1); // total acumulado
  });

  it("SCOPE POR API KEY: la clave cruda se namespacea por consumidor", async () => {
    expect(buildApiCallIdempotencyKey("key-A", "k-1")).toBe("key-A:k-1");
    expect(buildApiCallIdempotencyKey(null, "k-1")).toBe("global:k-1");
    for (const [apiKeyId, esperado] of [
      ["key-A", "key-A:k-1"],
      ["key-B", "key-B:k-1"],
      [undefined, "global:k-1"]
    ] as const) {
      armarMocks();
      await createApiCall({ agentId: "a1", toNumber: DIAL, idempotencyKey: "k-1", apiKeyId });
      expect(prismaMock.apiCall.findUnique.mock.calls[0][0]).toEqual({ where: { idempotencyKey: esperado } });
    }
  });
});

describe("createApiCall: lista blanca de destinos", () => {
  const AGENT = { id: "a1", name: "Agente", prompt: "x", active: true, voice: null };
  const DIAL = "51956763583";
  const ORIGINAL = { allow: env.VOICEAPI_ALLOWED_DESTINATIONS, dialing: env.VOICEAPI_DIALING_ENABLED };

  // OJO: en este archivo normalizeOutboundPhoneNumber esta mockeada como
  // digits-strip, asi que la lista se escribe ya en formato 51XXXXXXXXX. La
  // cobertura del formato real vive en voiceapi-destination-policy.test.ts.
  afterEach(() => {
    (env as any).VOICEAPI_ALLOWED_DESTINATIONS = ORIGINAL.allow;
    (env as any).VOICEAPI_DIALING_ENABLED = ORIGINAL.dialing;
  });

  function armarMocks() {
    vi.clearAllMocks();
    prismaMock.apiAgent.findUnique.mockResolvedValue(AGENT);
    prismaMock.voiceSession.create.mockResolvedValue({ id: "sess-1" });
    prismaMock.voiceSession.update.mockResolvedValue({});
    prismaMock.apiCall.findUnique.mockResolvedValue(null);
    prismaMock.apiCall.create.mockImplementation(async ({ data }: any) => ({ ...data }));
    prismaMock.apiCall.update.mockResolvedValue({});
    amiMock.originateAsteriskCall.mockResolvedValue({ response: "Success" });
  }

  it("destino bloqueado -> 403 con CERO efectos secundarios", async () => {
    armarMocks();
    (env as any).VOICEAPI_ALLOWED_DESTINATIONS = "51999888777";
    await expect(createApiCall({ agentId: "a1", toNumber: DIAL })).rejects.toMatchObject({ status: 403 });
    expect(prismaMock.voiceSession.create).not.toHaveBeenCalled();
    expect(prismaMock.apiCall.create).not.toHaveBeenCalled();
    expect(prismaMock.apiCall.update).not.toHaveBeenCalled();
    expect(amiMock.originateAsteriskCall).not.toHaveBeenCalled();
  });

  it("destino permitido con lista configurada -> camino feliz intacto", async () => {
    armarMocks();
    (env as any).VOICEAPI_ALLOWED_DESTINATIONS = DIAL;
    const call = await createApiCall({ agentId: "a1", toNumber: DIAL });
    expect(call.status).toBe("registered");
    expect(amiMock.originateAsteriskCall).toHaveBeenCalledTimes(1);
    expect(amiMock.originateAsteriskCall.mock.calls[0][0].phoneNumber).toBe(DIAL);
  });

  it("to_number con '+' contra lista sin '+' -> permitido (se compara el normalizado)", async () => {
    armarMocks();
    (env as any).VOICEAPI_ALLOWED_DESTINATIONS = DIAL;
    await createApiCall({ agentId: "a1", toNumber: `+${DIAL}` });
    expect(amiMock.originateAsteriskCall).toHaveBeenCalledTimes(1);
  });

  it("kill-switch con lista vacia -> 403 y ningun create/originate", async () => {
    armarMocks();
    (env as any).VOICEAPI_ALLOWED_DESTINATIONS = "";
    (env as any).VOICEAPI_DIALING_ENABLED = false;
    await expect(createApiCall({ agentId: "a1", toNumber: DIAL })).rejects.toMatchObject({ status: 403 });
    expect(prismaMock.apiCall.create).not.toHaveBeenCalled();
    expect(amiMock.originateAsteriskCall).not.toHaveBeenCalled();
  });

  it("precedencia de errores: 404 del agente y 400 del numero mandan sobre el 403", async () => {
    armarMocks();
    (env as any).VOICEAPI_ALLOWED_DESTINATIONS = "51999888777";
    prismaMock.apiAgent.findUnique.mockResolvedValue(null);
    await expect(createApiCall({ agentId: "a1", toNumber: DIAL })).rejects.toMatchObject({ status: 404 });
    expect(amiMock.originateAsteriskCall).not.toHaveBeenCalled();

    armarMocks();
    (env as any).VOICEAPI_ALLOWED_DESTINATIONS = "51999888777";
    await expect(createApiCall({ agentId: "a1", toNumber: "12" })).rejects.toMatchObject({ status: 400 });
    expect(amiMock.originateAsteriskCall).not.toHaveBeenCalled();
  });
});

describe("grabacion en /v1", () => {
  const ORIGINAL_BASE = env.VOICE_API_PUBLIC_BASE_URL;
  const ENTRY = { kind: "bridge", path: "/tmp/x.wav", bytes: 100, exists: true };

  beforeEach(() => {
    vi.clearAllMocks();
    (env as any).VOICE_API_PUBLIC_BASE_URL = ORIGINAL_BASE;
    recordingsMock.hasSessionRecording.mockReturnValue(true);
    recordingsMock.pickSessionRecording.mockReturnValue(ENTRY);
  });

  it("resolveApiCallRecording: call inexistente -> 404 sin tocar disco", async () => {
    prismaMock.apiCall.findUnique.mockResolvedValue(null);
    await expect(resolveApiCallRecording("c1")).rejects.toMatchObject({ statusCode: 404, message: "call no encontrada" });
    expect(recordingsMock.pickSessionRecording).not.toHaveBeenCalled();
  });

  it("resolveApiCallRecording: call sin sessionId -> 404 sin tocar disco", async () => {
    prismaMock.apiCall.findUnique.mockResolvedValue({ id: "c1", sessionId: null });
    await expect(resolveApiCallRecording("c1")).rejects.toMatchObject({ statusCode: 404, message: "call sin grabacion" });
    expect(recordingsMock.pickSessionRecording).not.toHaveBeenCalled();
  });

  it("resolveApiCallRecording: delega en pickSessionRecording con (sessionId, kind)", async () => {
    prismaMock.apiCall.findUnique.mockResolvedValue({ id: "c1", sessionId: "sess-1" });
    const sinKind = await resolveApiCallRecording("c1");
    expect(recordingsMock.pickSessionRecording).toHaveBeenCalledWith("sess-1", undefined);
    expect(sinKind).toEqual({ call: { id: "c1", sessionId: "sess-1" }, entry: ENTRY });
    await resolveApiCallRecording("c1", "outbound");
    expect(recordingsMock.pickSessionRecording).toHaveBeenLastCalledWith("sess-1", "outbound");
  });

  it("resolveApiCallRecording propaga el 404 de pickSessionRecording (no lo degrada a 500)", async () => {
    prismaMock.apiCall.findUnique.mockResolvedValue({ id: "c1", sessionId: "sess-1" });
    recordingsMock.pickSessionRecording.mockImplementation(() => {
      throw Object.assign(new Error("Grabacion no encontrada"), { statusCode: 404 });
    });
    await expect(resolveApiCallRecording("c1")).rejects.toMatchObject({ statusCode: 404 });
  });

  it("apiCallRecordingUrl: ruta relativa, absoluta sin doble barra y null cuando no aplica", () => {
    expect(apiCallRecordingUrl({ id: "c1", sessionId: "sess-1" })).toBe("/v1/calls/c1/recording");
    (env as any).VOICE_API_PUBLIC_BASE_URL = "https://api.test/";
    expect(apiCallRecordingUrl({ id: "c1", sessionId: "sess-1" })).toBe("https://api.test/v1/calls/c1/recording");
    (env as any).VOICE_API_PUBLIC_BASE_URL = ORIGINAL_BASE;

    recordingsMock.hasSessionRecording.mockReturnValue(false);
    expect(apiCallRecordingUrl({ id: "c1", sessionId: "sess-1" })).toBeNull();

    recordingsMock.hasSessionRecording.mockClear();
    expect(apiCallRecordingUrl({ id: "c1", sessionId: null })).toBeNull();
    expect(recordingsMock.hasSessionRecording).not.toHaveBeenCalled();
  });

  it("serializeApiCall: sin 3er argumento NO aparece recording_url (contrato intacto)", () => {
    const base = { id: "c1", agentId: "a1", status: "ended" };
    expect("recording_url" in serializeApiCall(base, [])).toBe(false);
    expect(serializeApiCall(base, [], { recordingUrl: null }).recording_url).toBeNull();
    expect(serializeApiCall(base, [], { recordingUrl: "/v1/calls/c1/recording" }).recording_url).toBe("/v1/calls/c1/recording");
  });

  it("closeApiCall publica recording_url en call_ended y call_analyzed", async () => {
    const turns = [
      { speaker: "DIANA", outputText: "Hola" },
      { speaker: "CUSTOMER", inputText: "Buenas" },
      { speaker: "DIANA", outputText: "Adios" }
    ];
    prismaMock.apiCall.findUnique.mockResolvedValue({ id: "c1", agentId: "a1", status: "in_progress", startedAt: new Date(0) });
    prismaMock.apiCall.update.mockImplementation(async ({ data }: any) => ({
      id: "c1",
      agentId: "a1",
      sessionId: "sess-1",
      ...data
    }));
    prismaMock.outboxEvent.create.mockResolvedValue({});
    prismaMock.apiAgent.findUnique.mockResolvedValue({ id: "a1", webhookUrl: null });
    closureMock.summarizeTranscript.mockResolvedValue("resumen");

    await closeApiCall({ id: "sess-1", metadata: { apiCallId: "c1" }, turns });
    const eventos = prismaMock.outboxEvent.create.mock.calls.map((c: any) => c[0].data.payload);
    expect(eventos.map((e: any) => e.event)).toEqual(["call_ended", "call_analyzed"]);
    for (const evento of eventos) expect(evento.call.recording_url).toBe("/v1/calls/c1/recording");
  });

  it("closeApiCall: si el lookup de grabacion lanza, la llamada se cierra igual (degrada a null)", async () => {
    recordingsMock.hasSessionRecording.mockImplementation(() => {
      throw new Error("disco ilegible");
    });
    prismaMock.apiCall.findUnique.mockResolvedValue({ id: "c1", agentId: "a1", status: "in_progress", startedAt: new Date(0) });
    prismaMock.apiCall.update.mockImplementation(async ({ data }: any) => ({ id: "c1", agentId: "a1", sessionId: "sess-1", ...data }));
    prismaMock.outboxEvent.create.mockResolvedValue({});
    prismaMock.apiAgent.findUnique.mockResolvedValue({ id: "a1", webhookUrl: null });
    await closeApiCall({ id: "sess-1", metadata: { apiCallId: "c1" }, turns: [] });
    expect(prismaMock.apiCall.update.mock.calls[0][0].data.status).toBe("ended");
    // El webhook sale igual, con recording_url null: un fallo de disco no puede
    // impedir que el consumidor se entere del cierre.
    const payload = prismaMock.outboxEvent.create.mock.calls[0][0].data.payload;
    expect(payload.event).toBe("call_ended");
    expect(payload.call.recording_url).toBeNull();
  });
});

describe("serializacion y firma", () => {
  it("serializeApiCall produce el shape simil-Retell con transcript", () => {
    const out = serializeApiCall(
      { id: "c1", agentId: "a1", status: "ended", toNumber: "51999", durationSeconds: 30, summary: "resumen" },
      [
        { speaker: "DIANA", outputText: "Hola" },
        { speaker: "CUSTOMER", inputText: "Buenas" }
      ]
    );
    expect(out).toMatchObject({ call_id: "c1", agent_id: "a1", call_status: "ended", duration_seconds: 30 });
    expect(out.transcript).toEqual([
      { role: "agent", content: "Hola" },
      { role: "user", content: "Buenas" }
    ]);
    expect(out.call_analysis).toEqual({ call_summary: "resumen" });
  });

  it("firma HMAC estable del body", () => {
    const sig = signWebhookBody('{"a":1}', "secreto");
    expect(sig).toMatch(/^[0-9a-f]{64}$/);
    expect(signWebhookBody('{"a":1}', "secreto")).toBe(sig);
    expect(signWebhookBody('{"a":2}', "secreto")).not.toBe(sig);
  });
});
