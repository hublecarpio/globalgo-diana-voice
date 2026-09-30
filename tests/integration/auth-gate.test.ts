import { afterEach, describe, expect, it } from "vitest";

// Gate global default-deny (Fase 0 seguridad). Este archivo prueba el gate con
// su configuracion REAL (API_AUTH_ENFORCED=true por defecto). El secreto de
// webhook se fija antes de importar la app (env.ts parsea al importar).
process.env.RETELL_WEBHOOK_SECRET = "hook-secret-test";

let app: Awaited<ReturnType<typeof buildAppOnce>> | null = null;
async function buildAppOnce() {
  const { buildApp } = await import("../../src/app.js");
  return buildApp();
}

afterEach(async () => {
  if (app) {
    await app.close();
    app = null;
  }
});

describe("gate global de autenticacion (default-deny)", () => {
  it("rutas publicas quedan abiertas: /health", async () => {
    app = await buildAppOnce();
    const res = await app.inject({ method: "GET", url: "/health" });
    expect(res.statusCode).toBe(200);
  });

  it("ruta protegida sin token -> 401 (no filtra datos)", async () => {
    app = await buildAppOnce();
    for (const url of ["/customers", "/voice/sessions", "/logs/system", "/callcenter/campaigns", "/telephony/accounts"]) {
      const res = await app.inject({ method: "GET", url });
      expect(res.statusCode, url).toBe(401);
    }
  });

  it("token valido pasa el gate (la matriz de roles decide despues): COBRANZA en /operators -> 403, no 401", async () => {
    app = await buildAppOnce();
    const token = app.jwt.sign({ sub: "u-test", role: "COBRANZA", email: "c@test" });
    const res = await app.inject({ method: "GET", url: "/operators", headers: { authorization: `Bearer ${token}` } });
    expect(res.statusCode).toBe(403);
  });

  it("token por query (?token=) tambien pasa el gate (SSE/WS/descargas)", async () => {
    app = await buildAppOnce();
    const token = app.jwt.sign({ sub: "u-test", role: "COBRANZA", email: "c@test" });
    const res = await app.inject({ method: "GET", url: `/operators?token=${encodeURIComponent(token)}` });
    expect(res.statusCode).toBe(403); // gate superado; authorize rechaza por rol
  });

  it("token invalido -> 401 aunque venga por query", async () => {
    app = await buildAppOnce();
    const res = await app.inject({ method: "GET", url: "/customers?token=no-es-un-jwt" });
    expect(res.statusCode).toBe(401);
  });

  it("webhook sin secreto -> 401; con secreto correcto pasa el gate (zod responde 400, no 401)", async () => {
    app = await buildAppOnce();
    const sinSecreto = await app.inject({ method: "POST", url: "/webhooks/retell", payload: {} });
    expect(sinSecreto.statusCode).toBe(401);
    const conSecreto = await app.inject({
      method: "POST",
      url: "/webhooks/retell",
      payload: {},
      headers: { "x-webhook-secret": "hook-secret-test" }
    });
    expect(conSecreto.statusCode).not.toBe(401);
  });

  it("/v1 (Voice API) exige API key por header: ni sin credencial ni con ?token= JWT", async () => {
    app = await buildAppOnce();
    const callId = "77777777-7777-4777-8777-777777777777";
    const sinCredencial = await app.inject({ method: "GET", url: `/v1/calls/${callId}/recording` });
    expect(sinCredencial.statusCode).toBe(401);
    // La Voice API NO acepta credenciales por URL (acabarian en logs/Referer).
    const token = app.jwt.sign({ sub: "u-test", role: "ADMIN", email: "a@test" });
    const porQuery = await app.inject({ method: "GET", url: `/v1/calls/${callId}/recording?token=${encodeURIComponent(token)}` });
    expect(porQuery.statusCode).toBe(401);
  });

  it("el token emitido por login expira (lleva exp)", async () => {
    app = await buildAppOnce();
    const token = app.jwt.sign({ sub: "u-test", role: "ADMIN", email: "a@test" });
    const decoded = app.jwt.decode(token) as Record<string, unknown>;
    expect(typeof decoded.exp).toBe("number");
  });
});
