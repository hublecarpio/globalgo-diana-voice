import { afterAll, afterEach, describe, expect, it, vi } from "vitest";

// La URL/key SOLO desde .env. Se fijan ANTES de que env.ts parsee (vi.hoisted) y se
// restauran (vi.unstubAllEnvs). NUNCA se hardcodean valores reales del gateway.
vi.hoisted(() => {
  vi.stubEnv("SIM7600_BASE_URL", "http://gw.test");
  vi.stubEnv("SIM7600_API_KEY", "test-key");
  vi.stubEnv("SIM7600_TIMEOUT_MS", "5000");
});

import { sim7600Send, sim7600GetStatus } from "../../src/modules/sms/sim7600.adapter.js";
import { PreDispatchError } from "../../src/modules/voice/external-effect.js";

function mockFetchOnce(status: number, body: unknown) {
  vi.stubGlobal("fetch", vi.fn(async () => ({
    ok: status >= 200 && status < 300,
    status,
    json: async () => body
  })) as any);
}

afterEach(() => { vi.unstubAllGlobals(); });
afterAll(() => { vi.unstubAllEnvs(); });

describe("sim7600Send", () => {
  it("202 con id: devuelve externalMessageId (string del id del gateway)", async () => {
    mockFetchOnce(202, { id: 23, status: "queued", to: "+51999888777", parts: 1 });
    const r = await sim7600Send({ to: "999888777", text: "hola" });
    expect(r.externalMessageId).toBe("23");
    expect(r.status).toBe("queued");
  });

  it("4xx: PreDispatchError (no se envió; seguro reintentar)", async () => {
    mockFetchOnce(400, { message: "solo Perú" });
    await expect(sim7600Send({ to: "+1555", text: "x" })).rejects.toBeInstanceOf(PreDispatchError);
  });

  it("5xx: Error genérico (ambiguo, NO PreDispatch)", async () => {
    mockFetchOnce(500, { message: "modem caído" });
    const err = await sim7600Send({ to: "999888777", text: "x" }).catch((e) => e);
    expect(err).toBeInstanceOf(Error);
    expect(err).not.toBeInstanceOf(PreDispatchError);
  });

  it("2xx sin id: ambiguo (Error), no promete envío", async () => {
    mockFetchOnce(202, { status: "queued" });
    await expect(sim7600Send({ to: "999888777", text: "x" })).rejects.toThrow(/sin id/);
  });

  it("timeout/red: Error ambiguo (el gateway pudo recibirlo)", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => { throw new Error("aborted"); }) as any);
    const err = await sim7600Send({ to: "999888777", text: "x" }).catch((e) => e);
    expect(err).toBeInstanceOf(Error);
    expect(err).not.toBeInstanceOf(PreDispatchError);
  });
});

describe("sim7600GetStatus (reconciliación)", () => {
  it("mapea los estados del gateway", async () => {
    for (const s of ["queued", "sending", "sent", "failed", "received"]) {
      mockFetchOnce(200, { id: 1, status: s });
      expect(await sim7600GetStatus("1")).toBe(s);
    }
  });
  it("estado desconocido -> 'unknown'; error -> null", async () => {
    mockFetchOnce(200, { id: 1, status: "raro" });
    expect(await sim7600GetStatus("1")).toBe("unknown");
    mockFetchOnce(404, {});
    expect(await sim7600GetStatus("1")).toBeNull();
  });
});
