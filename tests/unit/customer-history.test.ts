import { beforeEach, describe, expect, it, vi } from "vitest";

const prismaMock = vi.hoisted(() => ({
  customerStatusHistory: { createMany: vi.fn() },
  paymentPromise: { findFirst: vi.fn() },
  customer: { update: vi.fn() }
}));

vi.mock("../../src/config/database.js", () => ({ prisma: prismaMock }));

import { recordStatusChanges, syncCustomerPromiseDates } from "../../src/modules/customers/customer-history.service.js";

beforeEach(() => {
  vi.clearAllMocks();
  prismaMock.customerStatusHistory.createMany.mockResolvedValue({ count: 1 });
  prismaMock.paymentPromise.findFirst.mockResolvedValue(null);
  prismaMock.customer.update.mockResolvedValue({});
});

describe("recordStatusChanges", () => {
  it("registra solo los campos de estado que cambian, con autor", async () => {
    const n = await recordStatusChanges(
      "c-1",
      { collectionStatus: "EN_MORA", contactStatus: "NUEVO", delinquencyStage: 1 },
      { collectionStatus: "PROMESA", fullName: "Otro Nombre" }, // fullName no es estado
      "u-9"
    );
    expect(n).toBe(1);
    const rows = prismaMock.customerStatusHistory.createMany.mock.calls[0][0].data;
    expect(rows).toEqual([
      { customerId: "c-1", field: "collectionStatus", oldValue: "EN_MORA", newValue: "PROMESA", changedBy: "u-9" }
    ]);
  });

  it("sin cambios de estado -> no escribe nada", async () => {
    const n = await recordStatusChanges("c-1", { collectionStatus: "EN_MORA" }, { collectionStatus: "EN_MORA" }, null);
    expect(n).toBe(0);
    expect(prismaMock.customerStatusHistory.createMany).not.toHaveBeenCalled();
  });

  it("detecta varios campos a la vez (tramo y doNotCall)", async () => {
    const n = await recordStatusChanges("c-1", { delinquencyStage: 1, doNotCall: false }, { delinquencyStage: 2, doNotCall: true }, null);
    expect(n).toBe(2);
  });

  it("nunca lanza aunque la BD falle", async () => {
    prismaMock.customerStatusHistory.createMany.mockRejectedValue(new Error("db down"));
    await expect(
      recordStatusChanges("c-1", { collectionStatus: "A" }, { collectionStatus: "B" }, null)
    ).resolves.toBe(1);
  });
});

describe("syncCustomerPromiseDates", () => {
  it("fija lastPromiseDate (ultima creada) y nextPromiseDate (proxima PENDIENTE)", async () => {
    const last = new Date("2026-08-20");
    const next = new Date("2026-08-25");
    prismaMock.paymentPromise.findFirst
      .mockResolvedValueOnce({ promisedDate: last }) // orderBy createdAt desc
      .mockResolvedValueOnce({ promisedDate: next }); // PENDIENTE mas proxima
    await syncCustomerPromiseDates("c-1");
    expect(prismaMock.customer.update).toHaveBeenCalledWith({
      where: { id: "c-1" },
      data: { lastPromiseDate: last, nextPromiseDate: next }
    });
    // La consulta de "proxima" filtra por PENDIENTE.
    expect(prismaMock.paymentPromise.findFirst.mock.calls[1][0].where.status).toBe("PENDIENTE");
  });

  it("sin promesas -> limpia ambos campos", async () => {
    await syncCustomerPromiseDates("c-1");
    expect(prismaMock.customer.update).toHaveBeenCalledWith({
      where: { id: "c-1" },
      data: { lastPromiseDate: null, nextPromiseDate: null }
    });
  });

  it("nunca lanza aunque la BD falle", async () => {
    prismaMock.paymentPromise.findFirst.mockRejectedValue(new Error("db down"));
    await expect(syncCustomerPromiseDates("c-1")).resolves.toBeUndefined();
  });
});
