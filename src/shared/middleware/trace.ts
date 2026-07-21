import type { FastifyReply, FastifyRequest } from "fastify";
import { randomUUID } from "node:crypto";

declare module "fastify" {
  interface FastifyRequest {
    traceId: string;
  }
}

export async function registerTraceMiddleware(app: any) {
  app.addHook("onRequest", async (request: FastifyRequest, reply: FastifyReply) => {
    const incoming = request.headers["x-trace-id"];
    request.traceId = typeof incoming === "string" ? incoming : randomUUID();
    reply.header("x-trace-id", request.traceId);
  });
}
