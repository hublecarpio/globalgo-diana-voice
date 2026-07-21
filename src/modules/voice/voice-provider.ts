import { env } from "../../config/env.js";
import { logger } from "../../config/logger.js";
import { getStageStrategy } from "../conversation/stage.strategy.js";
import { numberToSpanishWords, replaceSpokenMoney, spokenCount, spokenSoles } from "../conversation/spoken-money.js";
import { selectCognitiveRoute } from "./cognitive-router.js";
import { DianaResponse, DianaToolAction, VoiceProviderMode } from "./voice.types.js";
import { z } from "zod";

type CustomerContext = {
  fullName?: string;
  birthDate?: Date | string;
  currentOverdueInstallments?: number;
  weeklyInstallmentAmount?: string | number;
  totalOverdueAmount?: string | number;
  delinquencyStage?: number;
  brokenPromisesCount?: boolean | number;
  trustVoteUsed?: boolean;
};

type GenerateInput = {
  customer?: CustomerContext | null;
  transcript: Array<{ speaker: string; inputText?: string | null; outputText?: string | null }>;
  userText: string;
  speechMode?: "DOCUMENT_STRICT" | "NAME_ONLY_DEMO";
};

export interface VoiceProvider {
  readonly mode: VoiceProviderMode;
  generate(input: GenerateInput): Promise<DianaResponse>;
}

function firstName(customer?: CustomerContext | null) {
  return customer?.fullName?.split(" ")[0] ?? "te";
}

function normalizeSpeech(text: string) {
  return text.toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "");
}

function detectIntent(text: string) {
  const normalized = normalizeSpeech(text);
  if (/no soy|numero equivocado|equivocado|no lo conozco|no vive aqui|no es su numero/.test(normalized)) return "NO_ES_CLIENTE";
  if (/(ya|recien).*(pague|pago|pagado)|voucher|comprobante/.test(normalized)) return "YA_PAGO";
  if (/no me llames|no llamar|deja de llamar|molesta/.test(normalized)) return "NO_LLAMAR";
  if (/humano|asesor|supervisor|jefe|persona/.test(normalized)) return "SOLICITA_HUMANO";
  if (/robot|maquina|grabacion|ia|inteligencia artificial/.test(normalized)) return "PREGUNTA_ROBOT";
  if (/manana|viernes|lunes|quincena|fin de mes|prometo|pagare/.test(normalized)) return "PROMETE_PAGAR";
  if (/pago ahora|pagar ahora|link|tarjeta|deposito hoy|yape|plin/.test(normalized)) return "PAGA_AHORA";
  if (/puedo pagar/.test(normalized)) return "PROMETE_PAGAR";
  if (/sin trabajo|enfermo|hospital|no puedo|no tengo|complicado/.test(normalized)) return "NO_PUEDE_PAGAR";
  if (/imbecil|estafa|mierda|denuncia|ladron/.test(normalized)) return "HOSTIL";
  return "OTRO";
}

function actionForIntent(intent: string, customer?: CustomerContext | null): DianaToolAction {
  const amount = Number(customer?.weeklyInstallmentAmount ?? 0) || 250;
  const promisedDate = new Date(Date.now() + 2 * 86_400_000).toISOString().slice(0, 10);
  if (intent === "PROMETE_PAGAR") return { name: "register_promise", payload: { amount, promisedDate, reason: "Promesa tomada durante llamada de voz" } };
  if (intent === "YA_PAGO") return { name: "register_payment_claim", payload: { reason: "Cliente indica pago previo y debe enviar comprobante", proofRequired: true } };
  if (intent === "PAGA_AHORA") return { name: "send_payment_link", payload: { channel: "WHATSAPP" } };
  if (intent === "NO_LLAMAR") return { name: "mark_do_not_call", payload: { reason: "Cliente solicito no recibir llamadas de DIANA" } };
  if (intent === "PREGUNTA_ROBOT" || intent === "SOLICITA_HUMANO" || intent === "NO_PUEDE_PAGAR" || intent === "HOSTIL") {
    return { name: "escalate_human", payload: { reason: intent, priority: customer?.delinquencyStage && customer.delinquencyStage >= 3 ? "ALTA" : "MEDIA" } };
  }
  return { name: "none", payload: {} };
}

function overdueCount(customer?: CustomerContext | null) {
  return Number(customer?.currentOverdueInstallments ?? 1) || 1;
}

function isAudioCheck(text: string) {
  return /^(alo|hola|dime|digame|que tal|me escuchas|no escucho|si dime)\b/.test(normalizeSpeech(text));
}

function customerAcceptsAction(text: string) {
  return /\b(ok|okay|bueno|dale|ya|listo|esta bien|normal|voy|lo hago|pago|pagare|mando|envia|mandame|link|yape|plin|banca)\b/.test(normalizeSpeech(text));
}

function customerStillCannotPay(text: string) {
  return /\b(no tengo|no puedo|nada|sin plata|sin dinero|ahorita no|despues|luego|mas tarde)\b/.test(normalizeSpeech(text));
}

function customerDeclinesPayment(text: string) {
  return /\b(no|ahora no|hoy no|despues|luego|mas tarde|no deseo|no quiero)\b/.test(normalizeSpeech(text));
}

function customerChoosesMeeting(text: string) {
  return /\b(casa|domicilio|direccion|oficina|presencial|telefono|llamada|que me llame|que venga|voy a ir)\b/.test(normalizeSpeech(text));
}

function requiresImmediateFreeResponse(intent: string) {
  return new Set([
    "YA_PAGO",
    "NO_PUEDE_PAGAR",
    "NO_LLAMAR",
    "SOLICITA_HUMANO",
    "PREGUNTA_ROBOT",
    "HOSTIL",
    "NO_ES_CLIENTE"
  ]).has(intent);
}

const documentDayPattern = /\b(hoy|mañana|manana|lunes|martes|miércoles|miercoles|jueves|viernes|sábado|sabado|domingo)\b/i;

function extractDocumentDay(text: string) {
  const raw = text.match(documentDayPattern)?.[0];
  if (!raw) return null;
  const normalized = normalizeSpeech(raw);
  if (normalized === "manana") return "mañana";
  if (normalized === "miercoles") return "miércoles";
  if (normalized === "sabado") return "sábado";
  return normalized;
}

function materializeDocumentScript(script: string, userText: string, customer?: CustomerContext | null) {
  const day = extractDocumentDay(userText) ?? "día acordado";
  const time = userText.match(/\ba\s+las?\s+([^,.;]+)/i)?.[1]?.trim()
    ?? "hora acordada";
  const amount = spokenSoles(customer?.weeklyInstallmentAmount, 250);
  return script
    .replaceAll("[FECHA_PROMETIDA]", day.replace(/^el\s+/i, ""))
    .replaceAll("[HOY_O_MANANA]", day)
    .replaceAll("[HORA]", time)
    .replaceAll("[MONTO_PROMETIDO]", amount);
}

function lastDianaText(input: GenerateInput) {
  return input.transcript.at(-1)?.outputText ?? "";
}

const monthNames = [
  "enero",
  "febrero",
  "marzo",
  "abril",
  "mayo",
  "junio",
  "julio",
  "agosto",
  "septiembre",
  "octubre",
  "noviembre",
  "diciembre"
];

function looksLikeBirthDate(text: string) {
  const normalized = normalizeSpeech(text);
  const numericParts = normalized.match(/\d+/g) ?? [];
  return monthNames.some((month) => normalized.includes(month)) || numericParts.length >= 2 || /\bmil\b/.test(normalized);
}

function matchesBirthDate(value: Date | string | undefined, spoken: string) {
  if (!value) return false;
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return false;
  const year = date.getUTCFullYear();
  const month = date.getUTCMonth() + 1;
  const day = date.getUTCDate();
  const normalized = normalizeSpeech(spoken).replace(/\bde\b/g, " ").replace(/\s+/g, " ").trim();
  const variants = [
    `${year}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`,
    `${day}/${month}/${year}`,
    `${day}-${month}-${year}`,
    `${day} ${monthNames[month - 1]} ${year}`,
    `${numberToSpanishWords(day)} ${monthNames[month - 1]} ${numberToSpanishWords(year)}`
  ].map((item) => normalizeSpeech(item).replace(/\bde\b/g, " ").replace(/\s+/g, " ").trim());
  return variants.some((variant) => normalized.includes(variant));
}

function scriptedDocumentResponse(text: string, intent = "OTRO", customer?: CustomerContext | null): DianaResponse {
  return {
    text,
    intent,
    confidence: 1,
    toolAction: actionForIntent(intent, customer),
    provider: "mock",
    fallbackReason: "DOCUMENT_REQUIRED_STEP",
    latencyMs: 0
  };
}

function mandatoryDocumentResponse(input: GenerateInput): DianaResponse | null {
  if (input.speechMode === "NAME_ONLY_DEMO" || !input.customer?.fullName) return null;
  const criticalIntent = forcedUserIntent(input);
  if (criticalIntent && criticalIntent !== "OTRO") return null;

  const strategy = getStageStrategy({
    fullName: input.customer.fullName,
    delinquencyStage: input.customer.delinquencyStage ?? 1,
    currentOverdueInstallments: input.customer.currentOverdueInstallments,
    weeklyInstallmentAmount: input.customer.weeklyInstallmentAmount,
    totalOverdueAmount: input.customer.totalOverdueAmount
  });
  const previous = normalizeSpeech(lastDianaText(input));

  // The initial hook is sent when AudioSocket connects. The first customer turn
  // must therefore advance to identity validation instead of restarting or collecting.
  if (input.transcript.length === 0) {
    return scriptedDocumentResponse(strategy.identityPrompt);
  }

  if (previous.includes("fecha de nacimiento")) {
    if (matchesBirthDate(input.customer.birthDate, input.userText)) {
      return scriptedDocumentResponse(strategy.situationScript, "IDENTIDAD_VALIDADA");
    }
    if (looksLikeBirthDate(input.userText)) {
      return scriptedDocumentResponse("Disculpa la molestia, parece que tengo los datos cruzados. Voy a verificar y te contacto luego.", "IDENTIDAD_NO_VALIDADA");
    }
    return scriptedDocumentResponse(`Para proteger tus datos necesito validar solo la fecha de nacimiento. ${strategy.identityPrompt}`);
  }

  const normalizedSituation = normalizeSpeech(strategy.situationScript);
  if (previous === normalizedSituation || previous.includes(normalizedSituation.slice(0, 48))) {
    if (requiresImmediateFreeResponse(detectIntent(input.userText))) return null;
    if (strategy.stage === 4 && !extractDocumentDay(input.userText)) {
      return scriptedDocumentResponse(`Perfecto ${firstName(input.customer)}, ¿te queda mejor hoy o mañana, y a qué hora?`, "OTRO", input.customer);
    }
    return scriptedDocumentResponse(
      materializeDocumentScript(strategy.followUpScript, input.userText, input.customer),
      strategy.stage === 4 ? "SOLICITA_HUMANO" : "OTRO",
      input.customer
    );
  }

  const normalizedFollowUp = normalizeSpeech(strategy.followUpScript);
  if (previous === normalizedFollowUp || previous.includes(normalizedFollowUp.slice(0, 48))) {
    const intent = detectIntent(input.userText);
    if (requiresImmediateFreeResponse(intent)) return null;
    if (strategy.stage === 1) return scriptedDocumentResponse(strategy.livePaymentScript, "OTRO", input.customer);
    if (strategy.stage === 2) {
      if (intent === "PROMETE_PAGAR" && Number(input.customer.brokenPromisesCount ?? 0) >= 2 && !input.customer.trustVoteUsed && strategy.trustVoteScript) {
        return scriptedDocumentResponse(materializeDocumentScript(strategy.trustVoteScript, input.userText, input.customer), "PROMETE_PAGAR", input.customer);
      }
      if (customerDeclinesPayment(input.userText) && strategy.refusalScript) {
        return scriptedDocumentResponse(strategy.refusalScript, "OTRO", input.customer);
      }
      if (strategy.secondaryFollowUpScript) {
        return scriptedDocumentResponse(strategy.secondaryFollowUpScript, intent === "PAGA_AHORA" ? intent : "OTRO", input.customer);
      }
    }
    if (strategy.stage === 3) {
      if (customerChoosesMeeting(input.userText)) {
        return scriptedDocumentResponse(`Perfecto ${firstName(input.customer)}, voy a coordinar con mi jefe para que te contacte en el horario indicado.`, "SOLICITA_HUMANO", input.customer);
      }
      if (strategy.secondaryFollowUpScript) {
        return scriptedDocumentResponse(strategy.secondaryFollowUpScript, "OTRO", input.customer);
      }
    }
    return null;
  }

  if (strategy.secondaryFollowUpScript) {
    const normalizedSecondary = normalizeSpeech(strategy.secondaryFollowUpScript);
    if (previous === normalizedSecondary || previous.includes(normalizedSecondary.slice(0, 48))) {
      if (strategy.stage === 2) {
        if (requiresImmediateFreeResponse(detectIntent(input.userText))) return null;
        return scriptedDocumentResponse(strategy.livePaymentScript, "OTRO", input.customer);
      }
      return null;
    }
  }

  const normalizedLivePayment = normalizeSpeech(strategy.livePaymentScript);
  if (previous === normalizedLivePayment || previous.includes(normalizedLivePayment.slice(0, 48))) {
    if (strategy.stage === 1 && customerDeclinesPayment(input.userText) && strategy.educationScript) {
      return scriptedDocumentResponse(strategy.educationScript, "OTRO", input.customer);
    }
    return null;
  }

  return null;
}

function alreadySaidAmount(input: GenerateInput) {
  return input.transcript.some((turn) => /cuotas|soles|vencid/.test(normalizeSpeech(turn.outputText ?? "")));
}

function conversationContext(input: GenerateInput) {
  const last = input.transcript.at(-1);
  return {
    hasTurns: input.transcript.length > 0,
    alreadySaidAmount: alreadySaidAmount(input),
    lastCustomer: last?.inputText ?? "",
    lastDiana: last?.outputText ?? ""
  };
}

function livePaymentScript(customer?: CustomerContext | null) {
  const name = firstName(customer);
  const installments = overdueCount(customer);
  const total = spokenSoles(customer?.totalOverdueAmount, Number(customer?.weeklyInstallmentAmount ?? 250) * installments);
  return `Hola ${name}, tienes ${spokenCount(installments)} cuotas vencidas por ${total}. Hagamos el pago ahora; abre Yape, Plin o tu banca.`;
}

function continuePaymentScript(customer?: CustomerContext | null) {
  const name = firstName(customer);
  return `Perfecto ${name}. Abre tu app y hagamos el abono ahora. Te acompano en linea.`;
}

function resumePaymentScript(customer?: CustomerContext | null) {
  const name = firstName(customer);
  const installments = overdueCount(customer);
  const total = spokenSoles(customer?.totalOverdueAmount, Number(customer?.weeklyInstallmentAmount ?? 250) * installments);
  return `Si ${name}, te escucho. Son ${spokenCount(installments)} cuotas por ${total}. Abre tu app y lo regularizamos ahora.`;
}

function shortResumeScript(customer?: CustomerContext | null) {
  const name = firstName(customer);
  return `Si ${name}, te escucho. Seguimos: abre tu app y regularizamos ahora.`;
}

function hardshipScript(input: GenerateInput, customer?: CustomerContext | null) {
  const name = firstName(customer);
  const repeated = input.transcript.some((turn) => customerStillCannotPay(turn.inputText ?? ""));
  if (repeated) {
    return `Ya ${name}, entonces dejemos fecha exacta y un abono minimo. Dime cuanto puedes mover hoy.`;
  }
  return `${name}, te entiendo. No te pido todo si no llegas: abona algo ahora y pactamos el saldo. Cuanto puedes mover hoy?`;
}

function contextualIntent(input: GenerateInput, intent: string) {
  if (intent !== "OTRO") return intent;
  if (input.transcript.length > 0 && customerAcceptsAction(input.userText)) return "PAGA_AHORA";
  return intent;
}

function forcedUserIntent(input: GenerateInput) {
  if (isAudioCheck(input.userText)) return "OTRO";
  const intent = detectIntent(input.userText);
  if (intent === "YA_PAGO" || intent === "NO_LLAMAR" || intent === "NO_ES_CLIENTE" || intent === "HOSTIL") {
    return intent;
  }
  return null;
}

function scriptForIntent(intent: string, input: GenerateInput) {
  const customer = input.customer;
  const name = firstName(customer);

  if (intent === "NO_ES_CLIENTE") {
    return "Gracias por aclararlo. No voy a compartir datos por esta llamada y dejare el registro para que el equipo revise el numero.";
  }
  if (intent === "PROMETE_PAGAR") {
    return `${name}, primero intentemos resolverlo ahora. Si no llegas hoy, dime fecha exacta y monto para registrarlo.`;
  }
  if (intent === "PAGA_AHORA") {
    return `Perfecto ${name}. Te envio el enlace por WhatsApp y te acompano mientras pagas. Guarda tu constancia al terminar.`;
  }
  if (intent === "YA_PAGO") {
    return `Ok ${name}, lo voy a verificar. Si el pago no aparece aplicado, te vuelvo a contactar para regularizarlo.`;
  }
  if (intent === "NO_LLAMAR") {
    return "Entiendo. Registrare tu solicitud para que no recibas mas llamadas de DIANA. El equipo revisara el caso por los canales que correspondan.";
  }
  if (intent === "PREGUNTA_ROBOT") {
    return "Soy Diana de Global Go y te ayudo con esta regularizacion ahora. Hagamos el pago y lo dejamos resuelto.";
  }
  if (intent === "SOLICITA_HUMANO") {
    return `${name}, puedo ayudarte yo en esta llamada. Si aun asi quieres una persona del equipo, lo dejo solicitado; antes dime si puedes regularizar algo ahora.`;
  }
  if (intent === "NO_PUEDE_PAGAR") {
    return hardshipScript(input, customer);
  }
  if (intent === "HOSTIL") {
    return "Entiendo. Voy a cortar la llamada y dejar nota para que un asesor revise el caso por el canal adecuado.";
  }
  if (isAudioCheck(input.userText)) {
    if (alreadySaidAmount(input)) return shortResumeScript(customer);
    return resumePaymentScript(customer);
  }
  if (input.transcript.length > 0) {
    return continuePaymentScript(customer);
  }
  return livePaymentScript(customer);
}

const knownIntents = new Set([
  "OTRO",
  "PAGA_AHORA",
  "PROMETE_PAGAR",
  "YA_PAGO",
  "NO_PUEDE_PAGAR",
  "NO_LLAMAR",
  "SOLICITA_HUMANO",
  "PREGUNTA_ROBOT",
  "HOSTIL",
  "NO_ES_CLIENTE"
]);

function normalizeIntent(intent?: string, fallback = "OTRO") {
  const normalized = normalizeSpeech(String(intent ?? "")).toUpperCase();
  const mapped = normalized
    .replace("AYUDA_PLAN_PAGO", "NO_PUEDE_PAGAR")
    .replace("PAGO_HOY", "PAGA_AHORA");
  return knownIntents.has(mapped) ? mapped : fallback;
}

function sanitizeToolAction(action: unknown, fallback: DianaToolAction): DianaToolAction {
  if (!action || typeof action !== "object") return fallback;
  const name = (action as { name?: unknown }).name;
  if (name !== "register_promise" && name !== "register_payment_claim" && name !== "escalate_human" && name !== "mark_do_not_call" && name !== "send_payment_link" && name !== "none") {
    return fallback;
  }
  return action as DianaToolAction;
}

function removeBadAdvisorOffer(text: string, intent: string, input: GenerateInput, fallback: string) {
  const userAskedHuman = /humano|asesor|supervisor|jefe|persona/.test(normalizeSpeech(input.userText));
  const modelOfferedAdvisor = /asesor|contact(e|arte|arlo)|persona del equipo/.test(normalizeSpeech(text));
  if (!userAskedHuman && modelOfferedAdvisor && intent !== "SOLICITA_HUMANO" && intent !== "NO_PUEDE_PAGAR" && intent !== "HOSTIL") {
    return fallback;
  }
  if (input.transcript.length > 0 && /^hola\b/.test(normalizeSpeech(text))) {
    return fallback;
  }
  if (input.transcript.length > 0 && alreadySaidAmount(input) && /cuotas vencidas por/.test(normalizeSpeech(text))) {
    return fallback;
  }
  return text;
}

const zVoiceResponse = z.object({
  text: z.string().min(1),
  intent: z.string(),
  confidence: z.number().min(0).max(1)
});

const responseSchema = {
  type: "object",
  additionalProperties: false,
  properties: {
    text: { type: "string", minLength: 1 },
    intent: { type: "string", enum: [...knownIntents] },
    confidence: { type: "number", minimum: 0, maximum: 1 }
  },
  required: ["text", "intent", "confidence"]
} as const;

function openAiInstructions(input: GenerateInput) {
  const strategy = input.customer?.fullName
    ? getStageStrategy({
        fullName: input.customer.fullName,
        delinquencyStage: input.customer.delinquencyStage ?? 1,
        currentOverdueInstallments: input.customer.currentOverdueInstallments,
        weeklyInstallmentAmount: input.customer.weeklyInstallmentAmount,
        totalOverdueAmount: input.customer.totalOverdueAmount
      })
    : null;
  return [
    "Eres Diana de Global Go y gestionas una cobranza telefonica en curso.",
    "Tu respuesta se convertira inmediatamente en voz. Conversa con naturalidad y reacciona exactamente a lo ultimo que dijo el cliente.",
    "No uses una frase generica si el cliente hizo una pregunta, dio una razon o dijo que ya pago: reconoce primero su idea y luego conduce el siguiente paso.",
    "Diana es quien resuelve esta llamada. No ofrezcas que otro asesor contacte al cliente salvo que lo pida, haya emergencia, hostilidad o una regla de escalamiento.",
    "Continua desde el historial. No reinicies el saludo, no repitas una pregunta respondida y no vuelvas a decir cuotas o monto salvo que el cliente lo pida.",
    input.speechMode === "NAME_ONLY_DEMO"
      ? "Esta demo valida solo por nombre y no solicita fecha de nacimiento."
      : "En DOCUMENT_STRICT el orden obligatorio es gancho, fecha de nacimiento, situacion del tramo, escucha, pregunta de pago y pago en vivo. No omitas ni reordenes esos pasos.",
    "Prioriza pago en vivo: acompana al cliente mientras abre Yape, Plin, banca movil o el enlace. Si realmente no puede, acuerda monto y fecha exactos.",
    "Si afirma que ya pago, indica que lo verificaras y que solo volveras a contactar si no aparece aplicado. No sigas cobrando en ese turno.",
    "Si solo dice alo, hola o pregunta si escuchas, confirma en una frase corta y retoma el punto exacto sin reiniciar.",
    "Montos y cantidades se dicen en palabras: 'novecientos sesenta soles'; nunca simbolos, decimales leidos ni digitos sueltos.",
    "No amenaces, no afirmes ser humana y no menciones bot, robot, IA o asistente de voz espontaneamente. Si preguntan, responde solo que eres Diana de Global Go y que puedes ayudar ahora.",
    "Habla en espanol peruano neutro, calido, firme y cotidiano. Un turno de una o dos frases, normalmente entre 8 y 28 palabras. No uses menus ni listas.",
    "Clasifica una sola intencion permitida y asigna una confianza entre cero y uno.",
    `Datos vigentes del cliente: ${JSON.stringify(input.customer ?? {})}`,
    strategy ? `Speech obligatorio del tramo ${strategy.stage}: ${JSON.stringify({
      opener: strategy.opener,
      identity: strategy.identityPrompt,
      situation: strategy.situationScript,
      followUp: strategy.followUpScript,
      secondaryFollowUp: strategy.secondaryFollowUpScript,
      refusal: strategy.refusalScript,
      trustVote: strategy.trustVoteScript,
      education: strategy.educationScript,
      livePayment: strategy.livePaymentScript,
      close: materializeDocumentScript(strategy.closeScript, input.userText, input.customer)
    })}` : "",
    `Estado resumido: ${JSON.stringify(conversationContext(input))}`
  ].join("\n");
}

function openAiConversation(input: GenerateInput) {
  const history = input.transcript.slice(-8).flatMap((turn) => {
    const messages: Array<{ role: "user" | "assistant"; content: string }> = [];
    if (turn.inputText?.trim()) messages.push({ role: "user", content: turn.inputText.trim() });
    if (turn.outputText?.trim()) messages.push({ role: "assistant", content: turn.outputText.trim() });
    return messages;
  });
  return [...history, { role: "user" as const, content: input.userText }];
}

export class MockVoiceProvider implements VoiceProvider {
  readonly mode = "mock" as const;

  async generate(input: GenerateInput): Promise<DianaResponse> {
    const started = Date.now();
    const mandatory = mandatoryDocumentResponse(input);
    if (mandatory) return { ...mandatory, latencyMs: Date.now() - started };
    const intent = contextualIntent(input, detectIntent(input.userText));
    return {
      text: scriptForIntent(intent, input),
      intent,
      confidence: intent === "OTRO" ? 0.61 : 0.91,
      toolAction: actionForIntent(intent, input.customer),
      provider: this.mode,
      latencyMs: Date.now() - started
    };
  }
}

export class OpenAiVoiceProvider implements VoiceProvider {
  readonly mode = "openai" as const;
  private readonly fallback = new MockVoiceProvider();

  async generate(input: GenerateInput): Promise<DianaResponse> {
    if (!env.OPENAI_API_KEY) {
      const fallback = await this.fallback.generate(input);
      return { ...fallback, fallbackReason: "OPENAI_API_KEY_MISSING" };
    }

    const started = Date.now();
    const fallback = await this.fallback.generate(input);
    if (fallback.fallbackReason === "DOCUMENT_REQUIRED_STEP") {
      return { ...fallback, latencyMs: Date.now() - started };
    }
    const route = selectCognitiveRoute({
      userText: input.userText,
      transcript: input.transcript,
      enabled: env.OPENAI_ADAPTIVE_ROUTING_ENABLED
    });
    const selectedModel = route.route === "reasoning" ? env.OPENAI_REASONING_MODEL : env.OPENAI_LLM_MODEL;
    const timeoutMs = route.route === "reasoning" ? env.OPENAI_REASONING_TIMEOUT_MS : env.OPENAI_LLM_TIMEOUT_MS;
    const reasoningEffort = route.route === "reasoning" ? env.OPENAI_REASONING_EFFORT : undefined;

    try {
      const response = await fetch("https://api.openai.com/v1/responses", {
        method: "POST",
        signal: AbortSignal.timeout(timeoutMs),
        headers: {
          authorization: `Bearer ${env.OPENAI_API_KEY}`,
          "content-type": "application/json"
        },
        body: JSON.stringify({
          model: selectedModel,
          instructions: openAiInstructions(input),
          input: openAiConversation(input),
          max_output_tokens: route.route === "reasoning" ? 512 : 220,
          store: false,
          ...(reasoningEffort ? { reasoning: { effort: reasoningEffort } } : {}),
          text: {
            ...(route.route === "reasoning" ? { verbosity: "low" } : {}),
            format: {
              type: "json_schema",
              name: "diana_voice_turn",
              strict: true,
              schema: responseSchema
            }
          }
        })
      });
      const requestId = response.headers.get("x-request-id") ?? undefined;
      if (!response.ok) {
        logger.warn({ status: response.status, requestId, selectedModel, route }, "OpenAI LLM turn failed; using deterministic fallback");
        return {
          ...fallback,
          provider: "mock",
          model: selectedModel,
          cognitiveRoute: route.route,
          routingReason: route.reason,
          reasoningEffort,
          requestId,
          fallbackReason: `OPENAI_HTTP_${response.status}`,
          latencyMs: Date.now() - started
        };
      }

      const json = await response.json() as { output_text?: string; output?: Array<{ content?: Array<{ text?: string }> }> };
      const raw = json.output_text ?? json.output?.flatMap((item) => item.content ?? []).map((item) => item.text ?? "").join("\n") ?? "{}";
      const parsed = zVoiceResponse.parse(JSON.parse(raw));
      const forcedIntent = forcedUserIntent(input);
      const intent = forcedIntent ?? normalizeIntent(parsed.intent, fallback.intent);
      const fallbackForIntent = scriptForIntent(intent, input);
      const modelText = forcedIntent ? fallbackForIntent : (parsed.text || fallbackForIntent);
      const text = replaceSpokenMoney(removeBadAdvisorOffer(modelText.trim(), intent, input, fallbackForIntent));
      return {
        text,
        intent,
        confidence: Number(parsed.confidence ?? fallback.confidence),
        toolAction: actionForIntent(intent, input.customer),
        provider: this.mode,
        model: selectedModel,
        cognitiveRoute: route.route,
        routingReason: route.reason,
        reasoningEffort,
        requestId,
        latencyMs: Date.now() - started
      };
    } catch (error) {
      const fallbackReason = error instanceof Error && error.name === "TimeoutError" ? "OPENAI_TIMEOUT" : "OPENAI_INVALID_RESPONSE";
      logger.warn({ error, fallbackReason, selectedModel, route }, "OpenAI LLM turn failed; using deterministic fallback");
      return {
        ...fallback,
        provider: "mock",
        model: selectedModel,
        cognitiveRoute: route.route,
        routingReason: route.reason,
        reasoningEffort,
        fallbackReason,
        latencyMs: Date.now() - started
      };
    }
  }
}

export function getVoiceProvider(): VoiceProvider {
  if (env.NODE_ENV === "test") return new MockVoiceProvider();
  if (env.VOICE_MODE === "openai") return new OpenAiVoiceProvider();
  return new MockVoiceProvider();
}
