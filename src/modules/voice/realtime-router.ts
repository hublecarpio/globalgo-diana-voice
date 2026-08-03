// Modo "flow" (VOICE_ORCHESTRATION_MODE=flow): la sesion realtime se convierte en
// un ROUTER. La IA solo escucha y clasifica intents (tool `clasificar`); un
// FlowEngine deterministico decide que bloque pre-renderizado reproducir por el
// PacedPlayer. Este modulo concentra toda la logica nueva para minimizar el diff
// en realtime-session.ts. Con VOICE_ORCHESTRATION_MODE=generative NADA de esto
// se ejecuta.
import { env } from "../../config/env.js";
import { spokenCount, spokenSoles } from "../conversation/spoken-money.js";
import { getStageStrategy, type StageStrategy } from "../conversation/stage.strategy.js";
import type { ResolvedScriptAudio } from "../scripts/script.types.js";
import type {
  FlowAction,
  FlowCustomerContext,
  FlowEngineApi,
  FlowIntent,
  FlowResult,
  FlowStage,
  IntentName
} from "./flow.types.js";
import type { RealtimeToolResult } from "./realtime-tools.js";
// Modulos de los Agentes E y F (contratos en script.types.ts / flow.types.ts).
import { FlowEngine, parsePromiseDate } from "./flow-engine.js";
import { applyScriptVars, prismaScriptRepository, renderTextToPcm } from "../scripts/script.service.js";
import {
  buildToolIdempotencyKey,
  defaultToolExecutionStore,
  runWithToolIdempotency,
  type ToolExecutionStore
} from "./tool-idempotency.js";

export const CLASSIFIER_TOOL_NAME = "clasificar";
const MAX_ACTION_DEPTH = 4;
const SILENCE_POLL_MS = 500;
const SILENCE_AFTER_MS = 5_000;
const MAX_PROCESSED_CALL_IDS = 200;
/** Cota del cache de idempotencia de tools durables (Fase 2A): bastan las del turno vigente. */
const MAX_DURABLE_TOOL_RUNS = 100;
/**
 * Fase 2A: tools con EFECTO DURABLE (crean entidades o disparan envios externos).
 * Se ejecutan como maximo una vez por turno logico (idempotencia local) y su
 * efecto SOBREVIVE a un barge-in; lo que se cancela es la respuesta conversacional
 * posterior, no el efecto de negocio. validate_identity NO esta aqui: es una tool
 * de DECISION (su unico write, el status de la llamada, es idempotente) cuyo rol
 * es alimentar la FSM.
 */
const DURABLE_FLOW_TOOLS = new Set([
  "register_promise",
  "register_payment_claim",
  "send_payment_link",
  "schedule_callback",
  "escalate_human",
  "mark_do_not_call",
  "update_whatsapp_phone",
  "register_non_payment_reason",
  "transferir_humano"
]);

/** Serializacion estable de args para la clave de idempotencia (orden de llaves fijo). */
function stableArgsKey(args: Record<string, unknown>): string {
  try {
    const keys = Object.keys(args ?? {}).sort();
    return JSON.stringify(keys.map((k) => [k, args[k]]));
  } catch {
    return "";
  }
}
// Misma ventana que speechLikelyWithin en realtime-session.ts (duplicado minimo para
// no importar la sesion desde el router: seria un import circular).
const SPEECH_LIKELY_WINDOW_MS = 500;

function speechLikely(lastSignalAt: number, now: number): boolean {
  return lastSignalAt > 0 && now - lastSignalAt <= SPEECH_LIKELY_WINDOW_MS;
}

/**
 * Hallazgo H3: clave estable de dedupe de clasificaciones que NO depende solo de
 * call_id. Se prueba en cascada call_id → item_id/id → response_id:output_index,
 * de modo que el evento granular (response.function_call_arguments.done) y la red
 * de seguridad (response.done, que trae el item dentro de `response`) produzcan la
 * MISMA clave para el mismo turno y no se clasifique dos veces. Devuelve null si
 * no hay ningun identificador utilizable (el llamador entonces no deduplica).
 *
 * @param source objeto del evento granular (msg) o del item de response.done.
 * @param container respuesta contenedora (msg.response) en la red de seguridad.
 */
function classificationDedupeKey(source: any, container?: any, outputIndex?: number): string | null {
  const callId = typeof source?.call_id === "string" && source.call_id ? source.call_id : null;
  if (callId) return `call:${callId}`;
  const itemId =
    (typeof source?.item_id === "string" && source.item_id ? source.item_id : null) ??
    (typeof source?.id === "string" && source.id ? source.id : null);
  if (itemId) return `item:${itemId}`;
  const responseId =
    (typeof source?.response_id === "string" && source.response_id ? source.response_id : null) ??
    (typeof container?.id === "string" && container.id ? container.id : null);
  if (responseId) {
    // Fase 2A (T7): en response.done el item no trae output_index; el llamador
    // pasa el indice REAL del array de output para que dos function_call en la
    // misma respuesta sin call_id/item_id no colapsen a `resp:<id>:0`.
    const idx = Number.isInteger(source?.output_index)
      ? source.output_index
      : (Number.isInteger(outputIndex) ? outputIndex : 0);
    return `resp:${responseId}:${idx}`;
  }
  return null;
}

export function isFlowMode(): boolean {
  return env.VOICE_ORCHESTRATION_MODE === "flow";
}

// ---------------------------------------------------------------------------
// Intents (espejo 1:1 de IntentName en flow.types.ts, verificado en compilacion)
// ---------------------------------------------------------------------------

export const INTENT_NAMES = [
  "TITULAR_SI",
  "TITULAR_NO",
  "ALO_REPITE",
  "QUIEN_ERES",
  "FECHA_NACIMIENTO",
  "SABE_PAGAR_SI",
  "SABE_PAGAR_NO",
  "PAGA_AHORA",
  "PAGO_CONFIRMADO",
  "YA_PAGO",
  "PROMESA",
  "NO_PUEDE",
  "FRECUENCIA_OTRA",
  "ROBOT",
  "NO_LLAMAR",
  "HUMANO",
  "HOSTIL",
  "ENFERMO_SIN_TRABAJO",
  "OCUPADO_LUEGO",
  "ACEPTA",
  "RECHAZA",
  "PREGUNTA_LIBRE",
  "BUZON",
  "INAUDIBLE"
] as const satisfies readonly IntentName[];

// Si a IntentName se le agrega un intent y falta aqui, este tipo deja de ser never
// y la asignacion de abajo rompe la compilacion.
type MissingIntent = Exclude<IntentName, (typeof INTENT_NAMES)[number]>;
const _assertAllIntentsListed: MissingIntent extends never ? true : never = true;
void _assertAllIntentsListed;

export function normalizeIntentName(raw: unknown): IntentName {
  const name = String(raw ?? "").trim().toUpperCase();
  return (INTENT_NAMES as readonly string[]).includes(name) ? (name as IntentName) : "INAUDIBLE";
}

// ---------------------------------------------------------------------------
// Contexto del cliente y vars de plantillas (Tarea 2)
// ---------------------------------------------------------------------------

/** Misma logica que spokenNameOf en realtime-tools.ts (privada alla; duplicado minimo). */
export function spokenNameOf(fullName: string): string {
  const parts = fullName.trim().split(/\s+/).filter(Boolean);
  const firstName = parts[0] || fullName;
  const lastName = parts.length > 1 ? parts[parts.length - 1] : "";
  if (/^iam$/i.test(firstName)) return lastName ? `señor ${lastName}` : "Yam";
  return firstName;
}

/** Misma regla de tramo efectivo que stage.strategy.ts: cuotas 1 / 2-4 / 5-7 / 8+. */
export function effectiveStageOf(customer: { currentOverdueInstallments?: unknown; delinquencyStage?: unknown }): 1 | 2 | 3 | 4 {
  const overdue = Number(customer.currentOverdueInstallments);
  if (Number.isFinite(overdue)) {
    if (overdue <= 1) return 1;
    if (overdue <= 4) return 2;
    if (overdue <= 7) return 3;
    return 4;
  }
  const stage = Number(customer.delinquencyStage);
  return stage === 1 || stage === 2 || stage === 3 || stage === 4 ? (stage as 1 | 2 | 3 | 4) : 2;
}

// ---------------------------------------------------------------------------
// Normalizacion deterministica de fechas/horarios hablados (hallazgo 1)
// ---------------------------------------------------------------------------

const SPOKEN_WEEKDAY_NAMES = ["domingo", "lunes", "martes", "miércoles", "jueves", "viernes", "sábado"] as const;
const SPOKEN_MONTH_NAMES = [
  "enero", "febrero", "marzo", "abril", "mayo", "junio",
  "julio", "agosto", "septiembre", "octubre", "noviembre", "diciembre"
] as const;

/** yyyy-mm-dd con componentes locales (toISOString corre el dia segun huso). */
function localIsoDate(d: Date): string {
  const mm = String(d.getMonth() + 1).padStart(2, "0");
  const dd = String(d.getDate()).padStart(2, "0");
  return `${d.getFullYear()}-${mm}-${dd}`;
}

/** Fecha hablada para bloques de guion: "viernes veinticuatro de julio". */
export function spokenDateOf(date: Date): string {
  return `${SPOKEN_WEEKDAY_NAMES[date.getDay()]} ${spokenCount(date.getDate(), 1)} de ${SPOKEN_MONTH_NAMES[date.getMonth()]}`;
}

/** Franja horaria hablada -> hora local (sin franja -> 10:00). */
export function spokenTimeOfDayHour(said: string): number {
  const t = said.toLowerCase();
  if (/mediod/.test(t)) return 12;
  if (/noche/.test(t)) return 19;
  if (/tarde/.test(t)) return 15;
  return 10; // "en la mañana" o sin franja
}

/**
 * Normalizador deterministico de fechas/horarios hablados (puro, `now` inyectable).
 * Entiende ISO (con o sin hora), dd/mm[/yyyy], "hoy", "mañana", "pasado mañana" y
 * dias de semana ("el viernes" -> proxima ocurrencia; si hoy es viernes -> +7), mas
 * franjas ("en la mañana" 10:00, "al mediodia" 12:00, "en la tarde" 15:00,
 * "en la noche" 19:00; sin franja 10:00). Si el resultado quedaria en el pasado
 * ("hoy en la mañana" dicho por la tarde) se corre al dia siguiente.
 * Devuelve null si no se puede interpretar.
 */
export function normalizeSpokenDateTime(said: unknown, now: Date): Date | null {
  const raw = String(said ?? "").trim();
  if (!raw) return null;
  // ISO con hora explicita (posible zona horaria): se respeta tal cual.
  if (/^\d{4}-\d{2}-\d{2}[t ]\d{1,2}:\d{2}/i.test(raw)) {
    const parsed = new Date(raw);
    if (!Number.isNaN(parsed.getTime())) return parsed;
  }
  const day = parsePromiseDate(raw, now);
  if (!day) return null;
  const result = new Date(day.getFullYear(), day.getMonth(), day.getDate(), spokenTimeOfDayHour(raw), 0, 0, 0);
  for (let i = 0; result.getTime() <= now.getTime() && i < 366; i += 1) result.setDate(result.getDate() + 1);
  return result;
}

/**
 * scheduled_at de schedule_callback SIEMPRE termina en ISO: vacio o inparseable cae
 * al default "mañana 10:00" (y se loguea) en vez de producir NaN en la tool.
 */
export function normalizeScheduledAtArg(raw: unknown, now: Date, log?: RouterLog): string {
  const parsed = normalizeSpokenDateTime(raw, now);
  if (parsed) return parsed.toISOString();
  const fallback = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1, 10, 0, 0, 0);
  log?.warn({ raw: String(raw ?? "") }, "flow: scheduled_at vacio o no parseable; se agenda mañana 10:00 por defecto");
  return fallback.toISOString();
}

/** Normaliza args textuales de tools de negocio antes de ejecutarlas (hallazgo 1a). */
export function normalizeToolArgs(
  name: string,
  args: Record<string, unknown>,
  now: Date,
  log?: RouterLog
): Record<string, unknown> {
  if (name === "schedule_callback") {
    return { ...args, scheduled_at: normalizeScheduledAtArg(args.scheduled_at, now, log) };
  }
  if (name === "register_promise" && typeof args.promised_date === "string" && !/^\d{4}-\d{2}-\d{2}$/.test(args.promised_date)) {
    const parsed = normalizeSpokenDateTime(args.promised_date, now);
    if (parsed) return { ...args, promised_date: localIsoDate(parsed) };
    // Se deja tal cual: la tool devolvera ok:false y la recuperacion pedira la fecha.
    log?.warn({ promisedDate: args.promised_date }, "flow: promised_date no parseable; la tool decidira");
  }
  return args;
}

/** true si la salida JSON de una tool trae ok:false (registro NO efectuado). */
export function toolOutputFailed(output: string): boolean {
  try {
    return JSON.parse(output)?.ok === false;
  } catch {
    return false;
  }
}

/** Mapea la sesion cargada por loadRealtimeSession al contrato FlowCustomerContext. */
function flowModeOf(session: any): "collections" | "screen_transfer" {
  const meta = session?.metadata;
  const value = meta && typeof meta === "object" && !Array.isArray(meta) ? (meta as any).flowMode : undefined;
  return value === "screen_transfer" ? "screen_transfer" : "collections";
}

export function buildFlowCustomerContext(session: any): FlowCustomerContext {
  const customer = session?.customer;
  const mode = flowModeOf(session);
  if (!customer) {
    return {
      customerId: null,
      firstName: "",
      stage: 1,
      birthDate: null,
      weeklyInstallmentAmount: 0,
      totalOverdueAmount: 0,
      currentOverdueInstallments: 0,
      brokenPromisesCount: 0,
      trustVoteUsed: false,
      mode
    };
  }
  const rawBirth = customer.birthDate;
  const birthDate = !rawBirth
    ? null
    : typeof rawBirth === "string"
      ? rawBirth.slice(0, 10)
      : new Date(rawBirth).toISOString().slice(0, 10);
  return {
    customerId: customer.id ?? null,
    firstName: spokenNameOf(String(customer.fullName ?? "")),
    stage: effectiveStageOf(customer),
    birthDate,
    weeklyInstallmentAmount: Number(customer.weeklyInstallmentAmount) || 0,
    totalOverdueAmount: Number(customer.totalOverdueAmount) || 0,
    currentOverdueInstallments: Number(customer.currentOverdueInstallments) || 0,
    brokenPromisesCount: Number(customer.brokenPromisesCount) || 0,
    trustVoteUsed: Boolean(customer.trustVoteUsed),
    mode
  };
}

export type PromiseSlots = { fecha?: string; monto?: number; hora?: string };

/**
 * Vars habladas para plantillas [Nombre]/[N]/[Monto]/[MontoTotal] (mismas claves
 * que buildCustomerScriptVars del Agente E) + vars de negociacion ([fecha],
 * [monto], [hora]) capturadas de los slots de PROMESA / OCUPADO_LUEGO.
 * [fecha]: si el dicho del cliente se puede normalizar ("el viernes", "mañana"),
 * se habla la fecha real ("viernes veinticuatro de julio"); si no, va tal cual.
 */
export function buildFlowVars(ctx: FlowCustomerContext, promise?: PromiseSlots, now: Date = new Date()): Record<string, string> {
  const vars: Record<string, string> = {
    Nombre: ctx.firstName,
    N: spokenCount(ctx.currentOverdueInstallments, 1),
    Monto: spokenSoles(ctx.weeklyInstallmentAmount, 250),
    MontoTotal: spokenSoles(ctx.totalOverdueAmount, 0)
  };
  if (promise?.fecha) {
    const parsed = parsePromiseDate(promise.fecha, now);
    vars.fecha = parsed ? spokenDateOf(parsed) : promise.fecha;
  }
  if (promise?.monto && promise.monto > 0) vars.monto = spokenSoles(promise.monto, 0);
  if (promise?.hora) vars.hora = promise.hora;
  return vars;
}

const LEADING_ARTICLE_RE = /^el\s+/i;

/**
 * Si el bloque ya trae el articulo ("el [fecha]") y el valor empieza con "el "
 * ("el viernes"), se quita del valor para no hablar "el el viernes".
 */
function dedupedArticleValue(text: string, placeholderKey: string, value: string): string {
  if (!LEADING_ARTICLE_RE.test(value)) return value;
  const escaped = placeholderKey.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`[Ee]l\\s+\\[${escaped}\\]`).test(text) ? value.replace(LEADING_ARTICLE_RE, "") : value;
}

/** Reemplaza [Var] por su valor + placeholders heredados del guion de stage.strategy. */
export function applyRouterVars(text: string, vars: Record<string, string>): string {
  let out = text;
  for (const [key, value] of Object.entries(vars)) {
    out = out.split(`[${key}]`).join(dedupedArticleValue(out, key, value));
  }
  const fechaVal = (key: string, fallback: string) => dedupedArticleValue(out, key, vars.fecha ?? fallback);
  out = out.split("[FECHA_PROMETIDA]").join(fechaVal("FECHA_PROMETIDA", "la fecha acordada"));
  out = out.split("[MONTO_PROMETIDO]").join(vars.monto ?? "el monto acordado");
  out = out.split("[HOY_O_MANANA]").join(fechaVal("HOY_O_MANANA", "hoy o mañana"));
  out = out.split("[HORA]").join(vars.hora ?? "la hora que coordinamos");
  return out;
}

// ---------------------------------------------------------------------------
// Textos de contingencia (fallback cuando el repo no tiene audio renderizado)
// ---------------------------------------------------------------------------

const GLOBAL_FALLBACK_TEXTS: Record<string, string> = {
  "g.datos_cruzados": "Disculpa la molestia, parece que tengo los datos cruzados. Voy a verificar y te contacto luego.",
  "g.te_escucho": "Sí, te escucho.",
  "g.no_entiendo": "Perdón, no te escuché bien, ¿me puedes repetir?",
  "g.sigues_ahi": "¿Sigues ahí?",
  "g.corte_llamada": "Parece que se cortó la llamada, te voy a marcar de nuevo en un momento.",
  "g.robot": "Soy Diana de Global Go; te puedo ayudar con esta gestión, y si prefieres te paso con una persona del equipo. Dime, ¿qué horario te conviene? ¿Mañana en la mañana o en la tarde?",
  "g.no_llamar": "Entendido [Nombre], respeto tu decisión y queda registrado en nuestro sistema. Pero antes de colgar, quiero ser honesta contigo: esto no detiene la cobranza, solo significa que ya no te vamos a llamar. La deuda sigue activa y va a continuar acumulando mora cada semana. Vamos a continuar con la gestión por otros canales, incluyendo visita del gestor a tu casa. Si en algún momento quieres conversar, escríbenos al WhatsApp de Global Go. Cuídate.",
  "g.ya_pago": "Entendido [Nombre], te agradezco tu pago. Para poder asignarlo a tu cuenta necesitamos que nos envíes el comprobante al WhatsApp de Global Go que te enviaremos. Una vez recibido, por WhatsApp te confirman la aplicación del pago. Si no recibimos el comprobante, tu cuenta seguirá figurando como vencida.",
  "g.frecuencia": "Te entiendo y aprecio que me lo digas con honestidad. Pero tu contrato con Global Go es de cuotas semanales, no quincenales ni mensuales, así lo firmaste. Si esperas a fin de mes vas a estar acumulando mora, y eso te perjudica a ti. Por hoy, lo que necesitamos es que pagues lo que tienes vencido.",
  "g.enfermo": "[Nombre], lamento mucho lo que estás pasando. Quiero que sepas que tenemos formas de ayudarte en estos casos. Voy a coordinar para que mi supervisor te llame y veamos juntos un plan especial. ¿En qué horario te conviene mañana?",
  "g.ocupado": "Sin problema [Nombre], te entiendo. Antes de colgar, déjame confirmar contigo el mejor horario para volver a llamarte. ¿Te queda mejor mañana en la mañana, en la tarde, o en la noche? Y una cosita rápida, ¿este es tu mejor teléfono para WhatsApp o tienes otro?",
  "g.buzon": "Hola, soy Diana de Global Go. Te llamamos para ayudarte con una gestión pendiente. Por favor revisa tu WhatsApp o comunícate con nosotros para coordinar. Gracias.",
  "g.despedida_validada": "Listo, quedamos así entonces. Gracias por tu tiempo, que tengas un buen día.",
  "g.tercero": "Ah ya, disculpa. Le llamo de Global Go por un tema personal con él. ¿Sabes en qué horario lo puedo ubicar en este número?"
};

const STAGE_KEY_TO_STRATEGY_FIELD: Record<string, keyof StageStrategy> = {
  opener: "opener",
  identidad: "identityPrompt",
  situacion: "situationScript",
  pregunta_pago: "paymentQuestion",
  pago_vivo: "livePaymentScript",
  empatia: "followUpScript",
  comprobante: "secondaryFollowUpScript",
  gestor: "refusalScript",
  voto: "trustVoteScript",
  educacion: "educationScript",
  refinanciamiento: "followUpScript",
  historial: "secondaryFollowUpScript",
  agenda_jefe: "followUpScript",
  cierre: "closeScript"
};

// Cuotas representativas por tramo, solo para textos de contingencia cuando el
// tramo pedido no coincide con el efectivo del cliente.
const REPRESENTATIVE_OVERDUE: Record<1 | 2 | 3 | 4, number> = { 1: 1, 2: 3, 3: 6, 4: 9 };

/**
 * Texto de contingencia de un bloque cuando el repositorio no tiene audio
 * renderizado: globales con texto canonico, bloques de tramo desde
 * stage.strategy (misma fuente que uso el Agente E para sembrar los guiones).
 */
export function fallbackTextForKey(key: string, session: any, vars: Record<string, string>): string | null {
  const global = GLOBAL_FALLBACK_TEXTS[key];
  if (global) return applyRouterVars(global, vars);

  const match = /^t([1-4])\.([a-z_]+)$/.exec(key);
  const customer = session?.customer;
  if (!match || !customer) return null;
  const wanted = Number(match[1]) as 1 | 2 | 3 | 4;
  const field = STAGE_KEY_TO_STRATEGY_FIELD[match[2]];
  if (!field) return null;
  const effective = effectiveStageOf(customer);
  const strategy = getStageStrategy({
    fullName: String(customer.fullName ?? ""),
    delinquencyStage: wanted,
    currentOverdueInstallments: effective === wanted ? customer.currentOverdueInstallments : REPRESENTATIVE_OVERDUE[wanted],
    weeklyInstallmentAmount: customer.weeklyInstallmentAmount,
    totalOverdueAmount: customer.totalOverdueAmount
  });
  const text = strategy[field];
  return typeof text === "string" && text.trim() ? applyRouterVars(text, vars) : null;
}

// ---------------------------------------------------------------------------
// Prompt del clasificador + tool `clasificar` + session.update de flow
// ---------------------------------------------------------------------------

export function buildRouterInstructions(session: any): string {
  const ctx = buildFlowCustomerContext(session);
  const nombre = ctx.firstName || "el cliente";
  return [
    "# Eres el oído de DIANA (Global Go)",
    `Escuchas una llamada telefónica de cobranza en Perú. DIANA (asesora, cuya voz sale de audios ya grabados que TÚ NO generas) habla con ${nombre}. Tu ÚNICO trabajo es clasificar lo que dice el cliente.`,
    "",
    "## Reglas absolutas",
    `- Tras CADA turno del cliente llama SIEMPRE la herramienta ${CLASSIFIER_TOOL_NAME}(intent, slots). Exactamente UNA llamada por turno. Es tu única salida permitida.`,
    "- NO respondes al cliente. NO generes saludos, texto conversacional ni audio. Nadie lee tu texto: solo importa la llamada a la herramienta.",
    "- Ignora música, televisión, voces lejanas, eco y ruido. Si solo hay ruido o palabras sueltas ininteligibles, clasifica INAUDIBLE.",
    "",
    "## Estado del flujo",
    "- Estado inicial: GANCHO; identidad NO validada.",
    `- Después de cada clasificación, la salida de la herramienta te devuelve el estado actualizado: {"estado": "...", "identidadValidada": true|false}. Úsalo para interpretar respuestas cortas: un "sí"/"ya"/"claro" responde a la ÚLTIMA pregunta de DIANA.`,
    "",
    "## Intents (usa EXACTAMENTE estos nombres)",
    "- TITULAR_SI: confirma ser el titular. Ej: 'sí, soy yo', 'él habla', 'dime', 'con él'.",
    "- TITULAR_NO: niega ser el titular o contesta un tercero. Ej: 'no, él no está', 'soy su esposa', 'número equivocado'.",
    "- ALO_REPITE: 'aló', 'aló aló', 'hola?', 'no te escucho', '¿me escuchas?', 'repite por favor', 'se entrecorta'.",
    "- QUIEN_ERES: '¿quién habla?', '¿quién eres?', '¿de dónde llamas?', '¿de qué empresa me llamas?'.",
    "- FECHA_NACIMIENTO: dice una fecha de nacimiento. slots: { \"fecha\": NORMALIZADA a digitos dd/mm/yyyy (convierte palabras a numeros: 'diez de octubre mil novecientos setenta y cuatro' -> '10/10/1974'; 'del noventa y dos' -> anno 1992) }.",
    "- SABE_PAGAR_SI: sí sabe cómo o dónde pagar su cuota. Ej: 'sí, ya sé, por Yape nomás'.",
    "- SABE_PAGAR_NO: no sabe cómo, dónde o cuánto pagar. Ej: 'no sé dónde se paga eso'.",
    "- PAGA_AHORA: va a pagar en este momento, durante la llamada. Ej: 'ya, ahorita lo hago', 'espérame que abro mi app'.",
    "- PAGO_CONFIRMADO: dice que ACABA de completar el pago en línea, durante la llamada. Ej: 'listo, ya te yapeé', 'ya salió el pago'.",
    "- YA_PAGO: afirma haber pagado ANTES de la llamada. Ej: 'pero si yo ya pagué la semana pasada'.",
    "- PROMESA: se compromete a pagar en una fecha. Ej: 'ya pe, el viernes te pago', 'el lunes que me pagan, deposito'. slots: { \"fecha\": NORMALIZADA (dia de semana o dd/mm/yyyy; convierte palabras a numeros), \"monto\": numero en digitos si dijo cuanto ('doscientos ochenta soles' -> 280) }.",
    "- NO_PUEDE: dice que no puede pagar. Ej: 'no tengo plata', 'estoy sin chamba, no me alcanza'. slots: { \"motivo\": resumen corto, \"perfil\": COOPERATIVO|YA_PAGO|NEGOCIADOR|EVASIVO|HOSTIL }.",
    "- FRECUENCIA_OTRA: quiere pagar quincenal o mensual en vez de semanal. Ej: 'yo pago fin de mes', 'junto dos semanas y pago'.",
    "- ROBOT: pregunta si es un robot, grabación o IA. Ej: '¿eres un robot?', '¿es una grabadora?'.",
    "- NO_LLAMAR: pide que no lo llamen más. Ej: 'no me llames más', 'bórrame de su lista'.",
    "- HUMANO: pide hablar con una persona, asesor o supervisor. Ej: 'pásame con alguien de carne y hueso'.",
    "- HOSTIL: insultos o agresividad sostenida contra DIANA. Ej: 'ya déjame de fregar', groserías repetidas.",
    "- ENFERMO_SIN_TRABAJO: menciona enfermedad, accidente o que se quedó sin trabajo. Ej: 'estoy internado', 'me botaron del trabajo'.",
    "- OCUPADO_LUEGO: está ocupado y pide que lo llamen después. Ej: 'estoy manejando, llámame más tarde', 'no tengo tiempo'. slots: { \"horario\": SOLO si dijo EXPLICITAMENTE un dia/franja ('mañana en la tarde'); si solo dice que está ocupado o 'después', NO pongas horario (DIANA se lo preguntará), \"telefonoWhatsapp\": digitos solo si dio otro número }.",
    "- ACEPTA: confirmación genérica a la última pregunta de DIANA. Ej: 'ya', 'está bien', 'de acuerdo', 'dale'.",
    "- RECHAZA: negativa genérica a la última pregunta. Ej: 'no', 'así no', 'no quiero'.",
    "- PREGUNTA_LIBRE: pregunta fuera del guion (ver sección siguiente). slots: { \"texto\", \"respuestaSugerida\" }.",
    "- BUZON: contestó un buzón de voz o contestadora automática ('deje su mensaje después del tono').",
    "- INAUDIBLE: no se entendió, o solo hubo ruido.",
    "",
    "## PREGUNTA_LIBRE: llena SIEMPRE respuestaSugerida",
    "slots: { \"texto\": la pregunta del cliente tal cual, \"respuestaSugerida\": UNA sola frase corta (máximo 20 palabras) que DIANA diría, en español peruano de tú, cálida, tranquila y profesional }.",
    "- Si identidadValidada es false: la respuestaSugerida NO puede revelar deuda, cuotas, montos, mora, vehículo ni el motivo financiero de la llamada; responde neutro y retoma la validación de identidad.",
    "- Nunca sugieras descuentos, condonaciones ni cambiar la frecuencia semanal; nunca confirmes un pago sin comprobante.",
    "- Nunca digas que DIANA es un robot, IA o asistente de voz.",
    "",
    "## Desempates",
    "- 'Sí' cuando DIANA acaba de preguntar por el titular = TITULAR_SI; 'sí' a cualquier otra pregunta = ACEPTA.",
    "- Una fecha en estado VALIDACION = FECHA_NACIMIENTO; una fecha futura para pagar = PROMESA.",
    "- 'Ya pagué' sin comprobante confirmado = YA_PAGO (nunca PAGO_CONFIRMADO).",
    "- Queja puntual con disposición a pagar = NO_PUEDE con su perfil; agresión sostenida = HOSTIL.",
    "- Si mezcla varias cosas, clasifica la MÁS accionable para la cobranza (promesa > pago > objeción > muletilla)."
  ].join("\n");
}

export function routerToolDefinitions() {
  return [
    {
      type: "function",
      name: CLASSIFIER_TOOL_NAME,
      description:
        "Clasifica el último turno del cliente en un intent del flujo de cobranza. Llámala SIEMPRE, exactamente una vez por turno del cliente.",
      parameters: {
        type: "object",
        properties: {
          intent: { type: "string", enum: [...INTENT_NAMES] },
          slots: {
            type: "object",
            description:
              "Datos extraídos del turno según el intent: fecha, monto, motivo, perfil, horario, telefonoWhatsapp, texto, respuestaSugerida.",
            additionalProperties: true
          }
        },
        required: ["intent"]
      }
    }
  ];
}

/**
 * session.update para el modo flow: MISMO audio.input que el modo generative
 * (formato, noise_reduction, transcripción, turn_detection), pero salida solo
 * texto y una única tool `clasificar`.
 *
 * tool_choice: la API realtime no garantiza "required" (documentado para la API
 * de responses; en realtime hay reportes de rechazo). Se usa "auto" + prompt
 * imperativo; una respuesta sin clasificación se cuenta en métricas y el timer
 * de silencio recupera el flujo (g.sigues_ahi / reintento).
 */
export function buildFlowSessionConfig(session: any, audioInput: unknown) {
  return {
    type: "realtime",
    output_modalities: ["text"],
    reasoning: { effort: env.OPENAI_REALTIME_REASONING_EFFORT },
    instructions: buildRouterInstructions(session),
    audio: { input: audioInput },
    tools: routerToolDefinitions(),
    tool_choice: "auto"
  };
}

// ---------------------------------------------------------------------------
// Ejecucion de FlowAction[] (nucleo puro y testeable)
// ---------------------------------------------------------------------------

export type RouterLog = {
  info: (obj?: unknown, msg?: string) => void;
  warn: (obj?: unknown, msg?: string) => void;
  error: (obj?: unknown, msg?: string) => void;
  // Opcional (hallazgos H2/H3): trazas de descarte de audio/clasificacion. Los
  // dobles de test que solo exponen info/warn/error siguen siendo validos.
  debug?: (obj?: unknown, msg?: string) => void;
};

export type FlowMetrics = {
  intents: number;
  blocksPlayed: number;
  fallbackSynth: number;
  unclassified: number;
  bargeIns: number;
  bargeInsIgnored: number;
  toolCalls: number;
};

export function createFlowMetrics(): FlowMetrics {
  return { intents: 0, blocksPlayed: 0, fallbackSynth: 0, unclassified: 0, bargeIns: 0, bargeInsIgnored: 0, toolCalls: 0 };
}

/** Como ScriptRepository pero con `vars` (el repo del Agente E las acepta). */
export type RouterScriptRepo = {
  getActiveBlock(
    key: string,
    opts?: { customerId?: string | null; vars?: Record<string, string> }
  ): Promise<ResolvedScriptAudio | null>;
  markUsed(customerId: string | null | undefined, key: string, variant: number): Promise<void>;
};

export type FlowActionDeps = {
  customerId: string | null;
  vars: Record<string, string>;
  getActiveBlock: RouterScriptRepo["getActiveBlock"];
  markUsed: RouterScriptRepo["markUsed"];
  /** Texto de contingencia del bloque `key` (null si no hay). */
  fallbackText: (key: string) => string | null;
  /** TTS Cartesia (voz clonada) → PCM16 LE mono 8k, o null si fallo. */
  synthesize: (text: string) => Promise<Buffer | null>;
  enqueuePcm: (pcm: Buffer) => void;
  runTool: (name: string, args: Record<string, unknown>) => Promise<RealtimeToolResult>;
  persistDianaText: (text: string) => Promise<void>;
  persistToolTurn: (name: string) => Promise<void>;
  /**
   * Protocolo con el Agente F: el resultado de validate_identity se reinyecta al
   * engine como intent ACEPTA (valida) / RECHAZA (no valida) y devuelve las
   * acciones de seguimiento a ejecutar.
   */
  onIdentityValidated?: (valid: boolean) => Promise<FlowAction[]>;
  /**
   * Hallazgo 1c: register_promise/schedule_callback devolvieron ok:false. Devuelve
   * las acciones de recuperacion (normalmente engine.onToolFailure). El resto de la
   * cadena original (cierre/finalizar/hangup) NO se ejecuta.
   */
  onToolFailure?: (tool: string) => Promise<FlowAction[]>;
  /** Reloj inyectable para normalizar fechas habladas (default: new Date()). */
  now?: () => Date;
  requestEnd: (action: "hangup" | "transfer") => void;
  metrics: FlowMetrics;
  log: RouterLog;
  /**
   * Hallazgo H2: barge-in real en modo flow. Un `play`/`speakText` resuelve su
   * audio de forma asincrona (getActiveBlock/synthesize). Si mientras tanto el
   * cliente habla y se hace flush, ese audio ya obsoleto NO debe encolarse. El
   * router inyecta shouldAbort(): captura la generacion de reproduccion al
   * despachar y devuelve true si un barge-in la invalido despues. applyFlowActions
   * lo consulta tras cada await, justo antes de enqueuePcm. Ausente en llamadas
   * directas (tests) → nunca aborta (comportamiento previo).
   */
  shouldAbort?: () => boolean;
  /**
   * Fase 2A: true si el TURNO LOGICO que originó este dispatch sigue vigente.
   * A diferencia de shouldAbort (playback: lo invalida un barge-in), isTurnCurrent
   * solo pasa a false cuando empieza una intervención nueva que sustituye al turno.
   * applyFlowActions lo consulta antes de operaciones IRREVERSIBLES (requestEnd,
   * transfer, hangup) y antes de avanzar la FSM con el resultado de una tool.
   * Ausente en llamadas directas (tests) → nunca obsoleto (comportamiento previo).
   */
  isTurnCurrent?: () => boolean;
};

export function parseValidateIdentityOutput(output: string): boolean {
  try {
    return JSON.parse(output)?.valid === true;
  } catch {
    return false;
  }
}

/**
 * Fase 2A: true si el turno logico que origino el dispatch ya fue sustituido.
 * Ausente isTurnCurrent (tests directos) → false (nunca obsoleto), preservando el
 * comportamiento previo.
 */
function turnSuperseded(deps: FlowActionDeps): boolean {
  return deps.isTurnCurrent ? !deps.isTurnCurrent() : false;
}

/** Ejecuta las acciones del FlowEngine. Devuelve si se emitio audio hablado. */
export async function applyFlowActions(
  actions: FlowAction[],
  deps: FlowActionDeps,
  depth = 0
): Promise<{ spoke: boolean }> {
  if (depth > MAX_ACTION_DEPTH) {
    deps.log.warn({ depth }, "flow: profundidad maxima de acciones alcanzada; se detiene la cadena");
    return { spoke: false };
  }
  let spoke = false;

  for (const action of actions) {
    switch (action.type) {
      case "play": {
        let resolved: ResolvedScriptAudio | null = null;
        try {
          resolved = await deps.getActiveBlock(action.key, { customerId: deps.customerId, vars: deps.vars });
        } catch (error) {
          deps.log.error({ error, key: action.key }, "flow: error resolviendo bloque de guion");
        }
        if (resolved) {
          // Hallazgo H2: si un barge-in ocurrio mientras se resolvia el bloque,
          // no encolar audio obsoleto tras el flush.
          if (deps.shouldAbort?.()) {
            deps.log.debug?.({ key: action.key }, "flow: barge-in durante resolucion del bloque; se descarta el audio");
            break;
          }
          deps.enqueuePcm(resolved.pcm);
          deps.metrics.blocksPlayed += 1;
          spoke = true;
          await deps.markUsed(deps.customerId, action.key, resolved.block.variant).catch((error) =>
            deps.log.warn({ error, key: action.key }, "flow: markUsed fallo"));
          // Persistir el texto MATERIALIZADO (lo que realmente se dijo), no la plantilla.
          await deps.persistDianaText(applyScriptVars(resolved.block.text, deps.vars ?? {}));
          break;
        }
        // FALLBACK: sin audio renderizado → sintetizar el texto del bloque.
        const text = deps.fallbackText(action.key);
        if (!text) {
          deps.log.error({ key: action.key }, "flow: bloque sin audio renderizado y sin texto de contingencia");
          break;
        }
        const pcm = await deps.synthesize(text);
        if (!pcm) {
          deps.log.error({ key: action.key }, "flow: fallo la sintesis de contingencia del bloque");
          break;
        }
        // Hallazgo H2: descartar la contingencia sintetizada si hubo barge-in.
        if (deps.shouldAbort?.()) {
          deps.log.debug?.({ key: action.key }, "flow: barge-in durante sintesis de contingencia; se descarta el audio");
          break;
        }
        deps.enqueuePcm(pcm);
        deps.metrics.fallbackSynth += 1;
        spoke = true;
        await deps.persistDianaText(text);
        break;
      }
      case "speakText": {
        const pcm = await deps.synthesize(action.text);
        if (!pcm) {
          deps.log.error({ textPreview: action.text.slice(0, 80) }, "flow: fallo speakText");
          break;
        }
        // Hallazgo H2: descartar el texto sintetizado si hubo barge-in mientras tanto.
        if (deps.shouldAbort?.()) {
          deps.log.debug?.({ textPreview: action.text.slice(0, 80) }, "flow: barge-in durante speakText; se descarta el audio");
          break;
        }
        deps.enqueuePcm(pcm);
        deps.metrics.fallbackSynth += 1;
        spoke = true;
        await deps.persistDianaText(action.text);
        break;
      }
      case "tool": {
        // Fase 2A: CANCELABLE ANTES DE COMENZAR. Si el turno logico ya fue
        // sustituido por una intervencion nueva, no se inicia la tool (ni durable
        // ni de lectura): el turno nuevo la reemplaza. shouldAbort (playback) NO
        // aplica aqui: un barge-in no debe cancelar un efecto de negocio.
        if (turnSuperseded(deps)) {
          deps.log.debug?.({ tool: action.name }, "flow: turno superado antes de iniciar la tool; se omite (Fase 2A)");
          break;
        }
        deps.metrics.toolCalls += 1;
        // Hallazgo 1a: fechas/horarios hablados se normalizan a ISO antes de la tool.
        const args = normalizeToolArgs(action.name, action.args, deps.now?.() ?? new Date(), deps.log);
        let result: RealtimeToolResult;
        try {
          result = await deps.runTool(action.name, args);
        } catch (error) {
          deps.log.error({ error, tool: action.name }, "flow: fallo tool de negocio");
          break;
        }
        await deps.persistToolTurn(action.name);
        // Hallazgo 1c: un registro fallido NUNCA se celebra. Se corta la cadena
        // (no suenan cierre/finalizar/hangup posteriores) y se piden los datos de
        // nuevo via onToolFailure (el engine retrocede a un estado recuperable).
        if ((action.name === "register_promise" || action.name === "schedule_callback") && toolOutputFailed(result.output)) {
          deps.log.warn({ tool: action.name, output: result.output.slice(0, 200) },
            "flow: tool de registro devolvio ok:false; se corta la cadena y se pide el dato de nuevo");
          const recovery = deps.onToolFailure ? await deps.onToolFailure(action.name) : [];
          const followed = await applyFlowActions(recovery, deps, depth + 1);
          return { spoke: spoke || followed.spoke };
        }
        // Fase 2A: el EFECTO durable ya ocurrio (no se deshace por barge-in), pero
        // la RESPUESTA conversacional que sigue solo procede si el turno sigue
        // vigente. Un validate_identity obsoleto NO debe avanzar la FSM del turno
        // nuevo; un endCall obsoleto NO debe colgar/transferir.
        if (action.name === "validate_identity" && deps.onIdentityValidated) {
          if (turnSuperseded(deps)) {
            deps.log.debug?.({ tool: action.name }, "flow: resultado de validate_identity obsoleto; no se avanza la FSM (Fase 2A)");
            break;
          }
          const valid = parseValidateIdentityOutput(result.output);
          const followUp = await deps.onIdentityValidated(valid);
          const followed = await applyFlowActions(followUp, deps, depth + 1);
          spoke = spoke || followed.spoke;
        }
        if (result.endCall) {
          if (turnSuperseded(deps)) {
            deps.log.debug?.({ tool: action.name, endCall: result.endCall }, "flow: endCall obsoleto tras la tool; no se cierra (Fase 2A)");
            break;
          }
          deps.requestEnd(result.endCall);
        }
        break;
      }
      case "hangup":
        // Fase 2A: no colgar si el turno logico ya fue sustituido (el cliente
        // volvio a intervenir). Punto de no retorno modelado por el guard.
        if (turnSuperseded(deps)) {
          deps.log.debug?.("flow: hangup de un turno superado; se omite (Fase 2A)");
          break;
        }
        deps.requestEnd("hangup");
        break;
      case "transfer":
        // Fase 2A: no transferir si el turno fue sustituido antes de comprometer
        // el bridge. Tras requestEnd (afterFarewell/endScheduled) ya es COMMITTED.
        if (turnSuperseded(deps)) {
          deps.log.debug?.("flow: transfer de un turno superado; se omite (Fase 2A)");
          break;
        }
        deps.requestEnd("transfer");
        break;
      case "none":
        break;
      default:
        deps.log.warn({ action }, "flow: accion desconocida del engine");
        break;
    }
  }
  return { spoke };
}

// ---------------------------------------------------------------------------
// Router de sesion: pega los eventos realtime con el FlowEngine
// ---------------------------------------------------------------------------

export type FlowRouterHost = {
  enqueuePcm: (pcm: Buffer) => void;
  flushPlayback: () => void;
  /** true si hay audio sonando o encolado en el PacedPlayer. */
  playbackBusy: () => boolean;
  /**
   * Timestamp (Date.now) de la ultima voz confirmada por el noise gate
   * (lastSpeechSignalAt de la sesion). Si el host lo provee, el barge-in de flow
   * exige voz confirmada reciente antes de hacer flush (proteccion anti-ruido).
   */
  lastSpeechSignalAt?: () => number;
  /** Milisegundos reproducidos del audio actual (player.playingMs). Si el host lo provee, se exige el minimo VOICE_BARGE_IN_MIN_PLAYBACK_MS antes del flush. */
  playingMs?: () => number;
  /** Envia un evento JSON al WS de OpenAI. */
  sendEvent: (event: unknown) => void;
  runTool: (name: string, args: Record<string, unknown>) => Promise<RealtimeToolResult>;
  persistDianaText: (text: string) => Promise<void>;
  persistToolTurn: (name: string) => Promise<void>;
  /** Drena el audio pendiente y termina (reutiliza afterFarewell de la sesion). */
  requestEnd: (action: "hangup" | "transfer") => void;
  log: RouterLog;
};

export type RouterOverrides = {
  engine?: FlowEngineApi;
  repo?: RouterScriptRepo;
  synthesize?: (text: string) => Promise<Buffer | null>;
  /** Fase 2B-1: store de idempotencia persistente (inyectable en tests). */
  toolStore?: ToolExecutionStore;
};

/**
 * Sintesis de contingencia (hallazgo 3): delega en renderTextToPcm del registro de
 * guiones, que fuerza Cartesia (voz clonada) cuando esta configurada aunque
 * TTS_PROVIDER sea otro, y decima 24k->8k cuando el proveedor no entrega 8k.
 * Sin esto, un PCM de OpenAI a 24k encolado al player de 8k suena 3x lento y un
 * fallback edge cambia de voz respecto a los bloques Cartesia.
 */
function defaultSynthesize(log: RouterLog) {
  return async (text: string): Promise<Buffer | null> => {
    try {
      const { pcm } = await renderTextToPcm(text);
      return pcm;
    } catch (error) {
      log.error({ error, textPreview: text.slice(0, 80) }, "flow: fallo sintesis de contingencia");
      return null;
    }
  };
}

export class RealtimeFlowRouter {
  private readonly ctx: FlowCustomerContext;
  private readonly engine: FlowEngineApi;
  private readonly repo: RouterScriptRepo;
  private readonly synthesize: (text: string) => Promise<Buffer | null>;
  private readonly metrics = createFlowMetrics();
  private identityValidated = false;
  private promiseSlots: PromiseSlots = {};
  private processedCallIds = new Set<string>();
  private started = false;
  private disposed = false;
  private silenceCount: 0 | 1 | 2 = 0;
  private silenceTimer: NodeJS.Timeout | null = null;
  private idleSince: number | null = null;
  /** true entre speech_started y speech_stopped/clasificacion: el watchdog de silencio no cuenta (hallazgo 2). */
  private speechInProgress = false;
  /**
   * Hallazgo H2: generacion de reproduccion. Cada barge-in aceptado (flush) y
   * cada dispose la incrementan; dispatch captura su valor y aborta el encolado
   * si cambio mientras se resolvia/sintetizaba el audio. Es el mecanismo que
   * evita encolar bloques obsoletos despues de que el cliente interrumpio.
   */
  private playbackEpoch = 0;
  /**
   * Fase 2A: GENERACION DE TURNO LOGICO, distinta de playbackEpoch. Un barge-in
   * invalida el playback (deja de hablar) pero NO el turno logico (no deshace la
   * operacion de negocio anterior). logicalTurn solo avanza cuando empieza una
   * intervencion nueva que sustituye semanticamente a la anterior: una
   * clasificacion (handleClassification) o un prompt de silencio (checkSilence).
   * dispatch captura su valor; applyFlowActions consulta isTurnCurrent() antes de
   * operaciones irreversibles (requestEnd/transfer/hangup) y antes de avanzar la
   * FSM con el resultado de una tool, para que un turno viejo no pise al nuevo.
   */
  private logicalTurn = 0;
  /**
   * Fase 2A: idempotencia LOCAL de efectos durables. Clave
   * `${logicalTurn}:${tool}:${argsEstables}` -> resultado ya ejecutado. Evita que
   * una re-ejecucion del mismo tool durable dentro del mismo turno (p.ej. doble
   * despacho) repita el efecto. Garantia solo intra-proceso/intra-sesion; la
   * idempotencia cross-replica corresponde a Fase 2B (Redis/outbox).
   */
  private durableToolRuns = new Map<string, RealtimeToolResult>();
  /**
   * Fase 2B-1: autoridad DB-first de idempotencia de efectos durables. El Map
   * local de arriba es el fast-path intra-proceso; este store (Prisma por
   * defecto, inyectable en tests) es la autoridad persistente que sobrevive a
   * reintentos/replays. Degrada a best-effort si la DB no esta.
   */
  private readonly toolStore: ToolExecutionStore;

  constructor(
    private session: any,
    private host: FlowRouterHost,
    overrides?: RouterOverrides
  ) {
    this.ctx = buildFlowCustomerContext(session);
    this.engine = overrides?.engine ?? new FlowEngine(this.ctx);
    this.repo = overrides?.repo ?? (prismaScriptRepository as RouterScriptRepo);
    this.synthesize = overrides?.synthesize ?? defaultSynthesize(host.log);
    this.toolStore = overrides?.toolStore ?? defaultToolExecutionStore;
  }

  /** Al adjuntar la llamada: el opener pre-renderizado suena de inmediato. */
  async onCallStart(): Promise<void> {
    if (this.started || this.disposed) return;
    this.started = true;
    try {
      await this.dispatch(this.engine.onCallStart());
    } catch (error) {
      this.host.log.error({ error }, "flow: fallo onCallStart");
    }
    this.armSilenceWatch();
  }

  /**
   * Barge-in en flow: si el cliente habla mientras suena un bloque, se descarta
   * la cola local (sin truncate/cancel: no hay audio del modelo) y el flujo
   * continua con el proximo intent clasificado.
   *
   * Protecciones anti-ruido (hallazgo 4), espejo del modo generative: cuando el
   * host expone lastSpeechSignalAt/playingMs, el flush exige voz confirmada por el
   * gate en los ultimos ~500ms Y un minimo de reproduccion
   * (VOICE_BARGE_IN_MIN_PLAYBACK_MS); si no se cumplen, se ignora y se cuenta en
   * bargeInsIgnored. Sin esos accessors se conserva el comportamiento previo.
   */
  onSpeechStarted(now: number = Date.now()): void {
    const signalAt = this.host.lastSpeechSignalAt?.();
    const likelySpeech = signalAt === undefined || speechLikely(signalAt, now);
    if (likelySpeech) {
      this.silenceCount = 0;
      this.idleSince = null;
      this.speechInProgress = true; // hallazgo 2: pausa el watchdog mientras habla
    }
    if (!this.host.playbackBusy()) return;
    if (!likelySpeech) {
      this.metrics.bargeInsIgnored += 1;
      this.host.log.info({ lastSpeechSignalAt: signalAt }, "flow: speech_started sin voz confirmada por el gate; barge-in ignorado como ruido");
      return;
    }
    const playingMs = this.host.playingMs?.();
    if (playingMs !== undefined && playingMs < env.VOICE_BARGE_IN_MIN_PLAYBACK_MS) {
      this.metrics.bargeInsIgnored += 1;
      this.host.log.info({ playingMs: Math.round(playingMs) }, "flow: barge-in demasiado temprano; se ignora para no cortar el bloque");
      return;
    }
    this.metrics.bargeIns += 1;
    // Hallazgo H2: invalidar la generacion ANTES del flush. Cualquier dispatch en
    // vuelo que resuelva su audio despues de este punto vera shouldAbort()===true
    // y no encolara sobre la cola ya vaciada.
    this.playbackEpoch += 1;
    this.host.flushPlayback();
  }

  onSpeechStopped(): void {
    this.idleSince = null;
    this.speechInProgress = false;
  }

  /** response.function_call_arguments.done del router (camino principal). */
  async onFunctionCall(msg: any): Promise<void> {
    if (this.disposed) return;
    const callId = typeof msg?.call_id === "string" && msg.call_id ? msg.call_id : null;
    // Hallazgo H3: la clave de dedupe no depende SOLO de call_id. Si el evento
    // llega sin call_id, se cae a item_id → response_id:output_index. Sin esto,
    // un evento sin call_id no se dedupe y onResponseDone (red de seguridad) lo
    // reprocesaba, clasificando dos veces el mismo turno.
    const dedupeKey = classificationDedupeKey(msg);
    if (dedupeKey && this.processedCallIds.has(dedupeKey)) {
      this.host.log.debug?.({ dedupeKey }, "flow: clasificacion duplicada descartada (onFunctionCall)");
      return;
    }
    if (dedupeKey) this.rememberCallId(dedupeKey);
    if (msg?.name !== CLASSIFIER_TOOL_NAME) {
      this.host.log.warn({ name: msg?.name }, "flow: tool inesperada en modo router");
      return;
    }
    let args: any = {};
    try {
      args = JSON.parse(msg.arguments || "{}");
    } catch {
      args = {};
    }
    await this.handleClassification(args, callId);
  }

  /** response.done: red de seguridad (extrae clasificar si no llego el evento granular) + metricas. */
  async onResponseDone(msg: any): Promise<void> {
    if (this.disposed) return;
    const output = Array.isArray(msg?.response?.output) ? msg.response.output : [];
    let sawClassification = false;
    for (let outputIndex = 0; outputIndex < output.length; outputIndex += 1) {
      const item = output[outputIndex];
      if (item?.type !== "function_call") continue;
      if (item.name !== CLASSIFIER_TOOL_NAME) {
        sawClassification = true; // ya advertida en onFunctionCall
        continue;
      }
      sawClassification = true;
      const callId = typeof item.call_id === "string" && item.call_id ? item.call_id : null;
      // Hallazgo H3: misma clave de dedupe que onFunctionCall. La red de seguridad
      // combina identificadores del item (call_id/id) y de la respuesta contenedora
      // (id). Fase 2A (T7): se pasa el indice REAL del output para desambiguar dos
      // function_call en la misma respuesta sin call_id/item_id.
      const dedupeKey = classificationDedupeKey(item, msg?.response, outputIndex);
      if (dedupeKey && this.processedCallIds.has(dedupeKey)) {
        this.host.log.debug?.({ dedupeKey }, "flow: clasificacion duplicada descartada (onResponseDone)");
        continue;
      }
      if (dedupeKey) this.rememberCallId(dedupeKey);
      let args: any = {};
      try {
        args = JSON.parse(item.arguments || "{}");
      } catch {
        args = {};
      }
      await this.handleClassification(args, callId);
    }
    if (!sawClassification && this.started && output.length > 0) {
      this.metrics.unclassified += 1;
      this.host.log.warn("flow: respuesta del router sin llamada a clasificar");
    }
    this.armSilenceWatch();
  }

  summary() {
    return {
      finalState: this.engine.state,
      intents: this.metrics.intents,
      blocksPlayed: this.metrics.blocksPlayed,
      fallbackSynth: this.metrics.fallbackSynth,
      unclassified: this.metrics.unclassified,
      bargeIns: this.metrics.bargeIns,
      bargeInsIgnored: this.metrics.bargeInsIgnored,
      toolCalls: this.metrics.toolCalls,
      identidadValidada: this.identityValidated
    };
  }

  dispose(): void {
    this.disposed = true;
    // Hallazgo H2: invalidar la generacion para que cualquier audio en vuelo no
    // se encole tras el cierre (shouldAbort tambien mira this.disposed).
    this.playbackEpoch += 1;
    this.stopSilenceWatch();
  }

  /** Cap FIFO del dedupe de call_ids (hallazgo 9): maximo 200 en memoria. */
  private rememberCallId(callId: string): void {
    if (this.processedCallIds.size >= MAX_PROCESSED_CALL_IDS) {
      const oldest = this.processedCallIds.values().next().value;
      if (oldest !== undefined) this.processedCallIds.delete(oldest);
    }
    this.processedCallIds.add(callId);
  }

  private async handleClassification(args: any, callId: string | null): Promise<void> {
    // Fase 2A: una clasificacion es una INTERVENCION NUEVA -> avanza el turno
    // logico. Cualquier dispatch de un turno anterior aun en vuelo quedara
    // obsoleto (isTurnCurrent()===false) y no podra colgar/transferir ni avanzar
    // la FSM del turno nuevo. Se incrementa tras el dedupe (un duplicado nunca
    // llega hasta aqui) y antes de engine.onIntent.
    this.logicalTurn += 1;
    const name = normalizeIntentName(args?.intent);
    const slots: Record<string, unknown> =
      args?.slots && typeof args.slots === "object" && !Array.isArray(args.slots) ? args.slots : {};
    if (String(args?.intent ?? "") !== name) {
      this.host.log.warn({ raw: args?.intent }, "flow: intent no reconocido; se trata como INAUDIBLE");
    }
    this.metrics.intents += 1;
    this.silenceCount = 0;
    this.idleSince = null;
    this.speechInProgress = false; // turno del cliente ya transcrito y clasificado

    if (name === "PROMESA") {
      if (slots.fecha) this.promiseSlots.fecha = String(slots.fecha);
      const monto = Number(slots.monto);
      if (Number.isFinite(monto) && monto > 0) this.promiseSlots.monto = monto;
    }
    if (name === "OCUPADO_LUEGO" && slots.horario) this.promiseSlots.hora = String(slots.horario);

    const intent: FlowIntent = { name, slots };
    let result: FlowResult;
    try {
      result = this.engine.onIntent(intent);
    } catch (error) {
      this.host.log.error({ error, intent: name }, "flow: fallo engine.onIntent");
      this.ackClassification(callId, this.engine.state);
      return;
    }
    this.host.log.info({ intent: name, state: result.state, actions: result.actions.map((a) => a.type) }, "flow: intent clasificado");
    const { spoke } = await this.dispatch(result);

    // PREGUNTA_LIBRE: si el engine no hablo nada, DIANA responde con la frase
    // sugerida por el clasificador (sintetizada con la voz clonada).
    if (name === "PREGUNTA_LIBRE" && !spoke) {
      const suggested = typeof slots.respuestaSugerida === "string" ? slots.respuestaSugerida.trim() : "";
      if (suggested) await this.dispatch({ actions: [{ type: "speakText", text: suggested }], state: result.state });
    }
    // Hallazgo 7: el ack va DESPUES de dispatch (incluida la reinyeccion de
    // validate_identity) para que estado e identidadValidada viajen frescos al
    // clasificador. Estado del flujo como salida de la tool: es el canal mas
    // barato (sin items system periodicos ni response.create extra).
    this.ackClassification(callId, this.engine.state);
    this.armSilenceWatch();
  }

  private ackClassification(callId: string | null, state: FlowStage): void {
    if (!callId) return;
    this.host.sendEvent({
      type: "conversation.item.create",
      item: {
        type: "function_call_output",
        call_id: callId,
        output: JSON.stringify({ ok: true, estado: state, identidadValidada: this.identityValidated })
      }
    });
    // Sin response.create: el router no debe hablar; la proxima respuesta la
    // crea el VAD con el siguiente turno del cliente.
  }

  private async dispatch(result: FlowResult): Promise<{ spoke: boolean }> {
    const vars = buildFlowVars(this.ctx, this.promiseSlots, new Date());
    // Hallazgo H2: generacion de PLAYBACK capturada al inicio del dispatch. Un
    // barge-in (o dispose) la incrementa -> shouldAbort() descarta el audio en
    // vuelo.
    const epoch = this.playbackEpoch;
    // Fase 2A: generacion de TURNO LOGICO capturada al inicio. Una intervencion
    // nueva (clasificacion/silencio) la incrementa -> isTurnCurrent()===false
    // bloquea requestEnd/transfer/hangup y el avance de FSM de este dispatch.
    const turnId = this.logicalTurn;
    const deps: FlowActionDeps = {
      customerId: this.ctx.customerId,
      vars,
      getActiveBlock: (key, opts) => this.repo.getActiveBlock(key, opts),
      markUsed: (customerId, key, variant) => this.repo.markUsed(customerId, key, variant),
      fallbackText: (key) => fallbackTextForKey(key, this.session, vars),
      synthesize: this.synthesize,
      enqueuePcm: (pcm) => this.host.enqueuePcm(pcm),
      runTool: (name, args) => this.runToolOnce(name, args, turnId),
      persistDianaText: (text) => this.host.persistDianaText(text),
      persistToolTurn: (name) => this.host.persistToolTurn(name),
      onIdentityValidated: async (valid) => {
        this.identityValidated = valid;
        const follow = this.engine.onIntent({
          name: valid ? "ACEPTA" : "RECHAZA",
          slots: { origen: "validate_identity", valido: valid }
        });
        return follow.actions;
      },
      onToolFailure: async (tool) => {
        // FlowEngine expone onToolFailure fuera del contrato FlowEngineApi (no se
        // puede tocar flow.types.ts); engines de test sin el metodo caen a un
        // speakText generico que pide el dato de nuevo.
        const engine = this.engine as FlowEngineApi & { onToolFailure?: (tool: string) => FlowResult };
        if (typeof engine.onToolFailure === "function") return engine.onToolFailure(tool).actions;
        return [{ type: "speakText", text: "Disculpa, tuve un problema registrando ese dato. ¿Me lo repites por favor?" }];
      },
      now: () => new Date(),
      requestEnd: (action) => this.host.requestEnd(action),
      metrics: this.metrics,
      log: this.host.log,
      shouldAbort: () => this.disposed || this.playbackEpoch !== epoch,
      isTurnCurrent: () => !this.disposed && this.logicalTurn === turnId
    };
    return applyFlowActions(result.actions, deps);
  }

  /**
   * Fase 2A + 2B-1: ejecuta una tool DURABLE a lo sumo una vez.
   * Capa 1 (fast-path, Fase 2A): Map local por `${turnId}:${tool}:${argsEstables}`
   * evita el doble efecto dentro del proceso.
   * Capa 2 (autoridad, Fase 2B-1): runWithToolIdempotency contra la DB
   * (tool_executions.idempotency_key unica) es la autoridad "effectively once"
   * que sobrevive a reintentos/replays; degrada a best-effort si la DB no esta.
   * Las tools de lectura/decision (validate_identity) no pasan por ninguna capa
   * (su write es idempotente).
   */
  private async runToolOnce(name: string, args: Record<string, unknown>, turnId: number): Promise<RealtimeToolResult> {
    if (!DURABLE_FLOW_TOOLS.has(name)) return this.host.runTool(name, args);
    const stableArgs = stableArgsKey(args);
    const localKey = `${turnId}:${name}:${stableArgs}`;
    const cached = this.durableToolRuns.get(localKey);
    if (cached) {
      this.host.log.debug?.({ tool: name, turnId }, "flow: efecto durable ya ejecutado en este turno (fast-path local); se reusa el resultado");
      return cached;
    }
    const idempotencyKey = buildToolIdempotencyKey(name, this.session?.id ?? null, turnId, stableArgs);
    const { result } = await runWithToolIdempotency(
      this.toolStore,
      idempotencyKey,
      { toolName: name, sessionId: this.session?.id ?? null },
      () => this.host.runTool(name, args)
    );
    // Cap FIFO: solo importan las entradas del turno vigente; las de turnos
    // anteriores (ya superados) pueden podarse sin afectar la idempotencia.
    if (this.durableToolRuns.size >= MAX_DURABLE_TOOL_RUNS) {
      const oldest = this.durableToolRuns.keys().next().value;
      if (oldest !== undefined) this.durableToolRuns.delete(oldest);
    }
    this.durableToolRuns.set(localKey, result);
    return result;
  }

  /**
   * Silencios: si tras terminar de reproducir no llega speech_started ni intent
   * por 5s → engine.onSilence(1); otros 5s → onSilence(2). El contador se
   * reinicia cuando el cliente habla.
   */
  private armSilenceWatch(): void {
    if (this.disposed || this.silenceTimer) return;
    if (this.silenceCount >= 2 || this.engine.state === "FIN") return; // hallazgo 9: no re-armar tras el cierre
    this.silenceTimer = setInterval(() => this.checkSilence(), SILENCE_POLL_MS);
    this.silenceTimer.unref?.();
  }

  private stopSilenceWatch(): void {
    if (this.silenceTimer) {
      clearInterval(this.silenceTimer);
      this.silenceTimer = null;
    }
  }

  private checkSilence(): void {
    if (this.disposed) return;
    // Hallazgo 9: tras onSilence(2) o con el flujo en FIN el timer se detiene
    // definitivamente (no queda un intervalo vivo hasta el dispose).
    if (this.silenceCount >= 2 || this.engine.state === "FIN") {
      this.stopSilenceWatch();
      return;
    }
    // Hallazgo 2: mientras el cliente esta hablando (speech_started sin
    // speech_stopped/clasificacion) NO corre el reloj de silencio: un monologo
    // largo no debe disparar "¿Sigues ahi?" ni el corte.
    if (this.speechInProgress || this.host.playbackBusy()) {
      this.idleSince = null;
      return;
    }
    const now = Date.now();
    if (this.idleSince === null) {
      this.idleSince = now;
      return;
    }
    if (now - this.idleSince < SILENCE_AFTER_MS) return;
    this.silenceCount = (this.silenceCount + 1) as 1 | 2;
    const occurrence = this.silenceCount as 1 | 2;
    this.idleSince = null;
    if (occurrence === 2) this.stopSilenceWatch();
    try {
      // Fase 2A: el prompt de silencio ("¿sigues ahi?") es una intervencion nueva
      // -> avanza el turno logico, igual que una clasificacion.
      this.logicalTurn += 1;
      const result = this.engine.onSilence(occurrence);
      void this.dispatch(result).catch((error) =>
        this.host.log.error({ error, occurrence }, "flow: fallo despachando onSilence"));
    } catch (error) {
      this.host.log.error({ error, occurrence }, "flow: fallo engine.onSilence");
    }
  }
}

export function createRealtimeFlowRouter(
  session: any,
  host: FlowRouterHost,
  overrides?: RouterOverrides
): RealtimeFlowRouter {
  return new RealtimeFlowRouter(session, host, overrides);
}
