import type { CustomerSnapshot } from "../customers/customer.types.js";

export function isPromiseDateAllowed(stage: number, promisedDate: Date, now = new Date()): boolean {
  if (stage > 2) return false;
  const max = new Date(now);
  max.setHours(0, 0, 0, 0);
  max.setDate(max.getDate() + 2);
  const promised = new Date(promisedDate);
  promised.setHours(0, 0, 0, 0);
  return promised <= max;
}

export function shouldUseTrustVote(customer: Pick<CustomerSnapshot, "brokenPromisesCount" | "trustVoteUsed">): boolean {
  return customer.brokenPromisesCount >= 2 && !customer.trustVoteUsed;
}

export function shouldEscalatePromise(customer: Pick<CustomerSnapshot, "brokenPromisesCount" | "trustVoteUsed">): boolean {
  return customer.brokenPromisesCount >= 2 && customer.trustVoteUsed;
}
