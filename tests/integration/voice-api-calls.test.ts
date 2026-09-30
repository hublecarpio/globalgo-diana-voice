import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// Suite de la RUTA POST /v1/calls (idempotencia). Sin gate: la logica del gate
// vive en auth-gate.test.ts. Prisma, AMI y el motor realtime van mockeados: no
// se abre ningun socket ni se marca ningun numero.
process.env.API_AUTH_ENFORCED = "false";

const prismaMock = vi.hoisted(() => ({
  $queryRaw: vi.fn(),
  apiAgent: { findUnique: vi.fn() },
  apiCall: { findUnique: vi.fn(), create: vi.fn(), update: vi.fn(), findMany: vi.fn() },
  voiceSession: { create: vi.fn(), update: vi.fn() },
  voiceTurn: { findMany: vi.fn() },
  systemLog: { create: vi.fn() },
  rolePermission: { findMany: vi.fn() }
}));
vi.mock("../../src/config/database.js", () => ({ prisma: prismaMock }));

const amiMock = vi.hoisted(() => ({
  originateAsteriskCall: vi.fn(),
  normalizeOutboundPhoneNumber: (n: string) => n.replace(/\D/g, "")
}));
// Mock PARCIAL: la app importa mas cosas del cliente AMI (status, redirect...),
// asi que se conserva el modulo real y solo se intercepta el originate.
vi.mock("../../src/modules/asterisk/ami.client.js", async (importOriginal) => ({
  ...((await importOriginal()) as object),
  ...amiMock
}));
vi.mock("../../src/modules/voice/realtime-session.js", () => ({ prepareRealtimeSession: vi.fn() }));

const AGENT_ID = "44444444-4444-4444-8444-444444444444";
const DIAL = "51956763583";

let app: any = null;

async function buildAppOnce() {
  const { buildApp } = await import("../../src/app.js");
  return buildApp();
}

beforeEach(() => {
  vi.clearAllMocks();
  prismaMock.systemLog.create.mockResolvedValue({ id: "log-1" });
  prismaMock.rolePermission.findMany.mockResolvedValue([]);
  prismaMock.apiAgent.findUnique.mockResolvedValue({ id: AGENT_ID, name: "Agente", prompt: "x", active: true, voice: null });
  prismaMock.voiceSession.create.mockResolvedValue({ id: "sess-1" });
  prismaMock.voiceSession.update.mockResolvedValue({});
  prismaMock.apiCall.findUnique.mockResolvedValue(null);
  prismaMock.apiCall.create.mockImplementation(async ({ data }: any) => ({ ...data, createdAt: new Date(0) }));
  prismaMock.apiCall.update.mockResolvedValue({});
  amiMock.originateAsteriskCall.mockResolvedValue({ response: "Success" });
});

afterEach(async () => {
  if (app) {
    await app.close();
    app = null;
  }
});

describe("POST /v1/calls: idempotencia por ruta", () => {
  it("acepta idempotency_key y NO la expone en la respuesta", async () => {
    app = await buildAppOnce();
    const res = await app.inject({
      method: "POST",
      url: "/v1/calls",
      payload: { agent_id: AGENT_ID, to_number: DIAL, idempotency_key: "k-ruta-1" }
    });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect("idempotency_key" in body).toBe(false);
    expect("request_fingerprint" in body).toBe(false);
    expect(body.call_status).toBe("registered");
    expect(res.headers["x-idempotent-replay"]).toBeUndefined();
  });

  it("replay: mismo call_id, header x-idempotent-replay y sin originar", async () => {
    app = await buildAppOnce();
    const { buildApiCallFingerprint } = await import("../../src/modules/voiceapi/voice-api.service.js");
    prismaMock.apiCall.findUnique.mockResolvedValue({
      id: "c-viejo",
      agentId: AGENT_ID,
      status: "registered",
      toNumber: DIAL,
      requestFingerprint: buildApiCallFingerprint({ agentId: AGENT_ID, dialNumber: DIAL })
    });
    const res = await app.inject({
      method: "POST",
      url: "/v1/calls",
      payload: { agent_id: AGENT_ID, to_number: DIAL, idempotency_key: "k-ruta-1" }
    });
    expect(res.statusCode).toBe(200);
    expect(res.headers["x-idempotent-replay"]).toBe("true");
    expect(res.json().call_id).toBe("c-viejo");
    expect(amiMock.originateAsteriskCall).not.toHaveBeenCalled();
  });

  it("misma clave con to_number distinto -> 409", async () => {
    app = await buildAppOnce();
    const { buildApiCallFingerprint } = await import("../../src/modules/voiceapi/voice-api.service.js");
    prismaMock.apiCall.findUnique.mockResolvedValue({
      id: "c-viejo",
      agentId: AGENT_ID,
      requestFingerprint: buildApiCallFingerprint({ agentId: AGENT_ID, dialNumber: DIAL })
    });
    const res = await app.inject({
      method: "POST",
      url: "/v1/calls",
      payload: { agent_id: AGENT_ID, to_number: "51999888777", idempotency_key: "k-ruta-1" }
    });
    expect(res.statusCode).toBe(409);
    expect(res.json().message).toMatch(/payload distinto/i);
    expect(amiMock.originateAsteriskCall).not.toHaveBeenCalled();
  });

  it("la clave puede viajar en el header Idempotency-Key", async () => {
    app = await buildAppOnce();
    const { buildApiCallFingerprint } = await import("../../src/modules/voiceapi/voice-api.service.js");
    prismaMock.apiCall.findUnique.mockResolvedValue({
      id: "c-viejo",
      agentId: AGENT_ID,
      status: "registered",
      requestFingerprint: buildApiCallFingerprint({ agentId: AGENT_ID, dialNumber: DIAL })
    });
    const res = await app.inject({
      method: "POST",
      url: "/v1/calls",
      headers: { "idempotency-key": "k-header" },
      payload: { agent_id: AGENT_ID, to_number: DIAL }
    });
    expect(res.statusCode).toBe(200);
    expect(res.headers["x-idempotent-replay"]).toBe("true");
    expect(prismaMock.apiCall.findUnique.mock.calls[0][0]).toEqual({ where: { idempotencyKey: "global:k-header" } });
  });

  it("idempotency_key demasiado larga -> rechazada por zod, sin crear ni marcar", async () => {
    app = await buildAppOnce();
    const res = await app.inject({
      method: "POST",
      url: "/v1/calls",
      payload: { agent_id: AGENT_ID, to_number: DIAL, idempotency_key: "x".repeat(300) }
    });
    // Defecto PREEXISTENTE del repo (no introducido aqui): el ZodError no lleva
    // statusCode, asi que el errorHandler global lo devuelve como 500. Lo que
    // importa para este cambio es que la peticion se corta antes de cualquier
    // efecto: ni fila ni marcacion.
    expect(res.statusCode).toBe(500);
    expect(prismaMock.apiCall.create).not.toHaveBeenCalled();
    expect(amiMock.originateAsteriskCall).not.toHaveBeenCalled();
  });
});
