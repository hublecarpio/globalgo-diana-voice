import { describe, expect, it } from "vitest";
import { createBulkGroup, notifyBulkSessionAttached, registerBulkSession, bulkGroupStatus } from "../../src/modules/voice/bulk-dialer.js";

describe("bulk dialer: primero que contesta gana el puente", () => {
  it("primer attach transfiere, los siguientes cuelgan", () => {
    const group = createBulkGroup("transfer_first_answer");
    registerBulkSession(group.id, "s1");
    registerBulkSession(group.id, "s2");
    registerBulkSession(group.id, "s3");

    expect(notifyBulkSessionAttached("s2")).toBe("transfer");
    expect(notifyBulkSessionAttached("s1")).toBe("hangup");
    expect(notifyBulkSessionAttached("s3")).toBe("hangup");
    expect(bulkGroupStatus(group.id)?.winnerSessionId).toBe("s2");
  });

  it("sesiones fuera de grupo no se tocan y modo diana no puentea", () => {
    expect(notifyBulkSessionAttached("sin-grupo")).toBe(null);
    const group = createBulkGroup("diana");
    registerBulkSession(group.id, "d1");
    expect(notifyBulkSessionAttached("d1")).toBe(null);
  });
});
