import { describe, expect, it, beforeAll } from "vitest";

import { UserRole } from "../../src/shared/domain/enums.js";
import { can } from "../../src/modules/roles/role-policy.js";

// AMI en modo mock antes de cargar env/ami.client.
process.env.ASTERISK_AMI_MODE = "mock";

let ami: typeof import("../../src/modules/asterisk/ami.client.js");

beforeAll(async () => {
  ami = await import("../../src/modules/asterisk/ami.client.js");
});

describe("interfaz de miembro de cola (operador por telefono)", () => {
  it("arma Local/<phone>@diana-agent-dial/n", () => {
    expect(ami.buildAgentQueueInterface("51999888777")).toBe("Local/51999888777@diana-agent-dial/n");
  });
});

describe("acciones de cola AMI (branch mock)", () => {
  it("QueueAdd reporta ok", async () => {
    const r = await ami.queueAddMember("diana-cobranza", "51999888777", { memberName: "op-1" });
    expect(r.ok).toBe(true);
    expect(r.message).toMatch(/51999888777/);
  });

  it("QueueRemove reporta ok", async () => {
    const r = await ami.queueRemoveMember("diana-cobranza", "51999888777");
    expect(r.ok).toBe(true);
  });

  it("QueuePause reporta ok", async () => {
    const r = await ami.queuePause("diana-cobranza", "51999888777", true, "descanso");
    expect(r.ok).toBe(true);
  });
});

describe("permisos del rol OPERADOR", () => {
  it("el operador puede leer panel y operar voz, pero NO administrar operadores", () => {
    expect(can(UserRole.OPERADOR, "dashboard:read")).toBe(true);
    expect(can(UserRole.OPERADOR, "voice:operate")).toBe(true);
    expect(can(UserRole.OPERADOR, "operators:manage")).toBe(false);
  });

  it("solo ADMIN administra operadores", () => {
    expect(can(UserRole.ADMIN, "operators:manage")).toBe(true);
    expect(can(UserRole.SUPERVISOR, "operators:manage")).toBe(false);
    expect(can(UserRole.COBRANZA, "operators:manage")).toBe(false);
  });
});
