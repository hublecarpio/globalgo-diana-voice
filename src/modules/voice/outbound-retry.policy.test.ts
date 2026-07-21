import { describe, expect, it } from "vitest";
import {
  classifyRetryableCallResult,
  parseRetryDelaysSeconds,
  retryDelaySecondsForAttempt,
  shouldScheduleOutboundRetry
} from "./outbound-retry.policy.js";

describe("outbound retry policy", () => {
  it("detects voicemail as retryable", () => {
    const result = classifyRetryableCallResult({
      existingResult: null,
      durationSeconds: 44,
      turns: [{ inputText: "Por favor, deja tu mensaje despues del tono." }]
    });

    expect(result).toBe("VOICEMAIL");
  });

  it("does not retry final collection outcomes", () => {
    const result = classifyRetryableCallResult({
      existingResult: "PAYMENT_PROMISE",
      durationSeconds: 120,
      turns: [{ inputText: "Pago el viernes." }]
    });

    expect(result).toBeNull();
  });

  it("allows retries until the configured fifth attempt", () => {
    expect(shouldScheduleOutboundRetry({
      enabled: true,
      doNotCall: false,
      askedIfRobot: false,
      attemptNumber: 4,
      maxAttempts: 5,
      retryableResult: "VOICEMAIL"
    })).toEqual({ allowed: true, reason: "VOICEMAIL" });

    expect(shouldScheduleOutboundRetry({
      enabled: true,
      doNotCall: false,
      askedIfRobot: false,
      attemptNumber: 5,
      maxAttempts: 5,
      retryableResult: "VOICEMAIL"
    })).toEqual({ allowed: false, reason: "MAX_ATTEMPTS_REACHED" });
  });

  it("uses configured retry delays with last delay as fallback", () => {
    const delays = parseRetryDelaysSeconds("10,20,30");

    expect(retryDelaySecondsForAttempt(1, delays)).toBe(10);
    expect(retryDelaySecondsForAttempt(3, delays)).toBe(30);
    expect(retryDelaySecondsForAttempt(8, delays)).toBe(30);
  });
});

