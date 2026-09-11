import { beforeEach, describe, expect, it, vi } from "vitest";

const prismaMock = vi.hoisted(() => ({
  apiKey: { create: vi.fn(), findUnique: vi.fn(), update: vi.fn() },
  apiAgent: { findUnique: vi.fn() },
  apiCall: { findUnique: vi.fn(), update: vi.fn(), create: vi.fn() },
  voiceSession: { create: vi.fn(), update: vi.fn() },
  outboxEvent: { create: vi.fn(), updateMany: vi.fn() }
}));
vi.mock("../../src/config/database.js", () => ({ prisma: prismaMock }));

import {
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
