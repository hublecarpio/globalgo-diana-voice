import { describe, expect, it, beforeAll } from "vitest";

// Configurar AMI en modo mock + TRANSFER_NUMBER antes de cargar env/ami.client
// (env.ts parsea process.env al importarse; loadDotEnv respeta lo ya definido).
process.env.ASTERISK_AMI_MODE = "mock";
process.env.TRANSFER_NUMBER = "51999888777";

let redirectSessionToTarget: typeof import("../../src/modules/asterisk/ami.client.js").redirectSessionToTarget;
let redirectSessionToOperator: typeof import("../../src/modules/asterisk/ami.client.js").redirectSessionToOperator;

beforeAll(async () => {
  const mod = await import("../../src/modules/asterisk/ami.client.js");
  redirectSessionToTarget = mod.redirectSessionToTarget;
  redirectSessionToOperator = mod.redirectSessionToOperator;
});

describe("redirectSessionToTarget (puente parametrizado)", () => {
  it("kind external conserva el comportamiento actual (branch mock)", async () => {
    const result = await redirectSessionToTarget("sess-1", { kind: "external", number: "51999888777" });
    expect(result.ok).toBe(true);
    expect(result.channel).toBe("Mock/transfer");
  });

  it("redirectSessionToOperator es un wrapper equivalente al external", async () => {
    const wrapped = await redirectSessionToOperator("sess-1");
    const direct = await redirectSessionToTarget("sess-1", { kind: "external" });
    expect(wrapped).toEqual(direct);
    expect(wrapped.ok).toBe(true);
    expect(wrapped.channel).toBe("Mock/transfer");
  });

  it("kind agent queda preparado pero aun no implementado (sin dialplan)", async () => {
    const result = await redirectSessionToTarget("sess-1", { kind: "agent", endpoint: "PJSIP/agent-007" });
    expect(result.ok).toBe(false);
    expect(result.message).toMatch(/no implementado aun/i);
  });

  it("kind queue arma el encolado (Fase A2): en mock reporta ok y canal de cola", async () => {
    const result = await redirectSessionToTarget("sess-1", { kind: "queue", queue: "diana-cobranza" });
    expect(result.ok).toBe(true);
    expect(result.channel).toBe("Mock/queue");
    expect(result.message).toMatch(/diana-cobranza/);
  });
});
