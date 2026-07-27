import { describe, expect, it } from "vitest";
import { createBulkGroup, notifyBulkSessionAttached, registerBulkSession, bulkGroupStatus } from "../../src/modules/voice/bulk-dialer.js";

describe("bulk dialer: primero que contesta gana el puente", () => {
  it("primer attach transfiere, los siguientes cuelgan", async () => {
    const group = await createBulkGroup("transfer_first_answer");
    await registerBulkSession(group.id, "s1");
    await registerBulkSession(group.id, "s2");
    await registerBulkSession(group.id, "s3");

    expect(await notifyBulkSessionAttached("s2")).toBe("transfer");
    expect(await notifyBulkSessionAttached("s1")).toBe("hangup");
    expect(await notifyBulkSessionAttached("s3")).toBe("hangup");
    expect((await bulkGroupStatus(group.id))?.winnerSessionId).toBe("s2");
  });

  it("aplica ganador unico aunque varios attach lleguen casi a la vez (memoria)", async () => {
    const group = await createBulkGroup("transfer_first_answer");
    await Promise.all(["a", "b", "c", "d"].map((s) => registerBulkSession(group.id, s)));

    const decisions = await Promise.all(["a", "b", "c", "d"].map((s) => notifyBulkSessionAttached(s)));
    expect(decisions.filter((d) => d === "transfer")).toHaveLength(1);
    expect(decisions.filter((d) => d === "hangup")).toHaveLength(3);
    expect((await bulkGroupStatus(group.id))?.winnerSessionId).toBeTruthy();
  });

  it("sesiones fuera de grupo no se tocan y modo diana no puentea", async () => {
    expect(await notifyBulkSessionAttached("sin-grupo")).toBe(null);
    const group = await createBulkGroup("diana");
    await registerBulkSession(group.id, "d1");
    expect(await notifyBulkSessionAttached("d1")).toBe(null);
  });
});

describe("bulk dialer: modo cola con espera (Fase A2)", () => {
  it("TODO contestado va a la cola; nadie se cuelga y no hay ganador unico", async () => {
    const group = await createBulkGroup("queue");
    await registerBulkSession(group.id, "q1");
    await registerBulkSession(group.id, "q2");
    await registerBulkSession(group.id, "q3");

    const decisions = await Promise.all(
      ["q1", "q2", "q3"].map((s) => notifyBulkSessionAttached(s))
    );
    expect(decisions).toEqual(["queue", "queue", "queue"]);
    expect(decisions.some((d) => d === "hangup")).toBe(false);

    const status = await bulkGroupStatus(group.id);
    expect(status?.mode).toBe("queue");
    expect(status?.done).toBe(false);
    expect(status?.winnerSessionId).toBeFalsy();
  });
});
