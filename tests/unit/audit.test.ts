import { beforeEach, describe, expect, it, vi } from "vitest";

const prismaMock = vi.hoisted(() => ({
  auditLog: { create: vi.fn(), findMany: vi.fn() },
  user: { findMany: vi.fn() }
}));

vi.mock("../../src/config/database.js", () => ({ prisma: prismaMock }));

import { listAudit, recordAudit } from "../../src/modules/audit/audit.service.js";

beforeEach(() => {
  vi.clearAllMocks();
  prismaMock.auditLog.create.mockResolvedValue({});
  prismaMock.auditLog.findMany.mockResolvedValue([]);
  prismaMock.user.findMany.mockResolvedValue([]);
});

describe("audit.service", () => {
  it("registra usuario, IP (respetando x-forwarded-for) y user-agent", async () => {
    await recordAudit({
      request: {
        user: { sub: "u-1", email: "a@x", role: "ADMIN" },
        ip: "10.0.0.9",
        headers: { "x-forwarded-for": "200.1.2.3, 10.0.0.1", "user-agent": "TestBrowser/1.0" }
      },
      action: "customer.update",
      entityType: "customer",
      entityId: "c-1",
      before: { collectionStatus: "EN_MORA" },
      after: { collectionStatus: "PROMESA" }
    });
    const data = prismaMock.auditLog.create.mock.calls[0][0].data;
    expect(data.userId).toBe("u-1");
    expect(data.actorType).toBe("USER");
    expect(data.ipAddress).toBe("200.1.2.3");
    expect(data.userAgent).toBe("TestBrowser/1.0");
    expect(data.action).toBe("customer.update");
  });

  it("redacta secretos (passwordHash, sipPassword) en before/after", async () => {
    await recordAudit({
      request: null,
      action: "user.update",
      entityType: "user",
      entityId: "u-2",
      after: { name: "Ana", passwordHash: "hash-super-secreto", nested: { sipPassword: "x" } }
    });
    const data = prismaMock.auditLog.create.mock.calls[0][0].data;
    expect(data.after.passwordHash).toBe("[REDACTED]");
    expect(data.after.nested.sipPassword).toBe("[REDACTED]");
    expect(data.after.name).toBe("Ana");
    expect(data.actorType).toBe("SYSTEM");
  });

  it("nunca lanza aunque la BD falle (best-effort)", async () => {
    prismaMock.auditLog.create.mockRejectedValue(new Error("db down"));
    await expect(
      recordAudit({ request: null, action: "x", entityType: "y", entityId: "z" })
    ).resolves.toBeUndefined();
  });

  it("listAudit resuelve nombres de usuario y respeta filtros", async () => {
    prismaMock.auditLog.findMany.mockResolvedValue([
      { id: "a1", userId: "u-1", action: "auth.login", entityType: "auth", entityId: "u-1", createdAt: new Date(0) }
    ]);
    prismaMock.user.findMany.mockResolvedValue([{ id: "u-1", name: "Admin", email: "a@x" }]);
    const rows = await listAudit({ entityType: "auth", limit: 10 });
    expect(prismaMock.auditLog.findMany.mock.calls[0][0].where.entityType).toBe("auth");
    expect(rows[0].user?.name).toBe("Admin");
  });
});
