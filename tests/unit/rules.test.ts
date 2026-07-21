import { describe, expect, it } from "vitest";
import { canDial } from "../../src/modules/campaigns/dialing.rules.js";
import { buildRetellPrompt } from "../../src/modules/conversation/prompt.factory.js";
import { getStageStrategy } from "../../src/modules/conversation/stage.strategy.js";
import { canBotCall, stageFromOverdueInstallments, validateIdentity } from "../../src/modules/customers/customer.rules.js";
import { isPromiseDateAllowed, shouldEscalatePromise, shouldUseTrustVote } from "../../src/modules/promises/promise.rules.js";

const customer = {
  id: "1",
  dni: "70123456",
  fullName: "Luis Prueba",
  birthDate: "1990-01-15",
  phonePrimary: "999999999",
  phoneWhatsapp: "999999999",
  vehicleModel: "Toyota",
  currentOverdueInstallments: 3,
  weeklyInstallmentAmount: "250.00",
  totalOverdueAmount: "750.00",
  delinquencyStage: 2,
  lastPaymentDate: null,
  brokenPromisesCount: 2,
  trustVoteUsed: false,
  doNotCall: false,
  askedIfRobot: false
};

describe("customer rules", () => {
  it("keeps birth date validation available as a secondary check", () => {
    expect(validateIdentity(customer, "1990-01-15")).toBe(true);
    expect(validateIdentity(customer, "1990-01-16")).toBe(false);
  });

  it("blocks bot calls for do_not_call or asked_if_robot", () => {
    expect(canBotCall({ doNotCall: false, askedIfRobot: false })).toBe(true);
    expect(canBotCall({ doNotCall: true, askedIfRobot: false })).toBe(false);
    expect(canBotCall({ doNotCall: false, askedIfRobot: true })).toBe(false);
  });

  it("maps overdue installments to stages", () => {
    expect(stageFromOverdueInstallments(1)).toBe(1);
    expect(stageFromOverdueInstallments(4)).toBe(2);
    expect(stageFromOverdueInstallments(7)).toBe(3);
    expect(stageFromOverdueInstallments(8)).toBe(4);
  });
});

describe("dialing rules", () => {
  it("does not dial before 8, after 21, Sundays or holidays", () => {
    const base = { doNotCall: false, askedIfRobot: false, attemptsToday: 0, attemptsThisWeek: 0, maxAttemptsPerDay: 2, maxAttemptsPerWeek: 5 };
    expect(canDial({ ...base, now: new Date("2026-06-01T07:59:00") }).allowed).toBe(false);
    expect(canDial({ ...base, now: new Date("2026-06-01T21:00:00") }).allowed).toBe(false);
    expect(canDial({ ...base, now: new Date("2026-06-07T10:00:00") }).allowed).toBe(false);
    expect(canDial({ ...base, now: new Date("2026-06-01T10:00:00"), holidays: ["2026-06-01"] }).allowed).toBe(false);
  });
});

describe("promise rules", () => {
  it("allows max 48h promises only for stages 1 and 2", () => {
    expect(isPromiseDateAllowed(2, new Date("2026-06-03"), new Date("2026-06-01"))).toBe(true);
    expect(isPromiseDateAllowed(2, new Date("2026-06-04"), new Date("2026-06-01"))).toBe(false);
    expect(isPromiseDateAllowed(3, new Date("2026-06-02"), new Date("2026-06-01"))).toBe(false);
  });

  it("applies trust vote once and escalates after it was used", () => {
    expect(shouldUseTrustVote({ brokenPromisesCount: 2, trustVoteUsed: false })).toBe(true);
    expect(shouldEscalatePromise({ brokenPromisesCount: 2, trustVoteUsed: true })).toBe(true);
  });
});

describe("conversation rules", () => {
  it("requires human escalation for stages 3 and 4", () => {
    expect(getStageStrategy({ fullName: "Test", delinquencyStage: 3 }).mustEscalateHuman).toBe(true);
    expect(getStageStrategy({ fullName: "Test", delinquencyStage: 4 }).mustEscalateHuman).toBe(true);
  });

  it("builds prompt with identity and payment restrictions", () => {
    const prompt = buildRetellPrompt(customer);
    expect(prompt).toContain("Nunca menciones deuda");
    expect(prompt).toContain("pide la fecha de nacimiento despues del gancho y antes de revelar la situacion");
    expect(prompt).toContain("datos cruzados");
    expect(prompt).toContain("No confirmes pagos sin comprobante");
    expect(prompt).toContain("No ofrezcas descuentos");
  });
});
