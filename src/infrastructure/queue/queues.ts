import { Queue } from "bullmq";
import { env } from "../../config/env.js";

const redisUrl = new URL(env.REDIS_URL);
const connection = {
  host: redisUrl.hostname,
  port: Number(redisUrl.port || 6379),
  password: redisUrl.password || undefined
};

export const callQueue = new Queue("calls", { connection });
export const outboxQueue = new Queue("outbox", { connection });
export const whatsappQueue = new Queue("whatsapp", { connection });

export async function enqueueOutboundCall(payload: Record<string, unknown>) {
  return callQueue.add("outbound-call", payload, {
    attempts: 3,
    backoff: { type: "exponential", delay: 10_000 },
    removeOnComplete: 1000
  });
}

export async function enqueueOutboxEvent(payload: Record<string, unknown>) {
  return outboxQueue.add("outbox-event", payload, {
    attempts: 5,
    backoff: { type: "exponential", delay: 15_000 },
    removeOnComplete: 1000
  });
}
