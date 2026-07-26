import { afterEach, describe, expect, it, vi } from "vitest";

async function load(strategy?: string, pool?: string) {
  vi.resetModules();
  vi.stubEnv("ASTERISK_CALLER_ID", "51900000000");
  if (pool !== undefined) vi.stubEnv("ASTERISK_CALLER_ID_POOL", pool);
  if (strategy) vi.stubEnv("ASTERISK_CALLER_ID_STRATEGY", strategy);
  return import("../../src/modules/asterisk/caller-id.js");
}

describe("caller-id pool", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.resetModules();
  });

  it("con un solo numero devuelve siempre ese", async () => {
    const { pickCallerId } = await load("round_robin", "");
    expect(pickCallerId()).toBe("51900000000");
    expect(pickCallerId()).toBe("51900000000");
  });

  it("round_robin reparte parejo entre el pool", async () => {
    const { pickCallerId } = await load("round_robin", "511111,512222,513333");
    const picks = [pickCallerId(), pickCallerId(), pickCallerId(), pickCallerId()];
    expect(picks).toEqual(["511111", "512222", "513333", "511111"]);
  });

  it("sticky_customer: el mismo cliente ve siempre el mismo numero", async () => {
    const { pickCallerId } = await load("sticky_customer", "511111,512222,513333");
    const a = pickCallerId({ customerId: "cust-A" });
    const b = pickCallerId({ customerId: "cust-A" });
    const c = pickCallerId({ customerId: "cust-A" });
    expect(a).toBe(b);
    expect(b).toBe(c);
    expect(["511111", "512222", "513333"]).toContain(a);
  });

  it("el pool explicito (cuenta) tiene prioridad sobre el del entorno", async () => {
    const { pickCallerId } = await load("round_robin", "599999");
    const picks = [
      pickCallerId({ pool: ["518001", "518002"] }),
      pickCallerId({ pool: ["518001", "518002"] })
    ];
    expect(picks).toEqual(["518001", "518002"]);
  });

  it("parseCallerIdPool limpia y separa numeros", async () => {
    const { parseCallerIdPool } = await load();
    expect(parseCallerIdPool(" 51 900-111 , 51900222 ,, ")).toEqual(["51900111", "51900222"]);
  });
});
