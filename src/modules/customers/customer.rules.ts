import type { CustomerSnapshot } from "./customer.types.js";

export function validateIdentity(customer: Pick<CustomerSnapshot, "birthDate">, providedBirthDate: string): boolean {
  const expected = new Date(customer.birthDate).toISOString().slice(0, 10);
  return expected === providedBirthDate;
}

export function canBotCall(customer: Pick<CustomerSnapshot, "doNotCall" | "askedIfRobot">): boolean {
  return !customer.doNotCall && !customer.askedIfRobot;
}

export function stageFromOverdueInstallments(overdue: number): 1 | 2 | 3 | 4 {
  if (overdue <= 1) return 1;
  if (overdue <= 4) return 2;
  if (overdue <= 7) return 3;
  return 4;
}
