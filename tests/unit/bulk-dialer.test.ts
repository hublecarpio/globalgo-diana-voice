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

describe("bulk dialer: transfer_first_answer_others_ai (winner transfiere, otros con IA)", () => {
  it("1-3: A gana (transfer); B y C que contestan despues permanecen con IA (null), sin hangup", async () => {
    const group = await createBulkGroup("transfer_first_answer_others_ai");
    await registerBulkSession(group.id, "A");
    await registerBulkSession(group.id, "B");
    await registerBulkSession(group.id, "C");

    expect(await notifyBulkSessionAttached("A")).toBe("transfer"); // 1) primer answer = winner
    expect(await notifyBulkSessionAttached("B")).toBe(null);       // 2) despues -> IA
    expect(await notifyBulkSessionAttached("C")).toBe(null);       // 3) despues -> IA

    const status = await bulkGroupStatus(group.id);
    expect(status?.winnerSessionId).toBe("A");
    // NO se marca done: startBulkDial sigue originando para que B/C contesten.
    expect(status?.done).toBe(false);
  });

  it("4: A y B casi simultaneos -> solo UNO gana; el resto permanece con IA", async () => {
    const group = await createBulkGroup("transfer_first_answer_others_ai");
    await Promise.all(["A", "B", "C"].map((s) => registerBulkSession(group.id, s)));

    const decisions = await Promise.all(["A", "B", "C"].map((s) => notifyBulkSessionAttached(s)));
    expect(decisions.filter((d) => d === "transfer")).toHaveLength(1); // solo 1 winner
    expect(decisions.filter((d) => d === null)).toHaveLength(2);       // los demas -> IA
    expect(decisions.filter((d) => d === "hangup")).toHaveLength(0);   // 5) nadie se cuelga
  });

  it("5: un perdedor del winner claim continua con IA (null), NUNCA hangup", async () => {
    const group = await createBulkGroup("transfer_first_answer_others_ai");
    await registerBulkSession(group.id, "A");
    await registerBulkSession(group.id, "B");
    await notifyBulkSessionAttached("A"); // A gana
    expect(await notifyBulkSessionAttached("B")).toBe(null); // B perdio -> IA, no hangup
  });

  it("6: no duplicate transfer aunque el winner haga attach dos veces", async () => {
    const group = await createBulkGroup("transfer_first_answer_others_ai");
    await registerBulkSession(group.id, "A");
    await registerBulkSession(group.id, "B");
    const first = await notifyBulkSessionAttached("A");
    const again = await notifyBulkSessionAttached("A"); // re-attach del mismo winner
    const other = await notifyBulkSessionAttached("B");
    expect(first).toBe("transfer");
    expect(again).toBe(null);   // no segunda transferencia
    expect(other).toBe(null);
    expect([first, again, other].filter((d) => d === "transfer")).toHaveLength(1);
  });

  it("backward-compat: transfer_first_answer sigue colgando a los perdedores", async () => {
    const group = await createBulkGroup("transfer_first_answer");
    await registerBulkSession(group.id, "A");
    await registerBulkSession(group.id, "B");
    expect(await notifyBulkSessionAttached("A")).toBe("transfer");
    expect(await notifyBulkSessionAttached("B")).toBe("hangup"); // sin cambios
    expect((await bulkGroupStatus(group.id))?.done).toBe(true);  // legacy sí marca done
  });
});
