import { describe, expect, it } from "vitest";
import { RetellAdapter } from "../../src/modules/retell/retell.adapter.js";
import { buildOriginateChannel, normalizeOutboundPhoneNumber } from "../../src/modules/asterisk/ami.client.js";
import { maskDni, maskPhone } from "../../src/shared/utils/masking.js";
import { CircuitBreaker } from "../../src/infrastructure/observability/circuit-breaker.js";

describe("RetellAdapter", () => {
  it("maps Retell payload variants to internal events", () => {
    const adapter = new RetellAdapter();
    expect(adapter.mapRetellEventToInternalEvent({ event: "call_ended", call_id: "r1", status: "COMPLETED" })).toEqual({
      eventType: "call_ended",
      retellCallId: "r1",
      status: "COMPLETED"
    });
    expect(adapter.mapRetellEventToInternalEvent({ event_type: "analysis_done", retell_call_id: "r2", call_status: "COMPLETED" })).toEqual({
      eventType: "analysis_done",
      retellCallId: "r2",
      status: "COMPLETED"
    });
  });

  it("generates stable idempotency keys", () => {
    const adapter = new RetellAdapter();
    const payload = { event: "call_ended", call_id: "abc" };
    expect(adapter.idempotencyKey(payload)).toBe(adapter.idempotencyKey(payload));
    expect(adapter.idempotencyKey(payload)).not.toBe(adapter.idempotencyKey({ ...payload, call_id: "def" }));
  });
});

describe("masking utilities", () => {
  it("masks DNI and phone for public views", () => {
    expect(maskDni("70123456")).toBe("70****56");
    expect(maskPhone("999888777")).toBe("999****77");
    expect(maskDni("123")).toBe("****");
  });
});

describe("Asterisk AMI adapter", () => {
  it("normalizes Peru outbound numbers for the SIP trunk", () => {
    expect(normalizeOutboundPhoneNumber("912745939")).toBe("51912745939");
    expect(normalizeOutboundPhoneNumber("+51 912 745 939")).toBe("51912745939");
    expect(normalizeOutboundPhoneNumber("01 5551234")).toBe("5115551234");
  });

  it("uses a Local channel by default so AudioSocket is bridged to the SIP trunk", () => {
    expect(buildOriginateChannel("51912745939")).toBe("Local/51912745939@diana-local/n");
  });
});

describe("CircuitBreaker", () => {
  it("opens after configured failures and recovers after reset time", async () => {
    const breaker = new CircuitBreaker(2, 5);
    await expect(breaker.execute(async () => Promise.reject(new Error("fail")))).rejects.toThrow("fail");
    await expect(breaker.execute(async () => Promise.reject(new Error("fail")))).rejects.toThrow("fail");
    await expect(breaker.execute(async () => "ok")).rejects.toThrow("Circuit breaker is open");
    await new Promise((resolve) => setTimeout(resolve, 10));
    await expect(breaker.execute(async () => "ok")).resolves.toBe("ok");
  });
});
