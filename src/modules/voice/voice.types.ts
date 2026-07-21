export type VoiceProviderMode = "mock" | "openai";

export type VoiceSessionStartInput = {
  customerId?: string;
  callId?: string;
  telephonyAccountId?: string;
  channelId?: string;
  direction?: "INBOUND" | "OUTBOUND";
  metadata?: Record<string, unknown>;
};

export type VoiceTurnInput = {
  sessionId: string;
  text: string;
};

export type DianaToolAction =
  | { name: "register_promise"; payload: { amount: number; promisedDate: string; reason: string } }
  | { name: "register_payment_claim"; payload: { reason: string; proofRequired: boolean } }
  | { name: "escalate_human"; payload: { reason: string; priority: "MEDIA" | "ALTA" } }
  | { name: "mark_do_not_call"; payload: { reason: string } }
  | { name: "send_payment_link"; payload: { channel: "WHATSAPP" | "SMS" } }
  | { name: "none"; payload: Record<string, never> };

export type DianaResponse = {
  text: string;
  intent: string;
  confidence: number;
  toolAction: DianaToolAction;
  provider: VoiceProviderMode;
  model?: string;
  cognitiveRoute?: "fast" | "reasoning";
  routingReason?: string;
  reasoningEffort?: "none" | "low" | "medium" | "high" | "xhigh" | "max";
  requestId?: string;
  fallbackReason?: string;
  latencyMs: number;
};
