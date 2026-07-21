export type CognitiveRouteName = "fast" | "reasoning";

export type CognitiveRouteDecision = {
  route: CognitiveRouteName;
  reason: string;
  score: number;
};

type RoutingInput = {
  userText: string;
  transcript: Array<{ inputText?: string | null; outputText?: string | null }>;
  enabled?: boolean;
};

function normalize(text: string) {
  return text.toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "");
}

function wordCount(text: string) {
  return normalize(text).split(/\s+/).filter(Boolean).length;
}

const directRulePattern = /\b(ya pague|ya esta pagado|voucher|comprobante|no me llames|deja de llamar|no soy|numero equivocado|no vive aqui|pago ahora|voy a pagar ahora|manda el link|envia el link)\b/;
const shortTurnPattern = /^(alo|hola|si|no|ok|okay|ya|dime|digame|claro|correcto|gracias|me escuchas|no escucho)[.!?\s]*$/;
const hardshipPattern = /\b(no puedo pagar|no tengo|sin plata|sin dinero|sin trabajo|perdi el trabajo|me despidieron|enfermo|hospital|emergencia|problema familiar|no me alcanza)\b/;
const negotiationPattern = /\b(solo puedo|puedo pagar|abono|parte|fraccion|cuota|fecha|manana|quincena|fin de mes|viernes|lunes|acuerdo|promesa|prorroga|descuento|refinanciar|reprogramar)\b/;
const objectionPattern = /\b(no corresponde|no reconozco|esta mal|muy alto|demasiado|no estoy de acuerdo|por que debo|explicame|reclamo|denuncia|estafa|ladron|abusivo)\b/;
const reasoningConnectorPattern = /\b(pero|porque|aunque|entonces|siempre que|a menos que|sin embargo)\b/;

export function selectCognitiveRoute(input: RoutingInput): CognitiveRouteDecision {
  if (input.enabled === false) return { route: "fast", reason: "adaptive_routing_disabled", score: 0 };

  const current = normalize(input.userText.trim());
  if (directRulePattern.test(current)) return { route: "fast", reason: "direct_business_rule", score: 0 };
  if (shortTurnPattern.test(current) || wordCount(current) <= 2) return { route: "fast", reason: "short_realtime_turn", score: 0 };

  const reasons: string[] = [];
  let score = 0;
  if (hardshipPattern.test(current)) {
    score += 3;
    reasons.push("hardship");
  }
  if (negotiationPattern.test(current)) {
    score += 3;
    reasons.push("negotiation");
  }
  if (objectionPattern.test(current)) {
    score += 3;
    reasons.push("objection");
  }
  if (reasoningConnectorPattern.test(current)) {
    score += 1;
    reasons.push("multi_clause");
  }
  if (wordCount(current) >= 12) {
    score += 2;
    reasons.push("long_turn");
  }

  const previousCustomerText = input.transcript.map((turn) => normalize(turn.inputText ?? "")).join(" ");
  const priorDifficulty = hardshipPattern.test(previousCustomerText) || negotiationPattern.test(previousCustomerText) || objectionPattern.test(previousCustomerText);
  if (priorDifficulty && /\b(ok|bueno|entonces|puedo|pagare|acepto|hagamos)\b/.test(current)) {
    score += 3;
    reasons.push("negotiation_followup");
  }
  if (input.transcript.length >= 3) {
    score += 1;
    reasons.push("deep_conversation");
  }
  if (input.transcript.length >= 2 && reasons.length === 0) {
    score += 2;
    reasons.push("repeated_ambiguity");
  }

  return score >= 3
    ? { route: "reasoning", reason: reasons.join("+") || "complex_turn", score }
    : { route: "fast", reason: reasons.join("+") || "ordinary_turn", score };
}
