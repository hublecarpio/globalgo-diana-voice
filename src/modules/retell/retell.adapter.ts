import { createHash, randomUUID } from "node:crypto";
import { prisma } from "../../config/database.js";
import { CallStatus } from "../../shared/domain/enums.js";

export type RetellOutboundInput = {
  customerId: string;
  campaignId?: string;
  phoneCalled: string;
  prompt: string;
  traceId: string;
};

export class RetellAdapter {
  async createOutboundCall(input: RetellOutboundInput) {
    const retellCallId = `retell_mock_${randomUUID()}`;
    return prisma.call.create({
      data: {
        retellCallId,
        customerId: input.customerId,
        campaignId: input.campaignId,
        phoneCalled: input.phoneCalled,
        status: CallStatus.QUEUED,
        retellRawPayload: { mode: "mock", prompt: input.prompt },
        debugTraceId: input.traceId
      }
    });
  }

  async getCall(retellCallId: string) {
    return prisma.call.findUnique({ where: { retellCallId } });
  }

  validateWebhook(_headers: Record<string, unknown>, _body: unknown) {
    return true;
  }

  mapRetellEventToInternalEvent(payload: any): { eventType: string; retellCallId?: string; status?: string } {
    const eventType = payload.event ?? payload.event_type ?? "unknown";
    const retellCallId = payload.call_id ?? payload.retell_call_id;
    const status = payload.call_status ?? payload.status;
    return { eventType, retellCallId, status };
  }

  idempotencyKey(payload: unknown) {
    return createHash("sha256").update(JSON.stringify(payload)).digest("hex");
  }
}

export const retellAdapter = new RetellAdapter();
