import { beforeEach, describe, expect, it, vi } from "vitest";

// Sin Redis: el servicio cae al mapa en memoria (mismo patron que bulk-dialer).
vi.mock("../../src/config/redis.js", () => ({ getRedis: async () => null }));

const auditMock = vi.hoisted(() => ({
  applyAmiOutcomeBySession: vi.fn(async () => undefined),
  markAgentConnectedBySession: vi.fn(async () => undefined)
}));
vi.mock("../../src/modules/callcenter/callcenter.audit.js", () => auditMock);

import {
  clearAgentActiveCall,
  clearAgentActiveCallBySession,
  extractPhoneFromQueueInterface,
  getAgentActiveCall,
  setAgentActiveCall
} from "../../src/modules/operators/agent-screen.service.js";
import { handleAmiEvent } from "../../src/modules/asterisk/ami-events.js";

beforeEach(() => vi.clearAllMocks());

describe("extractPhoneFromQueueInterface", () => {
  it("extrae el telefono de Local/<phone>@diana-agent-dial/n", () => {
    expect(extractPhoneFromQueueInterface("Local/51999888777@diana-agent-dial/n")).toBe("51999888777");
  });
  it("interfaces no reconocidas -> null", () => {
    expect(extractPhoneFromQueueInterface("PJSIP/operador-1")).toBeNull();
    expect(extractPhoneFromQueueInterface(undefined)).toBeNull();
  });
});

describe("mapa de llamada activa por operador (fallback memoria)", () => {
  it("set/get/clear por telefono", async () => {
    await setAgentActiveCall("51999888777", "sess-1");
    expect((await getAgentActiveCall("51999888777"))?.sessionId).toBe("sess-1");
    await clearAgentActiveCall("51999888777");
    expect(await getAgentActiveCall("51999888777")).toBeNull();
  });

  it("clear por sessionId (hangup del cliente)", async () => {
    await setAgentActiveCall("51999888777", "sess-2");
    await clearAgentActiveCallBySession("sess-2");
    expect(await getAgentActiveCall("51999888777")).toBeNull();
  });
});

describe("handleAmiEvent: eventos de cola", () => {
  it("AgentConnect registra la llamada activa y persiste el agente asignado", async () => {
    // Primero el VarSet correlaciona canal -> sesion.
    await handleAmiEvent({ event: "VarSet", channel: "PJSIP/trunk-0001", variable: "DIANA_SESSION_ID", value: "sess-3" });
    await handleAmiEvent({
      event: "AgentConnect",
      queue: "diana-cobranza",
      channel: "PJSIP/trunk-0001",
      interface: "Local/51999888777@diana-agent-dial/n"
    });
    expect((await getAgentActiveCall("51999888777"))?.sessionId).toBe("sess-3");
    expect(auditMock.markAgentConnectedBySession).toHaveBeenCalledWith("sess-3", "51999888777");
  });

  it("AgentComplete limpia la pantalla del operador", async () => {
    await setAgentActiveCall("51999888777", "sess-4");
    await handleAmiEvent({ event: "AgentComplete", interface: "Local/51999888777@diana-agent-dial/n" });
    expect(await getAgentActiveCall("51999888777")).toBeNull();
  });
});
