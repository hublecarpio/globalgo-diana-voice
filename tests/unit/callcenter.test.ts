import { beforeEach, describe, expect, it, vi } from "vitest";

const prismaMock = vi.hoisted(() => ({ customer: { findFirst: vi.fn() } }));
vi.mock("../../src/config/database.js", () => ({ prisma: prismaMock }));

const bulkMock = vi.hoisted(() => ({ startBulkDial: vi.fn(), bulkGroupStatus: vi.fn() }));
vi.mock("../../src/modules/voice/bulk-dialer.js", () => bulkMock);

// La capa de auditoria (DB) se mockea: estas pruebas cubren la logica de memoria
// (resolucion de cartera, reconciliacion, ganador unico). getCampaignRunWithItems
// devuelve null para forzar el mapeo desde el estado en memoria.
const auditMock = vi.hoisted(() => ({
  createCampaignRun: vi.fn(async () => ({ id: "run" })),
  createCallAttempt: vi.fn(async () => ({ id: "att" })),
  markAttemptRinging: vi.fn(async () => undefined),
  markAttemptFailed: vi.fn(async () => undefined),
  updateAttempt: vi.fn(async () => undefined),
  getCampaignRunWithItems: vi.fn(async () => null),
  listCampaignRuns: vi.fn(async () => []),
  listCallAttempts: vi.fn(async () => []),
  markCampaignRunDone: vi.fn(async () => undefined),
  mapDialResultToDashboardStatus: vi.fn()
}));
vi.mock("../../src/modules/callcenter/callcenter.audit.js", () => auditMock);

import { bridgeSingle, createCampaign, getCampaign } from "../../src/modules/callcenter/callcenter.service.js";

beforeEach(() => {
  prismaMock.customer.findFirst.mockReset();
  bulkMock.startBulkDial.mockReset();
  bulkMock.bulkGroupStatus.mockReset();
  auditMock.getCampaignRunWithItems.mockResolvedValue(null);
});

describe("callcenter createCampaign", () => {
  it("resuelve phones, marca FAILED los no registrados y lanza el bulk (modo cola por defecto)", async () => {
    prismaMock.customer.findFirst
      .mockResolvedValueOnce({ id: "c1", doNotCall: false, askedIfRobot: false })
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({ id: "c3", doNotCall: true, askedIfRobot: false })
      .mockResolvedValueOnce({ id: "c4", doNotCall: false, askedIfRobot: false });
    bulkMock.startBulkDial.mockResolvedValue({
      groupId: "g1",
      originated: [{ customerId: "c1", sessionId: "s1" }, { customerId: "c4", sessionId: "s4" }],
      failed: []
    });

    const { id } = await createCampaign({ phones: ["111", "222", "333", "444"], operatorNumber: "51992544801", name: "QA" });

    // Por defecto la campana usa el modo "queue" (espera con musica; nadie se cuelga).
    expect(bulkMock.startBulkDial).toHaveBeenCalledWith(expect.objectContaining({
      customerIds: ["c1", "c4"],
      mode: "queue"
    }));

    bulkMock.bulkGroupStatus.mockReturnValue({ mode: "queue", done: false, winnerSessionId: null, sessions: ["s1", "s4"] });
    const campaign = (await getCampaign(id))!;
    const byPhone = Object.fromEntries(campaign.items.map((item) => [item.phone, item.status]));

    expect(byPhone["111"]).toBe("RINGING");
    expect(byPhone["222"]).toBe("FAILED"); // no registrado
    expect(byPhone["333"]).toBe("FAILED"); // doNotCall
    expect(byPhone["444"]).toBe("RINGING");
    expect(campaign.items.find((item) => item.phone === "111")?.sessionId).toBe("s1");
    expect(campaign.operatorNumber).toBe("51992544801");
    expect(campaign.name).toBe("QA");
  });

  it("modo legacy transfer_first_answer: el primero que contesta transfiere y el resto se cancela", async () => {
    prismaMock.customer.findFirst
      .mockResolvedValueOnce({ id: "c1", doNotCall: false, askedIfRobot: false })
      .mockResolvedValueOnce({ id: "c2", doNotCall: false, askedIfRobot: false });
    bulkMock.startBulkDial.mockResolvedValue({
      groupId: "g2",
      originated: [{ customerId: "c1", sessionId: "s1" }, { customerId: "c2", sessionId: "s2" }],
      failed: []
    });

    // Forzamos el modo legacy explicito: con ganador unico se reconcilia en memoria.
    const { id } = await createCampaign({ phones: ["111", "222"], mode: "transfer_first_answer" });
    expect(bulkMock.startBulkDial).toHaveBeenCalledWith(expect.objectContaining({ mode: "transfer_first_answer" }));

    bulkMock.bulkGroupStatus.mockReturnValue({ mode: "transfer_first_answer", done: true, winnerSessionId: "s2", sessions: ["s1", "s2"] });
    const campaign = (await getCampaign(id))!;
    const byPhone = Object.fromEntries(campaign.items.map((item) => [item.phone, item.status]));

    expect(byPhone["222"]).toBe("ANSWERED_TRANSFERRED");
    expect(byPhone["111"]).toBe("CANCELLED");
  });

  it("marca FAILED al elegible cuyo originate falla en el bulk", async () => {
    prismaMock.customer.findFirst.mockResolvedValueOnce({ id: "c1", doNotCall: false, askedIfRobot: false });
    bulkMock.startBulkDial.mockResolvedValue({ groupId: "g3", originated: [], failed: [{ customerId: "c1", error: "originate rechazado" }] });

    const { id } = await createCampaign({ phones: ["111"] });
    bulkMock.bulkGroupStatus.mockReturnValue({ done: false, winnerSessionId: null, sessions: [] });
    const campaign = (await getCampaign(id))!;

    expect(campaign.items[0].status).toBe("FAILED");
  });
});

describe("callcenter bridgeSingle", () => {
  it("origina una sola llamada y devuelve el sessionId", async () => {
    prismaMock.customer.findFirst.mockResolvedValue({ id: "c9", doNotCall: false, askedIfRobot: false });
    bulkMock.startBulkDial.mockResolvedValue({ groupId: "g9", originated: [{ customerId: "c9", sessionId: "sess9" }], failed: [] });

    await expect(bridgeSingle({ phone: "999" })).resolves.toEqual({ sessionId: "sess9" });
  });

  it("rechaza numeros no registrados en la cartera", async () => {
    prismaMock.customer.findFirst.mockResolvedValue(null);
    await expect(bridgeSingle({ phone: "000" })).rejects.toThrow(/no registrado/i);
    expect(bulkMock.startBulkDial).not.toHaveBeenCalled();
  });
});

describe("phoneVariants (tolerancia de formato E.164/local)", () => {
  it("genera variantes con y sin prefijo 51 para matchear la cartera", async () => {
    const { phoneVariants } = await import("../../src/modules/callcenter/callcenter.service.js");
    const v1 = phoneVariants("51992544801");
    expect(v1).toContain("51992544801");
    expect(v1).toContain("992544801");   // local 9 digitos (como esta en cartera)
    const v2 = phoneVariants("922978656");
    expect(v2).toContain("922978656");
    expect(v2).toContain("51922978656"); // E.164
  });
});
