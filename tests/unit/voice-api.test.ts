import { beforeEach, describe, expect, it, vi } from "vitest";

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

import { env } from "../../src/config/env.js";
import {
  createApiCall,
  createApiKey,
  renderAgentPrompt,
  serializeApiCall,
  signWebhookBody,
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
