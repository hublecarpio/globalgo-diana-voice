import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const prismaMock = vi.hoisted(() => ({
  voiceSession: { count: vi.fn(), create: vi.fn(), update: vi.fn() },
  apiAgent: { findUnique: vi.fn() },
  apiCall: { findUnique: vi.fn(), create: vi.fn(), update: vi.fn() }
}));
vi.mock("../../src/config/database.js", () => ({ prisma: prismaMock }));

const amiMock = vi.hoisted(() => ({
  originateAsteriskCall: vi.fn(),
  normalizeOutboundPhoneNumber: (n: string) => n.replace(/\D/g, "")
}));
vi.mock("../../src/modules/asterisk/ami.client.js", () => amiMock);
vi.mock("../../src/modules/voice/realtime-session.js", () => ({ prepareRealtimeSession: vi.fn() }));
vi.mock("../../src/modules/voice/recordings.service.js", () => ({
  hasSessionRecording: vi.fn(() => false),
  pickSessionRecording: vi.fn(),
  listSessionRecordings: vi.fn(() => [])
}));

import { env } from "../../src/config/env.js";
import {
  assertVoiceSlotAvailable,
  countActiveVoiceSessions,
  hasFreeVoiceSlot
} from "../../src/modules/voice/concurrency.guard.js";
import { createApiCall } from "../../src/modules/voiceapi/voice-api.service.js";

const ORIGINAL_MAX = env.VOICE_MAX_CONCURRENT_SESSIONS;

beforeEach(() => {
  vi.clearAllMocks();
  (env as any).VOICE_MAX_CONCURRENT_SESSIONS = ORIGINAL_MAX;
});

afterEach(() => {
  (env as any).VOICE_MAX_CONCURRENT_SESSIONS = ORIGINAL_MAX;
});

describe("hasFreeVoiceSlot (pura)", () => {
  it("max=0 desactiva el limite; la frontera es active < max", () => {
    expect(hasFreeVoiceSlot({ active: 999, max: 0 })).toBe(true);
    expect(hasFreeVoiceSlot({ active: 11, max: 12 })).toBe(true);
    expect(hasFreeVoiceSlot({ active: 12, max: 12 })).toBe(false);
    expect(hasFreeVoiceSlot({ active: 13, max: 12 })).toBe(false);
    expect(hasFreeVoiceSlot({ active: 0, max: 1 })).toBe(true);
  });
});

describe("countActiveVoiceSessions", () => {
  it("cuenta ACTIVE sin endedAt dentro de la ventana anti-zombi", async () => {
    const now = new Date("2026-07-29T12:00:00.000Z");
    prismaMock.voiceSession.count.mockResolvedValue(7);
    expect(await countActiveVoiceSessions(now)).toBe(7);
    expect(prismaMock.voiceSession.count.mock.calls[0][0]).toEqual({
      where: {
        status: "ACTIVE",
        endedAt: null,
        startedAt: { gte: new Date(now.getTime() - env.VOICE_CONCURRENCY_STALE_MS) }
      }
    });
  });
});

describe("assertVoiceSlotAvailable", () => {
  it("con el limite apagado (0) es un no-op absoluto: ni consulta la BD", async () => {
    (env as any).VOICE_MAX_CONCURRENT_SESSIONS = 0;
    await expect(assertVoiceSlotAvailable("test")).resolves.toBeUndefined();
    expect(prismaMock.voiceSession.count).not.toHaveBeenCalled();
  });

  it("saturado lanza 429; con cupo no lanza", async () => {
    (env as any).VOICE_MAX_CONCURRENT_SESSIONS = 12;
    prismaMock.voiceSession.count.mockResolvedValue(12);
    await expect(assertVoiceSlotAvailable("test")).rejects.toMatchObject({
      message: "voice_concurrency_limit_reached",
      status: 429
    });
    prismaMock.voiceSession.count.mockResolvedValue(11);
    await expect(assertVoiceSlotAvailable("test")).resolves.toBeUndefined();
  });
});

describe("createApiCall bajo el limite", () => {
  const AGENT = { id: "a1", name: "Agente", prompt: "x", active: true, voice: null };
  const DIAL = "51956763583";

  function armarMocks() {
    vi.clearAllMocks();
    prismaMock.apiAgent.findUnique.mockResolvedValue(AGENT);
    prismaMock.voiceSession.create.mockResolvedValue({ id: "sess-1" });
    prismaMock.apiCall.findUnique.mockResolvedValue(null);
    prismaMock.apiCall.create.mockImplementation(async ({ data }: any) => ({ ...data }));
    amiMock.originateAsteriskCall.mockResolvedValue({ response: "Success" });
  }

  it("saturado -> 429 sin crear sesion fantasma ni originar", async () => {
    armarMocks();
    (env as any).VOICE_MAX_CONCURRENT_SESSIONS = 12;
    prismaMock.voiceSession.count.mockResolvedValue(12);
    await expect(createApiCall({ agentId: "a1", toNumber: DIAL })).rejects.toMatchObject({ status: 429 });
    expect(prismaMock.voiceSession.create).not.toHaveBeenCalled();
    expect(prismaMock.apiCall.create).not.toHaveBeenCalled();
    expect(amiMock.originateAsteriskCall).not.toHaveBeenCalled();
  });

  it("con el limite apagado el contrato de /v1 no cambia (regresion)", async () => {
    armarMocks();
    (env as any).VOICE_MAX_CONCURRENT_SESSIONS = 0;
    const call = await createApiCall({ agentId: "a1", toNumber: DIAL });
    expect(call.status).toBe("registered");
    expect(prismaMock.voiceSession.count).not.toHaveBeenCalled();
    expect(amiMock.originateAsteriskCall).toHaveBeenCalledTimes(1);
    expect(amiMock.originateAsteriskCall.mock.calls[0][0]).toEqual({ phoneNumber: DIAL, sessionId: "sess-1" });
  });
});
