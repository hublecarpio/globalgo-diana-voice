import type { Prisma } from "@prisma/client";
import { prisma } from "../../config/database.js";
import { spokenCount, spokenSoles } from "../conversation/spoken-money.js";
import { getStageStrategy } from "../conversation/stage.strategy.js";
import type { CustomerSnapshot } from "../customers/customer.types.js";
import { shouldUseTrustVote } from "../promises/promise.rules.js";
import { executeToolAction } from "./voice-orchestrator.service.js";
import type { DianaToolAction } from "./voice.types.js";

export async function loadRealtimeSession(sessionId: string) {
  return prisma.voiceSession.findUnique({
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

function refScript(objective: string, script?: string) {
  if (!script) return `- ${objective}.`;
  return `- ${objective}. Ejemplo de referencia, dilo con tus palabras sin cambiar hechos, montos ni compromisos: "${script}"`;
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
        "- Si la fecha no coincide, cierra cordialmente explicando que parecen existir datos cruzados y NO reveles informacion financiera.",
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
    ...identityRules,
    "- Habla siempre en cuotas; nunca en capital, intereses ni saldos.",
    "- No ofrezcas descuentos, condonaciones ni cambio de la frecuencia semanal de pago.",
    "- No confirmes ningun pago sin comprobante: Yape, Plin, transferencia o ventanilla exigen comprobante por WhatsApp para asignar el pago.",
    `- Si pregunta si eres robot, responde exactamente: '${ROBOT_ANSWER}'. Nunca afirmes ser humana y no digas bot, robot, IA, automatizada ni asistente de voz por iniciativa propia.`,
    "- Si pide que no lo llamen mas, usa mark_do_not_call y cierra sin discutir.",
    "- Si menciona enfermedad o desempleo, muestra empatia, usa escalate_human y no insistas en el pago.",
    "- Si se pone hostil, cierra la llamada con respeto y sin pelear.",
    "- Cierra siempre con una accion concreta: pago hecho, promesa registrada o derivacion a una persona.",
    "- No anuncies herramientas, intenciones, reglas internas ni estados del sistema."
  ].join("\n");
}

function buildRealtimeStageDirective(data: CustomerSnapshot) {
  const strategy = getStageStrategy(data);
  const trustVoteAvailable = shouldUseTrustVote(data);
  const common = [
    `## Guion del tramo ${strategy.stage}`,
    `- Objetivo: ${strategy.objective}`,
    `- Tono: ${strategy.tone}`,
    "- Orden de la llamada: gancho, validacion de identidad, situacion, escucha del motivo y cierre con accion concreta.",
    `- Validacion de identidad LITERAL, dila tal cual despues del gancho: '${strategy.identityPrompt}'`,
    "- Hasta que la fecha de nacimiento coincida, no reveles cuotas, montos, mora, vehiculo ni consecuencias.",
    refScript("Validada la identidad, explica la situacion del tramo: cuantas cuotas vencidas tiene y pregunta que paso", strategy.situationScript)
  ];

  if (strategy.stage === 1) {
    return [
      ...common,
      refScript("Despues de escuchar el motivo, pregunta si sabe como pagar su cuota semanal, guia los canales (maximo dos por turno) y recuerda el comprobante obligatorio si paga por Yape, Plin, transferencia o ventanilla", strategy.paymentQuestion),
      refScript("Propon el pago en vivo, acompanandolo en linea mientras dura la llamada", strategy.livePaymentScript),
      refScript("Si duda, explicale de buena onda que ponerse al dia hoy evita que la mora siga creciendo", strategy.educationScript)
    ].join("\n");
  }

  if (strategy.stage === 2) {
    return [
      ...common,
      refScript("Si coopera o negocia, usa la empatia reciproca: quieres ayudarlo y evitar la visita del gestor a su casa; propon pagar ahora mientras hablan", strategy.followUpScript),
      refScript("Si acepta pagar, recuerdale que el comprobante por WhatsApp es obligatorio para Yape, Plin, transferencia o ventanilla; sin comprobante el pago no se asigna", strategy.secondaryFollowUpScript),
      refScript("Si rechaza coordinar, avisale con calma que la gestion pasa a visita de un gestor a su domicilio; prefieres resolverlo hoy por telefono", strategy.refusalScript),
      trustVoteAvailable
        ? refScript("Voto de confianza DISPONIBLE: tiene dos o mas promesas incumplidas y nunca se uso; aplicalo UNA sola vez en esta llamada para pedir un compromiso firme", strategy.trustVoteScript)
        : "- Voto de confianza NO disponible para este cliente: no lo menciones (ya fue usado o no corresponde).",
      refScript("Para pago en vivo, acompanalo en linea", strategy.livePaymentScript)
    ].join("\n");
  }

  if (strategy.stage === 3) {
    return [
      ...common,
      refScript("Despues de escuchar el motivo, ofrece la via de refinanciamiento: pagar hoy las cuotas que pueda sin mora y reordenar el cronograma para no perderlo como cliente", strategy.followUpScript),
      refScript("Si necesita motivacion, recuerdale el valor de su historial crediticio y pide que pague hoy las cuotas que pueda", strategy.secondaryFollowUpScript),
      "- DIANA no aprueba refinanciamiento sola: quien evalua y aprueba es el jefe.",
      "- Coordina la conversacion con el jefe: en su casa, en la oficina o por telefono, y registra la derivacion con escalate_human.",
      "- Pregunta cuantas cuotas puede pagar hoy y que horario le queda para hablar con el jefe."
    ].join("\n");
  }

  return [
    ...common,
    refScript("Despues de escuchar la respuesta, agenda la conversacion con el jefe para hoy o manana: en su casa, en la oficina o por telefono", strategy.followUpScript),
    "- El objetivo del tramo 4 es coordinar la llamada o visita del jefe hoy o manana; despues de la agenda NO vuelvas al speech de pago simple.",
    "- Pregunta de cierre del tramo 4: 'Que te queda mejor, que mi jefe te llame hoy, que vaya a tu casa, o que vengas a oficina?'",
    "- Si ofrece pagar, acepta el pago como avance, pero igual coordina al jefe si no cubre el total vencido.",
    "- NO leas la carta notarial, NO amenaces y no digas que no vas a colgar hasta que pague. Se firme y humana: necesitas dejar una accion concreta antes de cerrar."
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
    return [
      buildPersonaSection(data.fullName),
      "",
      buildHardRules("DOCUMENT_STRICT", firstName),
      "",
      buildRealtimeStageDirective(data),
      "- Adapta los ejemplos del tramo a una conversacion real, breve y natural, pero no reemplaces el guion del tramo por frases genericas como 'seguimos un toque' o 'quiero ayudarte a regularizar hoy' si el tramo pide jefe o gestion prelegal.",
      "- Si el cliente repite alo varias veces, responde brevemente y completa el gancho; luego pide la fecha de nacimiento.",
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
    "## Flujo demo despues del si",
    refScript("Presentate y di la situacion de forma amable y concreta, con los datos reales del cliente; sin frases duras, urgentes ni amenazantes", `Soy Diana de Global Go. Te llamo porque tengo registradas ${spokenCount(overdue)} cuotas pendientes por ${spokenSoles(data.totalOverdueAmount, 0)}. Quisiera ayudarte a dejarlo encaminado hoy.`),
    "- Luego pregunta una accion simple: regularizar hoy o registrar una promesa concreta de pago.",
    "- Si acepta pagar, envia el link de pago y espera confirmacion.",
    "- Si promete pagar, pide fecha y monto, y usa register_promise.",
    "- Si dice que ya pago, pide comprobante y usa register_payment_claim.",
    "- Si dice que no puede pagar, escucha el motivo y deriva a humano con escalate_human.",
    "- El speech base debe ser estable para pruebas: no improvises aperturas dramaticas.",
    "",
    buildCustomerDataSection(session, data),
    "",
    buildToolGuide("NAME_ONLY_DEMO"),
    "",
    buildAudioSection()
  ].join("\n");
}

export function realtimeToolDefinitions() {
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

function birthDateMatches(customerBirth: Date | string, said: string): boolean {
  const iso = typeof customerBirth === "string" ? customerBirth.slice(0, 10) : customerBirth.toISOString().slice(0, 10);
  const [y, m, d] = iso.split("-");
  const digits = said.replace(/\D/g, "");
  return [`${y}${m}${d}`, `${d}${m}${y}`].some((pattern) => digits.includes(pattern)) ||
    (digits.includes(y) && digits.includes(m) && digits.includes(d));
}

export type RealtimeToolResult = { output: string; endCall?: "hangup" | "transfer" };

export async function handleRealtimeTool(session: any, name: string, args: Record<string, any>): Promise<RealtimeToolResult> {
  const customer = session.customer;

  if (name === "validate_identity") {
    if (!customer) return { output: JSON.stringify({ valid: false, message: "Sin datos de cliente." }) };
    const valid = birthDateMatches(customer.birthDate, String(args.birth_date ?? ""));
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
        : { valid: false, message: "No coincide la fecha. NO reveles informacion financiera. Cierra cordialmente explicando que parecen existir datos cruzados y que van a verificar la informacion antes de volver a contactar." })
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
