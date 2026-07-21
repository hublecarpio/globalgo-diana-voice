import { prisma } from "../../config/database.js";
import type { Prisma } from "@prisma/client";

export async function writeSystemLog(input: {
  level: string;
  service: string;
  traceId: string;
  action: string;
  message: string;
  customerId?: string;
  callId?: string;
  retellCallId?: string;
  context?: Record<string, unknown>;
  errorStack?: string;
}) {
  return prisma.systemLog.create({
    data: {
      level: input.level,
      service: input.service,
      traceId: input.traceId,
      action: input.action,
      message: input.message,
      customerId: input.customerId,
      callId: input.callId,
      retellCallId: input.retellCallId,
      context: input.context as Prisma.InputJsonValue,
      errorStack: input.errorStack
    }
  });
}
