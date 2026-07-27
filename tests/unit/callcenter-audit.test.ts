import { beforeEach, describe, expect, it, vi } from "vitest";

// prisma mockeado: la auditoria y el listener AMI corren su codigo real sobre un
// prisma falso, para verificar QUE se persiste sin tocar una DB.
const prismaMock = vi.hoisted(() => {
  const delegate = () => ({
    create: vi.fn(async () => ({ id: "att-1" })),
    update: vi.fn(async () => ({})),
    updateMany: vi.fn(async () => ({ count: 1 })),
    findUnique: vi.fn(async () => null),
    findMany: vi.fn(async () => [])
  });
  return { campaignRun: delegate(), callAttempt: delegate() };
});
vi.mock("../../src/config/database.js", () => ({ prisma: prismaMock }));

import {
  createCallAttempt,
  markAnsweredBySession,
  markTransferredBySession,
  mapDialResultToDashboardStatus
} from "../../src/modules/callcenter/callcenter.audit.js";
import {
  handleAmiEvent,
  hangupCauseText,
  mapDialStatusToResult,
  parseAmiEventBlock
} from "../../src/modules/asterisk/ami-events.js";

beforeEach(() => {
  for (const model of Object.values(prismaMock)) {
    for (const fn of Object.values(model)) fn.mockClear();
  }
});

describe("callcenter.audit escritura", () => {
  it("createCallAttempt persiste el intento con dialResult QUEUED por defecto", async () => {
    await createCallAttempt({ campaignRunId: "cc-1", customerId: "cust-1", phone: "999888777" });
    expect(prismaMock.callAttempt.create).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ campaignRunId: "cc-1", phone: "999888777", dialResult: "QUEUED" })
    }));
  });

  it("markAnsweredBySession fija answered + answeredAt por sessionId", async () => {
    await markAnsweredBySession("sess-1");
    expect(prismaMock.callAttempt.updateMany).toHaveBeenCalledWith(expect.objectContaining({
      where: { sessionId: "sess-1" },
      data: expect.objectContaining({ answered: true, dialResult: "ANSWERED" })
    }));
  });

  it("markTransferredBySession registra la transferencia y su resultado", async () => {
    await markTransferredBySession("sess-2", { ok: true, channel: "PJSIP/op", message: "Canal redirigido" });
    const call = (prismaMock.callAttempt.updateMany.mock.calls[0] as any[])[0];
    expect(call.where).toEqual({ sessionId: "sess-2" });
    expect(call.data).toMatchObject({ transferred: true, operatorAnswered: true });
    expect(call.data.transferResult).toContain("ok");
  });
});

describe("mapDialResultToDashboardStatus", () => {
  it("mapea los desenlaces internos al contrato del dashboard", () => {
    expect(mapDialResultToDashboardStatus({ dialResult: "QUEUED" })).toBe("QUEUED");
    expect(mapDialResultToDashboardStatus({ dialResult: "RINGING" })).toBe("RINGING");
    expect(mapDialResultToDashboardStatus({ dialResult: "ANSWERED" })).toBe("EN_ESPERA");
    expect(mapDialResultToDashboardStatus({ dialResult: "ANSWERED", transferred: true })).toBe("ANSWERED_TRANSFERRED");
    expect(mapDialResultToDashboardStatus({ dialResult: "NO_ANSWER" })).toBe("NO_ANSWER");
    expect(mapDialResultToDashboardStatus({ dialResult: "CANCELLED" })).toBe("CANCELLED");
    expect(mapDialResultToDashboardStatus({ dialResult: "BUSY" })).toBe("FAILED");
    expect(mapDialResultToDashboardStatus({ dialResult: "FAILED" })).toBe("FAILED");
  });
});

describe("ami-events parseo", () => {
  it("parseAmiEventBlock convierte lineas Key: Value a claves en minuscula", () => {
    const event = parseAmiEventBlock("Event: Hangup\r\nChannel: PJSIP/x\r\nCause: 16");
    expect(event).toMatchObject({ event: "Hangup", channel: "PJSIP/x", cause: "16" });
  });

  it("mapDialStatusToResult mapea DialStatus a desenlace (ANSWER = null)", () => {
    expect(mapDialStatusToResult("ANSWER")).toBeNull();
    expect(mapDialStatusToResult("BUSY")).toBe("BUSY");
    expect(mapDialStatusToResult("NOANSWER")).toBe("NO_ANSWER");
    expect(mapDialStatusToResult("CANCEL")).toBe("NO_ANSWER");
    expect(mapDialStatusToResult("CONGESTION")).toBe("FAILED");
    expect(mapDialStatusToResult("CHANUNAVAIL")).toBe("FAILED");
  });

  it("hangupCauseText combina codigo y texto de causa", () => {
    expect(hangupCauseText({ cause: "16", "cause-txt": "Normal Clearing" })).toBe("16 Normal Clearing");
    expect(hangupCauseText({ cause: "17" })).toBe("17");
  });
});

describe("ami-events handleAmiEvent (correlacion canal -> sesion)", () => {
  it("VarSet correlaciona; DialEnd NOANSWER y Hangup escriben el desenlace por sesion", async () => {
    await handleAmiEvent({ event: "VarSet", channel: "PJSIP/x-1", variable: "DIANA_SESSION_ID", value: "sess-ami" });
    // VarSet no escribe en DB, solo correlaciona.
    expect(prismaMock.callAttempt.updateMany).not.toHaveBeenCalled();

    await handleAmiEvent({ event: "DialEnd", channel: "PJSIP/x-1", dialstatus: "NOANSWER" });
    expect(prismaMock.callAttempt.updateMany).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({ sessionId: "sess-ami" }),
      data: expect.objectContaining({ dialResult: "NO_ANSWER" })
    }));

    await handleAmiEvent({ event: "Hangup", channel: "PJSIP/x-1", cause: "16", "cause-txt": "Normal Clearing" });
    expect(prismaMock.callAttempt.updateMany).toHaveBeenCalledWith(expect.objectContaining({
      where: { sessionId: "sess-ami" },
      data: expect.objectContaining({ hangupCause: "16 Normal Clearing" })
    }));
  });
});
