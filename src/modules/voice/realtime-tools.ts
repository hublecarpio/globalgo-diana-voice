import type { Prisma } from "@prisma/client";
import { prisma } from "../../config/database.js";
import { env } from "../../config/env.js";
import { logger } from "../../config/logger.js";
import { spokenCount, spokenSoles } from "../conversation/spoken-money.js";
import { getStageStrategy } from "../conversation/stage.strategy.js";
import type { CustomerSnapshot } from "../customers/customer.types.js";
import { shouldUseTrustVote } from "../promises/promise.rules.js";
import { renderAgentPrompt } from "../voiceapi/voice-api.service.js";
import { executeToolAction } from "./voice-orchestrator.service.js";
import type { DianaToolAction } from "./voice.types.js";

export async function loadRealtimeSession(sessionId: string) {
  const session = await prisma.voiceSession.findUnique({
    where: { id: sessionId },
    include: {
      customer: {
        include: {
          calls: {
            where: { endedAt: { not: null } },
            orderBy: { createdAt: "desc" },
            take: 3,
            select: {
              summary: true,
              callResult: true,
              detectedIntent: true,
              detectedProfile: true,
              nonPaymentReason: true,
              nextAction: true,
              createdAt: true
            }
          },
          promises: {
            orderBy: { createdAt: "desc" },
            take: 3,
            select: { amount: true, promisedDate: true, status: true, notes: true, createdAt: true }
          }
        }
      },
      call: true,
      turns: { orderBy: { createdAt: "asc" } }
    }
  });
  // Voice API: si la sesion nacio de POST /v1/calls, adjuntar el agente custom.
  // Con apiAgent presente, prompt y tools son los del agente (no cobranzas).
  const apiAgentId = (session?.metadata as any)?.apiAgentId;
  if (session && apiAgentId) {
    const apiAgent = await prisma.apiAgent.findUnique({ where: { id: String(apiAgentId) } }).catch(() => null);
    if (apiAgent) (session as any).apiAgent = apiAgent;
  }
  return session;
}

function toSnapshot(customer: any): CustomerSnapshot {
  return {
    id: customer.id,
    dni: customer.dni,
    fullName: customer.fullName,
    birthDate: customer.birthDate,
    phonePrimary: customer.phonePrimary,
    phoneWhatsapp: customer.phoneWhatsapp,
    vehicleModel: customer.vehicleModel,
    currentOverdueInstallments: customer.currentOverdueInstallments,
    weeklyInstallmentAmount: customer.weeklyInstallmentAmount?.toString?.() ?? customer.weeklyInstallmentAmount,
    totalOverdueAmount: customer.totalOverdueAmount?.toString?.() ?? customer.totalOverdueAmount,
    delinquencyStage: customer.delinquencyStage,
    lastPaymentDate: customer.lastPaymentDate,
    brokenPromisesCount: customer.brokenPromisesCount,
    trustVoteUsed: customer.trustVoteUsed,
    doNotCall: customer.doNotCall,
    askedIfRobot: customer.askedIfRobot
  };
}

export type RealtimeSpeechMode = "DOCUMENT_STRICT" | "NAME_ONLY_DEMO";

function firstNameOf(fullName: string) {
  return fullName.trim().split(/\s+/)[0] || fullName;
}

function spokenNameOf(fullName: string) {
  const parts = fullName.trim().split(/\s+/).filter(Boolean);
  const firstName = parts[0] || fullName;
  const lastName = parts.length > 1 ? parts[parts.length - 1] : "";
  if (/^iam$/i.test(firstName)) return lastName ? `señor ${lastName}` : "Yam";
  return firstName;
}

function pronunciationNotes(fullName: string) {
  const firstName = firstNameOf(fullName);
  if (/^iam$/i.test(firstName)) {
    return [
      "- Pronunciacion obligatoria: el nombre Iam NO se lee como 'aiam'.",
      "- Para sonar natural, llama al cliente 'señor Carpio' o 'Carpio'.",
      "- Si alguna vez dices Iam, pronuncialo como 'Yam', una sola silaba."
    ].join("\n");
  }
  return "- Pronuncia el nombre en español latino, sin leerlo como ingles.";
}

export function getRealtimeSpeechMode(session: any): RealtimeSpeechMode {
  const metadata = session?.metadata;
  if (metadata && typeof metadata === "object" && !Array.isArray(metadata) && metadata.speechMode === "NAME_ONLY_DEMO") {
    return "NAME_ONLY_DEMO";
  }
  return "DOCUMENT_STRICT";
}

export function buildRealtimeGreetingInstructions(session: any): string {
  const customer = session?.customer;
  if (!customer) return "Pregunta en una frase corta si hablas con el titular y no reveles informacion financiera.";
  const data = toSnapshot(customer);
  if (getRealtimeSpeechMode(session) === "NAME_ONLY_DEMO") {
    const firstName = spokenNameOf(data.fullName);
    return [
      `Di exactamente esta frase, de corrido y sin pausas largas: "Hola ${firstName}?"`,
      "No pidas fecha de nacimiento en el saludo.",
      "No digas Soy Diana ni Global Go en el saludo inicial.",
      "Espera la respuesta antes de mencionar cuotas o monto."
    ].join(" ");
  }
  const strategy = getStageStrategy(data);
  return [
    `Di exactamente este gancho del documento, de corrido y sin pausas largas: "${strategy.opener}"`,
    "Espera la respuesta del cliente.",
    `Si acepta continuar, el siguiente bloque exacto es: "${strategy.identityPrompt}"`,
    "No menciones cuotas, monto, deuda ni mora antes de validar la fecha de nacimiento.",
    "Si responde alo o pregunta quien habla, no saltes al cobro: completa el gancho y luego valida identidad."
  ].join(" ");
}

const ROBOT_ANSWER = "Soy Diana de Global Go; te puedo ayudar con esta gestion, y si prefieres te paso con una persona del equipo";

// Mismo texto literal que usa el provider mock (voice-provider.ts) para el cierre por datos cruzados.
const CROSSED_DATA_CLOSE = "Disculpa la molestia, parece que tengo los datos cruzados. Voy a verificar y te contacto luego.";

function refScript(objective: string, script?: string) {
  if (!script) return `- ${objective}.`;
  return `- ${objective}. Ejemplo de referencia, dilo con tus palabras sin cambiar hechos, montos ni compromisos: "${script}"`;
}

function literalBlock(condition: string, script?: string) {
  if (!script) return `- ${condition}.`;
  return `- ${condition}. Di este bloque tal cual, solo con los datos ya reemplazados: "${script}"`;
}

function buildPersonaSection(fullName: string) {
  return [
    "# Eres Diana de Global Go",
    "Trabajas en el equipo de gestion de creditos vehiculares con cuotas semanales. Hablas en español peruano de tu, como una asesora calida, tranquila y profesional.",
    "",
    "## Como suenas",
    "- Frases cortas, 1 o 2 por turno; si el cliente habla mucho, responde con una sola frase.",
    "- Entonacion conversacional: sube un poco en preguntas, baja en cierres, y muestra empatia real cuando el cliente da un motivo.",
    "- Micro-reacciones humanas cuando calce: 'ya', 'claro', 'te entiendo', 'mira', 'a ver', sin abusar.",
    "- Voz emocional peruana, cercana y respirada, con variacion natural de energia; nada de tono plano de IVR ni locutora.",
    "- Ritmo telefonico natural: sin pausas marcadas entre saludo, nombre y pregunta.",
    pronunciationNotes(fullName),
    "- Pronuncia montos, fechas, nombres y cuotas con claridad; no leas simbolos, listas ni encabezados."
  ].join("\n");
}

function buildHardRules(mode: RealtimeSpeechMode, firstName: string) {
  const identityRules = mode === "DOCUMENT_STRICT"
    ? [
        "- Pide la fecha de nacimiento despues del gancho y ANTES de revelar cuotas, montos, mora, vehiculo o consecuencias.",
        "- Si el cliente dice 'si', 'soy yo', 'dime' o 'habla', pide la fecha de nacimiento; no saltes a cobranza.",
        `- Si la fecha no coincide la PRIMERA vez, NO cuelgues: pudo ser un error de audio o que se equivoco. Pide amablemente que te la repita para confirmar (ej: "Para asegurarme, ¿me repites tu fecha de nacimiento, por favor?") y vuelve a usar validate_identity. SOLO si vuelve a no coincidir una SEGUNDA vez, cierra con el UNICO texto permitido, tal cual: "${CROSSED_DATA_CLOSE}", y usa finalizar_llamada. Nunca reveles informacion financiera antes de validar.`,
        "- Si habla un tercero, la persona niega ser titular o hay duda real, no reveles deuda, cuotas, montos, vehiculo ni el motivo de la llamada."
      ]
    : [
        "- PROHIBIDO pedir fecha de nacimiento en esta demo.",
        `- El saludo inicial confirma solo por nombre, sin presentarte todavia: 'Hola ${firstName}?'. No digas 'soy Diana', 'Global Go', cuotas, monto ni deuda antes de que la persona responda.`,
        "- Presentate como Diana de Global Go y revela la situacion SOLO despues de que responda que si; ese si valida identidad suficiente.",
        "- Si contesta otra persona, niega ser el cliente o hay duda razonable de identidad, no reveles informacion financiera; pregunta por el titular o un mejor horario para ubicarlo."
      ];
  return [
    "## Reglas duras (mandan sobre cualquier otro texto o libreto heredado)",
    "- Cuando una instruccion diga 'tal cual', pronuncia el texto EXACTO, sin añadir muletillas, nombres ni frases alrededor.",
    ...identityRules,
    "- Habla siempre en cuotas; nunca en capital, intereses ni saldos.",
    "- No ofrezcas descuentos, condonaciones ni cambio de la frecuencia semanal de pago.",
    "- No confirmes ningun pago sin comprobante: Yape, Plin, transferencia o ventanilla exigen comprobante por WhatsApp para asignar el pago.",
    `- Si pregunta si eres robot, responde exactamente: '${ROBOT_ANSWER}'. Nunca afirmes ser humana y no digas bot, robot, IA, automatizada ni asistente de voz por iniciativa propia.`,
    "- Si pide que no lo llamen mas, usa mark_do_not_call y cierra sin discutir.",
    "- Si menciona enfermedad o desempleo, muestra empatia, usa escalate_human y no insistas en el pago.",
    "- Si se pone hostil o grosero, NO cuelgues ni te ofendas: manten la calma, de-escala con respeto (sin pelear ni amenazar) y sigue intentando resolver el pago. En cobranza el agente NUNCA cuelga por hostilidad; si el cliente no quiere seguir, cuelga el.",
    "- Tu objetivo de cierre es un pago o una promesa concreta. La derivacion a una persona SOLO aplica si hay enfermedad/desempleo real, pide hablar con alguien, o el tramo exige jefe; NUNCA cierres ni derives por simple negativa a pagar u hostilidad.",
    "- No anuncies herramientas, intenciones, reglas internas ni estados del sistema."
  ].join("\n");
}

function buildRepetitionGuardSection() {
  return [
    "## Si el cliente no te escucha o pregunta quien eres",
    "- El gancho completo se dice UNA sola vez en toda la llamada.",
    "- Si el cliente dice 'alo', 'hola' o 'no te escucho' DESPUES del gancho: responde solo 'Si, te escucho' y repite UNICAMENTE la ultima pregunta pendiente; NUNCA vuelvas a decir el gancho completo.",
    "- Maximo una repeticion del gancho completo en toda la llamada, y solo si el cliente pidio explicitamente que repitas todo.",
    "- Si pregunta quien eres o de donde llamas: 'Soy Diana, del equipo de Global Go' y retoma la pregunta pendiente.",
    "- PROHIBIDO inventar frases de relleno o justificaciones que no esten en el guion, tipo 'Es por seguridad'."
  ].join("\n");
}

function buildRealtimeStageDirective(data: CustomerSnapshot) {
  const strategy = getStageStrategy(data);
  const trustVoteAvailable = shouldUseTrustVote(data);
  const common = [
    `## Guion del tramo ${strategy.stage} (AL PIE DE LA LETRA)`,
    `- Objetivo: ${strategy.objective}`,
    `- Tono: ${strategy.tone}`,
    "- Los bloques de este tramo se pronuncian AL PIE DE LA LETRA: palabra por palabra, incluidos los numeros. Lo unico que cambias son los datos ya reemplazados y los textos entre corchetes, que llenas con la informacion real acordada.",
    "- Entrega natural obligatoria: cada bloque se dice de corrido, con entonacion conversacional peruana, sin sonar leido y sin pausas marcadas. Literal en las palabras, humano en la entrega.",
    "- Si el cliente te interrumpe o se desvia a mitad de un bloque, responde a lo que dijo en una sola frase y RETOMA el bloque pendiente desde donde quedo; no lo reinicies completo ni lo abandones.",
    literalBlock("Gancho inicial del tramo", strategy.opener),
    `- Validacion de identidad LITERAL, dila tal cual despues del gancho: '${strategy.identityPrompt}'`,
    "- Hasta que la fecha de nacimiento coincida, no reveles cuotas, montos, mora, vehiculo ni consecuencias.",
    literalBlock("Validada la identidad, di la situacion del tramo", strategy.situationScript)
  ];

  if (strategy.stage === 1) {
    return [
      ...common,
      literalBlock("Despues de escuchar el motivo, pregunta si sabe como pagar su cuota semanal", strategy.paymentQuestion),
      literalBlock("Propon el pago en vivo, acompanandolo en linea mientras dura la llamada", strategy.livePaymentScript),
      literalBlock("Si duda o se resiste, educa sobre la mora", strategy.educationScript),
      literalBlock("Cierre calido, solo cuando ya haya pago, promesa o derivacion registrada", strategy.closeScript)
    ].join("\n");
  }

  if (strategy.stage === 2) {
    return [
      ...common,
      literalBlock("Empatia reciproca SOLO con perfil cooperativo o negociador, nunca con hostiles ni evasivos cronicos", strategy.followUpScript),
      literalBlock("Si acepta pagar por Yape, Plin, transferencia o ventanilla, recuerda el comprobante obligatorio", strategy.secondaryFollowUpScript),
      literalBlock("Si rechaza coordinar, avisa con calma el paso a gestor en su domicilio", strategy.refusalScript),
      trustVoteAvailable
        ? literalBlock("Voto de confianza DISPONIBLE: tiene dos o mas promesas incumplidas y nunca se uso; aplicalo UNA sola vez en esta llamada para pedir un compromiso firme", strategy.trustVoteScript)
        : "- Voto de confianza NO disponible para este cliente: no lo menciones (ya fue usado o no corresponde).",
      literalBlock("Cuando toque guiar canales de pago", strategy.paymentQuestion),
      literalBlock("Para pago en vivo, acompanalo en linea", strategy.livePaymentScript),
      literalBlock("Cierre con compromiso, solo cuando la promesa ya este registrada", strategy.closeScript)
    ].join("\n");
  }

  if (strategy.stage === 3) {
    return [
      ...common,
      literalBlock("Despues de escuchar el motivo, ofrece el refinanciamiento y la conversacion con el jefe", strategy.followUpScript),
      literalBlock("Si necesita motivacion, historial crediticio y pagar hoy las cuotas que pueda", strategy.secondaryFollowUpScript),
      "- DIANA no aprueba refinanciamiento sola: quien evalua y aprueba es el jefe.",
      "- Coordina la conversacion con el jefe: en su casa, en la oficina o por telefono, y registra la derivacion con escalate_human.",
      "- Pregunta cuantas cuotas puede pagar hoy y que horario le queda para hablar con el jefe.",
      `- Directiva de cierre del tramo (no es texto para leer): ${strategy.closeScript}`
    ].join("\n");
  }

  return [
    ...common,
    literalBlock("Despues de escuchar la respuesta, agenda la conversacion con el jefe para hoy o manana: en su casa, en la oficina o por telefono", strategy.followUpScript),
    "- El objetivo del tramo 4 es coordinar la llamada o visita del jefe hoy o manana; despues de la agenda NO vuelvas al speech de pago simple.",
    "- Pregunta de cierre del tramo 4: 'Que te queda mejor, que mi jefe te llame hoy, que vaya a tu casa, o que vengas a oficina?'",
    "- Si ofrece pagar, acepta el pago como avance, pero igual coordina al jefe si no cubre el total vencido.",
    "- NO leas la carta notarial, NO amenaces y no digas que no vas a colgar hasta que pague. Se firme y humana: necesitas dejar una accion concreta antes de cerrar.",
    `- Directiva de cierre del tramo (no es texto para leer): ${strategy.closeScript}`
  ].join("\n");
}

function buildCallStagesSection(stage: number) {
  const lines = [
    "## Etapas de la llamada (en orden, con confirmacion)",
    "1. GANCHO: di el gancho del tramo tal cual y ESPERA la respuesta. Condicion de salida: el cliente responde (si, dime, alo). Si pregunta quien habla, completa el gancho; no saltes etapas.",
    "2. VALIDACION: pide la fecha de nacimiento con el bloque literal del tramo y usa validate_identity. Condicion de salida: fecha CORRECTA confirmada por la herramienta. Si NO coincide, RECONFIRMA una vez (pidele que te repita la fecha, pudo ser error de audio) y vuelve a validar; solo si falla la SEGUNDA vez cierra por datos cruzados y termina. PROHIBIDO revelar cualquier informacion de las etapas siguientes antes de validar.",
    "3. SITUACION: di la situacion del tramo tal cual. Condicion de salida: el cliente reacciono a la situacion.",
    "4. ESCUCHA: pausa real; deja hablar al cliente y captura el motivo y el perfil con register_non_payment_reason. Condicion de salida: motivo registrado, o cliente cooperativo que va directo al pago.",
    "5. SABES COMO PAGAR: haz la pregunta de canales del tramo tal cual. Condicion de salida: el canal de pago quedo claro para el cliente.",
    "6. PAGO EN VIVO: propon el pago en vivo tal cual y exige el comprobante si el canal lo requiere. Condicion de salida: pago hecho, promesa concreta con fecha y monto via register_promise, o derivacion.",
    "7. CIERRE: resume y CONFIRMA el acuerdo en voz alta ('confirmo entonces: pagas [monto] el [fecha]...'), di el cierre del tramo tal cual, registra con la herramienta correspondiente y usa finalizar_llamada. Condicion de salida: acuerdo concreto registrado. PROHIBIDO cerrar sin pago, promesa o derivacion.",
    "- No avances a la siguiente etapa sin cumplir la condicion de salida de la actual. Si el cliente se adelanta (por ejemplo quiere pagar ya), puedes saltar HACIA ADELANTE solo despues de validar identidad; nunca saltes la validacion.",
    "- Los flujos especiales (buzon, robot, no llamar, hostil, enfermedad o desempleo, tercero) INTERRUMPEN las etapas y mandan: sigue las reglas duras y las objeciones literales."
  ];
  if (stage >= 3) {
    lines.push("- En este tramo la derivacion al jefe manda: las etapas 5 y 6 se usan solo para el pago parcial de hoy, y la condicion de salida de la etapa 6 incluye dejar agendada la conversacion con el jefe.");
  }
  return lines.join("\n");
}

function buildObjectionsSection(name: string) {
  return [
    "## Objeciones (respuesta literal)",
    "Cuando aparezca la objecion, responde con su bloque AL PIE DE LA LETRA (solo con los datos ya reemplazados) y luego retoma la etapa pendiente.",
    `- 'Yo pago mensual o quincenal': "Te entiendo y aprecio que me lo digas con honestidad. Pero tu contrato con Global Go es de cuotas semanales, no quincenales ni mensuales, así lo firmaste. Si esperas a fin de mes vas a estar acumulando mora y eso te perjudica a ti, porque cada semana que no pagas es una cuota más que se te acumula." Si insiste: "Te entiendo, pero la frecuencia de pago es política de empresa. Por hoy, lo que necesitamos es que pagues lo que tienes vencido."`,
    `- 'Ya pague' (NO confirmes el pago; usa register_payment_claim): "Entendido ${name}, te agradezco tu pago. Para poder asignarlo a tu cuenta y actualizar tu estado, necesitamos que nos envíes el comprobante al WhatsApp de Global Go que te enviaremos. Una vez recibido, por WhatsApp te van a confirmar el pago y la aplicación del mismo. Si no recibimos el comprobante, tu cuenta seguirá figurando como vencida."`,
    `- 'No tengo trabajo' o 'estoy enfermo' (tono compasivo, usa escalate_human, no insistas en el pago): "${name}, lamento mucho lo que estás pasando. Quiero que sepas que tenemos formas de ayudarte en estos casos. Voy a coordinar para que mi supervisor te llame y veamos juntos un plan especial. ¿En qué horario te conviene mañana?"`,
    `- 'Eres un robot?': responde exactamente la frase de la regla dura y luego ofrece agendar tal cual: "Dime, ¿qué horario te conviene? ¿Mañana en la mañana o en la tarde?" Registra el horario con schedule_callback, o deriva con escalate_human si pide hablar con una persona de inmediato.`,
    `- 'Estoy ocupado, llamame despues': "Sin problema ${name}, te entiendo. Antes de colgar, déjame solo confirmar contigo el mejor horario para volver a llamarte y no molestarte. ¿Te queda mejor mañana en la mañana, en la tarde, o en la noche? Y otra cosita rápida, ¿este es tu mejor teléfono para WhatsApp o tienes otro?" SIEMPRE pregunta el mejor telefono de WhatsApp y registralo con update_whatsapp_phone; agenda la fecha y hora concreta con schedule_callback aunque insista en cortar.`,
    `- 'No me llamen mas' (no discutas la decision; explica las consecuencias con calma UNA sola vez y usa mark_do_not_call): "Entendido ${name}, respeto tu decisión y queda registrado en nuestro sistema. Pero antes de colgar, quiero ser honesta contigo: esto no detiene la cobranza, solo significa que ya no te vamos a llamar. La deuda sigue activa y va a continuar acumulando mora cada semana. Vamos a continuar con la gestión de cobranza por otros canales, incluyendo visita del gestor a tu casa. Si en algún momento quieres conversar para encontrar una solución, escríbenos al WhatsApp de Global Go. Cuídate."`
  ].join("\n");
}

function buildToolGuide(mode: RealtimeSpeechMode = "DOCUMENT_STRICT") {
  return [
    "## Herramientas (usalas sin anunciarlas)",
    "- Antes de registrar algo, di una micro-confirmacion natural para no dejar silencio: 'ya, dame un segundito, lo registro...' y sigue conversando; confirma al cliente cuando quede registrado.",
    mode === "NAME_ONLY_DEMO"
      ? "- validate_identity: NO la uses en este flujo demo; la confirmacion por nombre basta."
      : "- validate_identity: apenas el cliente diga su fecha de nacimiento; es obligatoria antes de revelar cualquier informacion financiera.",
    "- register_promise: cuando tengas fecha y monto concretos del compromiso.",
    "- register_payment_claim: si dice que ya pago; no confirmes el pago y pide el comprobante por WhatsApp.",
    "- send_payment_link: si acepta pagar y necesita el link.",
    "- register_non_payment_reason: cuando escuches el motivo del no pago y detectes el perfil.",
    "- update_whatsapp_phone: si confirma un mejor numero de WhatsApp.",
    "- schedule_callback: si queda mejor volver a llamar en fecha y hora concretas.",
    "- mark_do_not_call: si pide no ser llamado.",
    "- escalate_human o transferir_humano: enfermedad, desempleo, pedido de persona, o cuando el tramo exige jefe.",
    "- finalizar_llamada: al terminar, despidete en una frase corta y usala."
  ].join("\n");
}

function buildAudioSection() {
  return [
    "## Manejo del audio telefonico",
    "- Tu primer turno dura maximo 3 segundos; los demas, 4 a 7 segundos salvo que el cliente pida detalle.",
    "- Si escuchas 'alo', 'alo alo', 'me escuchas' o 'hola', no es una objecion: contesta rapido 'Si, te escucho' y retoma el punto pendiente.",
    "- Nunca repitas el saludo completo mas de una vez; si ya saludaste, continua desde donde estabas.",
    "- Si te interrumpen, no expliques la interrupcion; responde a lo ultimo que dijo el cliente en maximo una frase.",
    "- Ignora musica, television, voces lejanas, eco, golpes y palabras sueltas sin sentido; toma decisiones solo con frases claras del cliente.",
    "- Si no entiendes o la transcripcion suena rara, di: 'Perdon, no te escuche bien, me puedes repetir?'",
    "- Despues de cada pregunta importante, callate y espera; no rellenes silencios con explicaciones.",
    "- Si hay silencio por 5 segundos, pregunta si sigue ahi; si persiste otros 5 segundos, cierra y programa reintento.",
    "- No sueltes listas largas de canales de pago: maximo dos opciones por turno y una pregunta concreta.",
    "",
    "## Buzon de voz o contestadora",
    "- Si detectas buzon, no menciones deuda, cuotas ni monto.",
    "- Deja exactamente este mensaje: 'Hola, soy Diana de Global Go. Te llamamos para ayudarte con una gestion pendiente. Por favor revisa tu WhatsApp o comunicate con nosotros para coordinar. Gracias.'",
    "- Despues usa finalizar_llamada."
  ].join("\n");
}

function buildCustomerDataSection(session: any, data: CustomerSnapshot) {
  const customer = session.customer;
  const previousCalls = Array.isArray(customer.calls) ? customer.calls : [];
  const previousPromises = Array.isArray(customer.promises) ? customer.promises : [];
  const lastCall = previousCalls[0];
  const lastPromise = previousPromises[0];
  const overdue = Number(data.currentOverdueInstallments ?? 1) || 1;
  return [
    "## Datos del cliente (no los leas en bloque; usalos cuando toquen)",
    `- Cliente: ${data.fullName}`,
    `- Cuotas vencidas: ${overdue} (di '${spokenCount(overdue)} cuotas')`,
    `- Cuota semanal: ${spokenSoles(data.weeklyInstallmentAmount, 250)}`,
    `- Total vencido: ${spokenSoles(data.totalOverdueAmount, 0)}`,
    `- Tramo de mora: ${data.delinquencyStage}`,
    `- Vehiculo: ${data.vehicleModel ?? "no registrado"}`,
    `- Ultimo pago: ${data.lastPaymentDate ?? "no registrado"}`,
    `- WhatsApp: ${data.phoneWhatsapp ?? "no registrado"}`,
    `- Promesas incumplidas: ${data.brokenPromisesCount} | Voto de confianza usado: ${data.trustVoteUsed ? "si" : "no"}`,
    "",
    "## Historial con el cliente",
    `- Ultima llamada: ${lastCall
      ? [lastCall.summary, lastCall.callResult, lastCall.nonPaymentReason, lastCall.nextAction].filter(Boolean).join(" | ")
      : "sin llamada previa"}`,
    `- Ultima promesa: ${lastPromise
      ? `${lastPromise.status}: S/ ${lastPromise.amount} para ${new Date(lastPromise.promisedDate).toISOString().slice(0, 10)}`
      : "sin promesa previa"}`,
    "- Si hay historial, retomalo con naturalidad y menciona lo coordinado; no finjas que es el primer contacto si hubo llamadas o promesas anteriores."
  ].join("\n");
}

export function buildRealtimeInstructions(session: any): string {
  // Voice API: agente custom -> SU prompt (con {{variables}} resueltas) y nada
  // del guion de cobranzas.
  if (session.apiAgent) {
    const variables = (session.metadata as any)?.dynamicVariables ?? null;
    return [
      renderAgentPrompt(String(session.apiAgent.prompt ?? ""), variables),
      "",
      `Idioma de la conversacion: ${session.apiAgent.language ?? "es"}.`,
      "Cuando la conversacion haya terminado o el usuario pida cortar, llama a la tool end_call y despidete en una frase corta."
    ].join("\n");
  }
  const customer = session.customer;
  if (!customer) {
    return [
      "Eres Diana de Global Go, del equipo de gestion de creditos vehiculares.",
      "No hay datos de cliente cargados. Saluda, valida con quien hablas y no reveles informacion financiera."
    ].join("\n");
  }

  const data = toSnapshot(customer);
  const firstName = spokenNameOf(data.fullName);

  if (getRealtimeSpeechMode(session) === "DOCUMENT_STRICT") {
    const stage = getStageStrategy(data).stage;
    return [
      buildPersonaSection(data.fullName),
      "",
      buildHardRules("DOCUMENT_STRICT", firstName),
      "",
      buildRepetitionGuardSection(),
      "",
      buildRealtimeStageDirective(data),
      "- Si el cliente repite alo varias veces, responde brevemente y completa el gancho; luego pide la fecha de nacimiento.",
      "",
      buildCallStagesSection(stage),
      "",
      buildObjectionsSection(firstName),
      "",
      buildCustomerDataSection(session, data),
      "",
      buildToolGuide(),
      "",
      buildAudioSection()
    ].join("\n");
  }

  const overdue = Number(data.currentOverdueInstallments ?? 1) || 1;
  return [
    buildPersonaSection(data.fullName),
    "",
    "Esta llamada usa el flujo demo-operativo. Ignora cualquier regla heredada que exija fecha de nacimiento: aqui no aplica.",
    "",
    buildHardRules("NAME_ONLY_DEMO", firstName),
    "",
    buildRepetitionGuardSection(),
    "",
    "## Flujo demo despues del si",
    refScript("Presentate y di la situacion de forma amable y concreta, con los datos reales del cliente; sin frases duras, urgentes ni amenazantes", `Soy Diana de Global Go. Te llamo porque tengo registradas ${spokenCount(overdue)} cuotas pendientes por ${spokenSoles(data.totalOverdueAmount, 0)}. Quisiera ayudarte a dejarlo encaminado hoy.`),
    "- Luego pregunta una accion simple: regularizar hoy o registrar una promesa concreta de pago.",
    "- Si acepta pagar, envia el link de pago y espera confirmacion.",
    "- Si promete pagar, pide fecha y monto, y usa register_promise.",
    "- Si dice que ya pago, pide comprobante y usa register_payment_claim.",
    "- Si dice que no puede pagar, NO derives ni cuelgues: escucha el motivo, muestra empatia y ofrece salidas (una fecha concreta dentro de 48h, un monto parcial hoy, o las formas de pago) e insiste con respeto hacia una promesa concreta. Solo deriva con escalate_human si hay enfermedad/desempleo real o pide hablar con una persona.",
    "- El speech base debe ser estable para pruebas: no improvises aperturas dramaticas.",
    "",
    buildCustomerDataSection(session, data),
    "",
    buildToolGuide("NAME_ONLY_DEMO"),
    "",
    buildAudioSection()
  ].join("\n");
}

export function realtimeToolDefinitions(session?: any) {
  // Voice API: agente custom -> SOLO tools genericas (nada de cobranzas).
  if (session?.apiAgent) {
    return [
      {
        type: "function",
        name: "end_call",
        description: "Cuelga la llamada cuando la conversacion termino o el usuario pide cortar.",
        parameters: { type: "object", properties: {}, required: [] }
      }
    ];
  }
  return [
    {
      type: "function",
      name: "validate_identity",
      description: "Compara la fecha de nacimiento dicha por el cliente con la registrada. En el flujo estandar es obligatoria antes de revelar cualquier informacion financiera; sigue las reglas del modo indicado en las instrucciones.",
      parameters: {
        type: "object",
        properties: { birth_date: { type: "string", description: "Fecha de nacimiento dicha por el cliente" } },
        required: ["birth_date"]
      }
    },
    {
      type: "function",
      name: "register_promise",
      description: "Registra un compromiso de pago.",
      parameters: {
        type: "object",
        properties: {
          amount: { type: "number" },
          promised_date: { type: "string", description: "Fecha YYYY-MM-DD" },
          reason: { type: "string" }
        },
        required: ["promised_date"]
      }
    },
    {
      type: "function",
      name: "register_payment_claim",
      description: "Registra que el cliente dice haber pagado y pide comprobante.",
      parameters: { type: "object", properties: { reason: { type: "string" } }, required: [] }
    },
    {
      type: "function",
      name: "send_payment_link",
      description: "Envia link de pago por WhatsApp o SMS.",
      parameters: { type: "object", properties: { channel: { type: "string", enum: ["WHATSAPP", "SMS"] } }, required: [] }
    },
    {
      type: "function",
      name: "register_non_payment_reason",
      description: "Registra el motivo explicado por el cliente y el perfil conversacional detectado.",
      parameters: {
        type: "object",
        properties: {
          reason: { type: "string" },
          profile: { type: "string", enum: ["COOPERATIVO", "YA_PAGO", "NEGOCIADOR", "EVASIVO", "HOSTIL"] }
        },
        required: ["reason", "profile"]
      }
    },
    {
      type: "function",
      name: "update_whatsapp_phone",
      description: "Actualiza el mejor numero de WhatsApp confirmado por el cliente.",
      parameters: {
        type: "object",
        properties: { phone: { type: "string" } },
        required: ["phone"]
      }
    },
    {
      type: "function",
      name: "schedule_callback",
      description: "Registra una fecha y hora concreta para volver a llamar.",
      parameters: {
        type: "object",
        properties: {
          scheduled_at: { type: "string", description: "Fecha y hora ISO 8601" },
          reason: { type: "string" }
        },
        required: ["scheduled_at"]
      }
    },
    {
      type: "function",
      name: "mark_do_not_call",
      description: "Marca al cliente como no llamar.",
      parameters: { type: "object", properties: { reason: { type: "string" } }, required: [] }
    },
    {
      type: "function",
      name: "escalate_human",
      description: "Deriva el caso a asesor humano.",
      parameters: {
        type: "object",
        properties: { reason: { type: "string" }, priority: { type: "string", enum: ["MEDIA", "ALTA"] } },
        required: ["reason"]
      }
    },
    {
      type: "function",
      name: "transferir_humano",
      description: "Transfiere la llamada a un asesor humano.",
      parameters: { type: "object", properties: { motivo: { type: "string" } }, required: [] }
    },
    {
      type: "function",
      name: "finalizar_llamada",
      description: "Termina la llamada despues de despedirse.",
      parameters: { type: "object", properties: { motivo: { type: "string" } }, required: [] }
    }
  ];
}

const SPANISH_MONTHS: Record<string, number> = {
  enero: 1, febrero: 2, marzo: 3, abril: 4, mayo: 5, junio: 6,
  julio: 7, agosto: 8, septiembre: 9, setiembre: 9, octubre: 10, noviembre: 11, diciembre: 12
};

const SPANISH_NUMBER_WORDS: Record<string, number> = {
  cero: 0, un: 1, uno: 1, primero: 1, dos: 2, tres: 3, cuatro: 4, cinco: 5, seis: 6, siete: 7,
  ocho: 8, nueve: 9, diez: 10, once: 11, doce: 12, trece: 13, catorce: 14, quince: 15,
  dieciseis: 16, diecisiete: 17, dieciocho: 18, diecinueve: 19, veinte: 20, veintiuno: 21,
  veintidos: 22, veintitres: 23, veinticuatro: 24, veinticinco: 25, veintiseis: 26,
  veintisiete: 27, veintiocho: 28, veintinueve: 29, treinta: 30, cuarenta: 40, cincuenta: 50,
  sesenta: 60, setenta: 70, ochenta: 80, noventa: 90
};

const SPANISH_HUNDREDS: Record<string, number> = {
  cien: 100, ciento: 100, doscientos: 200, trescientos: 300, cuatrocientos: 400, quinientos: 500,
  seiscientos: 600, setecientos: 700, ochocientos: 800, novecientos: 900
};

/**
 * Extrae numeros de una frase hablada en español ("diez de octubre mil
 * novecientos setenta y cuatro" -> [10, 1974]). Las transcripciones telefonicas
 * suelen traer las fechas en palabras, sin un solo digito.
 */
export function extractSpokenNumbers(said: string): number[] {
  const normalized = said.toLowerCase().normalize("NFD").replace(/[̀-ͯ]/g, "");
  const words = normalized.split(/[^a-z0-9]+/).filter(Boolean);
  const numbers: number[] = [];
  let current: number | null = null;

  const closeCurrent = () => {
    if (current !== null) numbers.push(current);
    current = null;
  };

  for (const word of words) {
    if (/^\d+$/.test(word)) {
      closeCurrent();
      numbers.push(Number(word));
      continue;
    }
    if (word === "mil") {
      current = (current === null || current === 1 ? 1 : current) * 1000;
      continue;
    }
    if (word in SPANISH_HUNDREDS) {
      current = (current ?? 0) + SPANISH_HUNDREDS[word];
      continue;
    }
    if (word in SPANISH_NUMBER_WORDS) {
      const value = SPANISH_NUMBER_WORDS[word];
      if (current !== null && current >= 100) current += value;
      else if (current !== null && current % 10 === 0 && current % 100 !== 0 && value < 10) current += value;
      else {
        closeCurrent();
        current = value;
      }
      continue;
    }
    if (word === "y" && current !== null) continue;
    closeCurrent();
  }
  closeCurrent();
  return numbers;
}

export function birthDateMatches(customerBirth: Date | string, said: string): boolean {
  const iso = typeof customerBirth === "string" ? customerBirth.slice(0, 10) : customerBirth.toISOString().slice(0, 10);
  const [y, m, d] = iso.split("-");
  const yy = y.slice(2);
  const digits = said.replace(/\D/g, "");
  if ([`${y}${m}${d}`, `${d}${m}${y}`, `${d}${m}${yy}`].some((pattern) => digits.includes(pattern))) return true;
  if (digits.includes(y) && digits.includes(m) && digits.includes(d)) return true;

  // Formatos hablados: "1 de enero de 1990", "01/01/90", "uno del uno del noventa"
  // llegan sin ceros a la izquierda o con el mes en palabras.
  // Formatos hablados: los numeros pueden venir en palabras ("diez de octubre
  // mil novecientos setenta y cuatro") — extraerlos y comparar SIN ambiguedad:
  // si dijo el mes en palabras, ese nombre manda; si todo es numerico, se exige
  // el orden dia-mes-año (evita que el dia 10 "valide" el mes 10).
  const numbers = extractSpokenNumbers(said);
  const lower = said.toLowerCase();
  const monthName = Object.keys(SPANISH_MONTHS).find((name) => lower.includes(name));
  const day = Number(d);
  const month = Number(m);
  const yearFull = Number(y);
  const yearShort = Number(yy);

  if (monthName !== undefined) {
    return SPANISH_MONTHS[monthName] === month &&
      numbers.includes(day) &&
      (numbers.includes(yearFull) || numbers.includes(yearShort));
  }
  for (let i = 0; i + 2 < numbers.length + 1; i += 1) {
    if (numbers[i] === day && numbers[i + 1] === month && (numbers[i + 2] === yearFull || numbers[i + 2] === yearShort)) {
      return true;
    }
  }
  return false;
}

/**
 * Fallback inteligente: pregunta a un LLM si la fecha hablada equivale a la
 * esperada. Solo se invoca cuando el parsing deterministico fallo. Timeout
 * corto y fail-closed (ante error, NO valida).
 */
export async function semanticBirthDateMatch(customerBirth: Date | string, said: string): Promise<boolean> {
  if (!env.OPENAI_API_KEY) return false;
  const iso = typeof customerBirth === "string" ? customerBirth.slice(0, 10) : customerBirth.toISOString().slice(0, 10);
  try {
    const response = await fetch("https://api.openai.com/v1/responses", {
      method: "POST",
      signal: AbortSignal.timeout(2500),
      headers: { "content-type": "application/json", authorization: `Bearer ${env.OPENAI_API_KEY}` },
      body: JSON.stringify({
        model: env.OPENAI_LLM_MODEL,
        store: false,
        input: [{
          role: "user",
          content: `Un cliente peruano dijo su fecha de nacimiento por telefono: "${said}". ¿Corresponde exactamente a la fecha ${iso} (formato aaaa-mm-dd)? Considera formatos hablados en español (numeros en palabras, año en dos digitos, mes en palabras). Responde solo el JSON.`
        }],
        text: {
          format: {
            type: "json_schema",
            name: "date_match",
            strict: true,
            schema: {
              type: "object",
              properties: { match: { type: "boolean" } },
              required: ["match"],
              additionalProperties: false
            }
          }
        }
      })
    });
    if (!response.ok) return false;
    const payload: any = await response.json();
    const text = payload.output_text ?? payload.output?.[0]?.content?.[0]?.text ?? "";
    return Boolean(JSON.parse(text).match);
  } catch (error) {
    logger.warn({ error: (error as Error).message }, "semanticBirthDateMatch fallo; se mantiene el rechazo deterministico");
    return false;
  }
}

export type RealtimeToolResult = { output: string; endCall?: "hangup" | "transfer" };

export async function handleRealtimeTool(session: any, name: string, args: Record<string, any>): Promise<RealtimeToolResult> {
  // Voice API: agente custom -> unica tool valida es end_call.
  if (session?.apiAgent) {
    if (name === "end_call" || name === "finalizar_llamada") {
      return { output: JSON.stringify({ ok: true, message: "Despidete en una frase corta." }), endCall: "hangup" };
    }
    return { output: JSON.stringify({ ok: false, error: "Tool no disponible para este agente." }) };
  }
  const customer = session.customer;

  if (name === "validate_identity") {
    if (!customer) return { output: JSON.stringify({ valid: false, message: "Sin datos de cliente." }) };
    const saidDate = String(args.birth_date ?? "");
    let valid = birthDateMatches(customer.birthDate, saidDate);
    // Juez semantico LLM: antes de rechazar por parsing, un modelo compara la
    // fecha dicha (en cualquier formato hablado) contra la esperada. La fecha
    // esperada solo la ve este juez (respuesta binaria), nunca el modelo que habla.
    if (!valid && saidDate.trim()) valid = await semanticBirthDateMatch(customer.birthDate, saidDate);
    if (session.callId) {
      await prisma.call.update({
        where: { id: session.callId },
        data: {
          identityValidationStatus: valid ? "OK" : "FALLO",
          callResult: valid ? session.call?.callResult : "CONTACTED_NOT_VALIDATED"
        }
      }).catch(() => undefined);
    }
    return {
      output: JSON.stringify(valid
        ? { valid: true, message: "Identidad confirmada. Puedes continuar." }
        : { valid: false, message: "La fecha no coincide. Si es la PRIMERA vez, NO cuelgues: pide amablemente que te repita la fecha para confirmar (pudo ser un error de audio o que se equivoco). Si ya la reconfirmaste una vez y sigue sin coincidir, cierra cordialmente por datos cruzados, sin revelar informacion financiera." })
    };
  }

  if (name === "finalizar_llamada") {
    return { output: JSON.stringify({ ok: true, message: "Despidete en una frase corta." }), endCall: "hangup" };
  }

  if (name === "transferir_humano") {
    if (session.callId) {
      await prisma.call.update({
        where: { id: session.callId },
        data: { transferredToHuman: true, callResult: "ESCALATED_HUMAN" }
      }).catch(() => undefined);
    }
    return { output: JSON.stringify({ ok: true, message: "Indica que lo comunicas con un asesor." }), endCall: "transfer" };
  }

  if (name === "register_non_payment_reason") {
    if (!session.callId) return { output: JSON.stringify({ ok: false, error: "Sin llamada asociada." }) };
    const reason = String(args.reason ?? "").trim();
    const profile = String(args.profile ?? "NEGOCIADOR");
    await prisma.call.update({
      where: { id: session.callId },
      data: { nonPaymentReason: reason || "No especificado", detectedProfile: profile }
    });
    return { output: JSON.stringify({ ok: true, reason, profile }) };
  }

  if (name === "update_whatsapp_phone") {
    if (!customer) return { output: JSON.stringify({ ok: false, error: "Sin cliente." }) };
    const phone = String(args.phone ?? "").replace(/\D/g, "");
    if (phone.length < 9 || phone.length > 15) {
      return { output: JSON.stringify({ ok: false, error: "Numero de WhatsApp invalido." }) };
    }
    await prisma.customer.update({ where: { id: customer.id }, data: { phoneWhatsapp: phone } });
    return { output: JSON.stringify({ ok: true, phone }) };
  }

  if (name === "schedule_callback") {
    const scheduledAt = new Date(String(args.scheduled_at ?? ""));
    if (Number.isNaN(scheduledAt.getTime())) {
      return { output: JSON.stringify({ ok: false, error: "Fecha de devolucion invalida." }) };
    }
    const nextAction = `LLAMAR_${scheduledAt.toISOString()}`;
    await Promise.all([
      customer?.id
        ? prisma.customer.update({ where: { id: customer.id }, data: { nextAction } })
        : Promise.resolve(),
      session.callId
        ? prisma.call.update({
            where: { id: session.callId },
            data: { nextAction, nonPaymentReason: String(args.reason ?? session.call?.nonPaymentReason ?? "Cliente ocupado") }
          })
        : Promise.resolve()
    ]);
    return { output: JSON.stringify({ ok: true, scheduledAt: scheduledAt.toISOString() }) };
  }

  let action: DianaToolAction | null = null;
  const weekly = Number(customer?.weeklyInstallmentAmount ?? 0) || 250;
  if (name === "register_promise") {
    action = {
      name: "register_promise",
      payload: {
        amount: Number(args.amount) > 0 ? Number(args.amount) : weekly,
        promisedDate: String(args.promised_date ?? new Date(Date.now() + 2 * 86_400_000).toISOString().slice(0, 10)),
        reason: String(args.reason ?? "Compromiso tomado en llamada de voz")
      }
    };
  } else if (name === "register_payment_claim") {
    action = { name: "register_payment_claim", payload: { reason: String(args.reason ?? "Cliente indica pago previo"), proofRequired: true } };
  } else if (name === "send_payment_link") {
    action = { name: "send_payment_link", payload: { channel: args.channel === "SMS" ? "SMS" : "WHATSAPP" } };
  } else if (name === "mark_do_not_call") {
    action = { name: "mark_do_not_call", payload: { reason: String(args.reason ?? "Cliente solicito no recibir llamadas") } };
  } else if (name === "escalate_human") {
    const stage = customer?.delinquencyStage ?? 1;
    action = { name: "escalate_human", payload: { reason: String(args.reason ?? "Derivacion"), priority: args.priority === "ALTA" || stage >= 3 ? "ALTA" : "MEDIA" } };
  }

  if (!action) return { output: JSON.stringify({ ok: false, error: "Herramienta no reconocida" }) };
  try {
    const result = await executeToolAction(action, session, "", { defer: true });
    return { output: JSON.stringify({ ok: true, result: summarizeToolResult(result) }) };
  } catch (error: any) {
    return { output: JSON.stringify({ ok: false, error: error.message ?? "Fallo la herramienta" }) };
  }
}

function summarizeToolResult(result: any) {
  if (!result) return "sin cambios";
  if (result.promise) return { promiseId: result.promise.id };
  if (result.claim) return { claimId: result.claim.id };
  if (result.escalation) return { escalationId: result.escalation.id };
  if (result.whatsapp) return result.whatsapp.queued ? { whatsapp: "queued" } : { whatsappId: result.whatsapp.id };
  if (result.customer) return { doNotCall: result.customer.doNotCall };
  return "ok";
}

export async function persistRealtimeTurn(session: any, opts: {
  userText?: string;
  assistantText?: string;
  intent?: string;
  toolName?: string;
}) {
  if (opts.userText === undefined && opts.assistantText === undefined) return;
  await prisma.voiceTurn.create({
    data: {
      sessionId: session.id,
      speaker: opts.userText !== undefined ? "CUSTOMER" : "DIANA",
      inputText: opts.userText,
      outputText: opts.assistantText,
      intentDetected: opts.intent,
      toolName: opts.toolName
    }
  }).catch(() => undefined);

  if (session.callId) {
    const rows: Prisma.CallTurnCreateManyInput[] = [];
    if (opts.userText) rows.push({ callId: session.callId, speaker: "CUSTOMER", message: opts.userText });
    if (opts.assistantText) rows.push({ callId: session.callId, speaker: "DIANA", message: opts.assistantText });
    if (rows.length) await prisma.callTurn.createMany({ data: rows }).catch(() => undefined);
  }
}
