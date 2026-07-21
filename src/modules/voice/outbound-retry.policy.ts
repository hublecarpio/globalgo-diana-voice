const DEFAULT_RETRY_DELAYS_SECONDS = [90, 300, 900, 3600];

export type RetryableCallResult = "VOICEMAIL" | "NO_ANSWER" | "TECHNICAL_ERROR" | "EARLY_HANGUP" | "CONTACTED_NOT_VALIDATED";

const finalResults = new Set([
  "PAYMENT_PROMISE",
  "PAYMENT_LIVE",
  "CLAIMED_ALREADY_PAID",
  "DO_NOT_CALL",
  "ESCALATED_HUMAN",
  "HOSTILE"
]);

const voicemailPatterns = [
  "buzon de voz",
  "buzón de voz",
  "deja tu mensaje",
  "deje su mensaje",
  "mensaje despues del tono",
  "mensaje después del tono",
  "tu mensaje se ha enviado",
  "gracias por llamar a entel"
];

export function parseRetryDelaysSeconds(value?: string): number[] {
  const parsed = (value ?? "")
    .split(",")
    .map((item) => Number(item.trim()))
    .filter((item) => Number.isFinite(item) && item > 0);
  return parsed.length > 0 ? parsed : DEFAULT_RETRY_DELAYS_SECONDS;
}

export function detectVoicemailText(turns: Array<{ inputText?: string | null; outputText?: string | null }>) {
  const text = turns
    .map((turn) => `${turn.inputText ?? ""} ${turn.outputText ?? ""}`)
    .join(" ")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase();
  return voicemailPatterns.some((pattern) =>
    text.includes(pattern.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase())
  );
}

export function classifyRetryableCallResult(input: {
  existingResult?: string | null;
  durationSeconds?: number | null;
  turns: Array<{ inputText?: string | null; outputText?: string | null }>;
}): RetryableCallResult | null {
  if (input.existingResult && finalResults.has(input.existingResult)) return null;
  if (detectVoicemailText(input.turns)) return "VOICEMAIL";
  if (input.existingResult === "TECHNICAL_ERROR") return "TECHNICAL_ERROR";
  if (input.existingResult === "NO_ANSWER") return "NO_ANSWER";
  if ((input.durationSeconds ?? 0) > 0 && (input.durationSeconds ?? 0) <= 12) return "EARLY_HANGUP";
  if (input.existingResult === "CONTACTED_NOT_VALIDATED") return "CONTACTED_NOT_VALIDATED";
  return null;
}

export function shouldScheduleOutboundRetry(input: {
  enabled: boolean;
  doNotCall: boolean;
  askedIfRobot: boolean;
  attemptNumber: number;
  maxAttempts: number;
  retryableResult: RetryableCallResult | null;
}) {
  if (!input.enabled) return { allowed: false, reason: "RETRY_DISABLED" };
  if (input.doNotCall) return { allowed: false, reason: "DO_NOT_CALL" };
  if (input.askedIfRobot) return { allowed: false, reason: "ASKED_IF_ROBOT_HUMAN_ONLY" };
  if (!input.retryableResult) return { allowed: false, reason: "FINAL_OR_NON_RETRYABLE_RESULT" };
  if (input.attemptNumber >= input.maxAttempts) return { allowed: false, reason: "MAX_ATTEMPTS_REACHED" };
  return { allowed: true, reason: input.retryableResult };
}

export function retryDelaySecondsForAttempt(attemptNumber: number, delays: number[]) {
  return delays[Math.min(Math.max(attemptNumber - 1, 0), delays.length - 1)] ?? DEFAULT_RETRY_DELAYS_SECONDS.at(-1)!;
}

