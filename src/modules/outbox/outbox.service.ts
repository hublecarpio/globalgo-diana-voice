import { prisma } from "../../config/database.js";
import type { Prisma } from "@prisma/client";

export async function publishOutboxEvent(eventType: string, payload: Record<string, unknown>) {
  return prisma.outboxEvent.create({
    data: { eventType, payload: payload as Prisma.InputJsonValue, status: "PENDING", retries: 0 }
  });
}
