import type { CustomerSnapshot } from "../customers/customer.types.js";
import { getStageStrategy } from "./stage.strategy.js";

type DialogueContext = {
  proofPhone?: string;
  lastCallSummary?: string;
  lastPromise?: string;
  creditProgressPercent?: number;
};

function progressDialogue(customer: CustomerSnapshot, percent?: number) {
  const name = customer.fullName.split(" ")[0] || customer.fullName;
  if (percent === undefined) return "No hay porcentaje de avance disponible. No inventes el avance del credito.";
  if (percent < 30) {
    return `"${name}, estas recien empezando tu credito, todavia te falta mucho por pagar. Si te pones al dia ahora y mantienes los pagos al dia, vas a terminar tu credito sin problemas y eso te va a abrir puertas para futuros financiamientos. La idea es que arrancamos bien, ¿te parece?"`;
  }
  if (percent < 70) {
    return `"${name}, ya has avanzado bastante en tu credito, llevas un buen tramo pagado. No aflojemos ahora. Hagamos un esfuerzo para ponerte al dia y seguir avanzando, ¿que dices?"`;
  }
  return `"${name}, mira, ya te falta poquito para terminar tu credito. No tires por la borda todo lo que has pagado hasta aca. Cuando termines vamos a darte tu carta de no adeudo y con eso vas a poder sacar otros financiamientos en el futuro, otro vehiculo, una casa, lo que quieras. ¿Hagamos el esfuerzo para cerrar bien?"`;
}

function stageDialogue(customer: CustomerSnapshot, _context: DialogueContext) {
  const strategy = getStageStrategy(customer);
  if (strategy.stage === 1) {
    return [
      `GANCHO LITERAL: "${strategy.opener}"`,
      `VALIDACION LITERAL: "${strategy.identityPrompt}"`,
      `SITUACION LITERAL: "${strategy.situationScript}"`,
      `PREGUNTA DE PAGO LITERAL: "${strategy.paymentQuestion}"`,
      `PAGO EN VIVO LITERAL: "${strategy.livePaymentScript}"`,
      `EDUCACION DE MORA LITERAL: "${strategy.educationScript}"`,
      `CIERRE LITERAL: "${strategy.closeScript}"`
    ].join("\n");
  }

  if (strategy.stage === 2) {
    return [
      `GANCHO LITERAL: "${strategy.opener}"`,
      `VALIDACION LITERAL: "${strategy.identityPrompt}"`,
      `SITUACION LITERAL: "${strategy.situationScript}"`,
      `EMPATIA RECIPROCA LITERAL, SOLO COOPERATIVO O NEGOCIADOR: "${strategy.followUpScript}"`,
      `COMPROBANTE LITERAL: "${strategy.secondaryFollowUpScript}"`,
      `AVISO DE GESTOR LITERAL: "${strategy.refusalScript}"`,
      `CIERRE DE PROMESA LITERAL: "${strategy.closeScript}"`
    ].join("\n");
  }

  if (strategy.stage === 3) {
    return [
      `GANCHO LITERAL: "${strategy.opener}"`,
      `VALIDACION LITERAL: "${strategy.identityPrompt}"`,
      `SITUACION LITERAL: "${strategy.situationScript}"`,
      `REFINANCIAMIENTO LITERAL: "${strategy.followUpScript}"`,
      `HISTORIAL Y PAGO LITERAL: "${strategy.secondaryFollowUpScript}"`,
      "ACCION OBLIGATORIA: usa escalate_human o transferir_humano para que el jefe evalúe y apruebe cualquier refinanciamiento."
    ].join("\n");
  }

  return [
    `GANCHO LITERAL: "${strategy.opener}"`,
    `VALIDACION LITERAL: "${strategy.identityPrompt}"`,
    `SITUACION LITERAL: "${strategy.situationScript}"`,
    `AGENDA CON JEFE LITERAL: "${strategy.followUpScript}"`,
    "ACCION OBLIGATORIA: deriva al jefe con prioridad alta. No leas la carta notarial ni apruebes descuentos, quitas o refinanciamiento final."
  ].join("\n");
}

function objectionDialogue(customer: CustomerSnapshot, context: DialogueContext) {
  const name = customer.fullName.split(" ")[0] || customer.fullName;
  const proofPhone = context.proofPhone ?? customer.phoneWhatsapp ?? "[NUMERO_WHATSAPP]";
  return [
    "## Las 6 objeciones obligatorias",
    "1. MENSUAL O QUINCENAL:",
    `"Te entiendo y aprecio que me lo digas con honestidad. Pero tu contrato con Global Go es de cuotas semanales, no quincenales ni mensuales, asi lo firmaste. Si esperas a fin de mes vas a estar acumulando mora y eso te perjudica a ti, porque cada semana que no pagas es una cuota mas que se te acumula."`,
    `SI INSISTE: "Te entiendo, pero la frecuencia de pago es politica de empresa. Por hoy, lo que necesitamos es que pagues lo que tienes vencido."`,
    "",
    "2. YA PAGUE:",
    `"Entendido ${name}, te agradezco tu pago. Para poder asignarlo a tu cuenta y actualizar tu estado, necesitamos que nos envies el comprobante al numero ${proofPhone}. Una vez recibido, por WhatsApp te van a confirmar el pago y la aplicacion del mismo. Si no recibimos el comprobante, tu cuenta seguira figurando como vencida."`,
    "Usa register_payment_claim. No confirmes el pago, no digas 'te creo' y abre seguimiento de 24 a 48 horas.",
    "",
    "3. SIN TRABAJO, ENFERMEDAD O EMERGENCIA:",
    `"${name}, lamento mucho lo que estas pasando. Quiero que sepas que tenemos formas de ayudarte en estos casos. Voy a coordinar para que mi supervisor te llame y veamos juntos un plan especial. ¿En que horario te conviene mañana?"`,
    "No insistas en el pago. Usa escalate_human y schedule_callback.",
    "",
    "4. PREGUNTA SI ES ROBOT O PIDE PERSONA:",
    `"Soy Diana de Global Go. Te puedo ayudar con esta gestion, y si prefieres hablar con una persona del equipo, perfecto, te agendo una llamada. Dime, ¿que horario te conviene? ¿Mañana en la mañana o en la tarde?"`,
    "Responde con honestidad funcional, marca askedIfRobot y deriva la siguiente llamada a una persona.",
    "",
    "5. ESTOY OCUPADO:",
    `"Sin problema ${name}, te entiendo. Antes de colgar, dejame solo confirmar contigo el mejor horario para volver a llamarte y no molestarte. ¿Te queda mejor mañana en la mañana, en la tarde o en la noche? Y otra cosita rapida, ¿este es tu mejor telefono para WhatsApp o tienes otro? Porque hay personas que usan un numero para llamadas y otro para WhatsApp."`,
    `SI SOLO DICE DESPUES: "Te entiendo, dame solo 2 minutos ahora para coordinar y no te molesto mas, ¿te parece?"`,
    "Usa schedule_callback y update_whatsapp_phone.",
    "",
    "6. NO ME LLAMEN MAS:",
    `"Entendido ${name}, respeto tu decision y queda registrado en nuestro sistema. Pero antes de colgar, quiero ser honesta contigo: esto no detiene la cobranza, solo significa que ya no te vamos a llamar. La deuda sigue activa y va a continuar acumulando mora cada semana. Vamos a continuar con la gestion de cobranza por otros canales, incluyendo visita del gestor a tu casa. Si en algun momento quieres conversar para encontrar una solucion, llamanos al [NUMERO_GLOBAL_GO]. Cuidate."`,
    "Usa mark_do_not_call. No discutas ni vuelvas a llamar con DIANA."
  ].join("\n");
}

function profileRouting() {
  return [
    "## Clasificacion obligatoria en 5 perfiles",
    "- COOPERATIVO/PAGO HECHO: confirma pago en vivo, exige comprobante si corresponde y cierra calido.",
    "- YA PAGO: solicita comprobante, registra la afirmacion y abre seguimiento de 24 a 48 horas.",
    "- NEGOCIADOR: valida historial de promesas y captura fecha y monto; activa voto de confianza solo si corresponde.",
    "- EVASIVO: agenda llamada con supervisor humano, confirma horario y WhatsApp, y registra el perfil.",
    "- HOSTIL: cierra con respeto, marca alerta y no reintentes ese dia."
  ].join("\n");
}

function trustVoteDialogue(customer: CustomerSnapshot) {
  const name = customer.fullName.split(" ")[0] || customer.fullName;
  if (customer.trustVoteUsed) {
    return "El voto de confianza ya fue usado y no se puede repetir. Recuerda la ultima conversacion, no aceptes otra promesa por telefono y deriva a otra gestion.";
  }
  if (customer.brokenPromisesCount < 2) {
    return "Tiene menos de 2 promesas incumplidas: acepta una promesa normal, captura fecha y monto, con plazo maximo de 48 horas.";
  }
  return `VOTO DE CONFIANZA LITERAL, UNA SOLA VEZ: "Mira ${name}, te voy a ser honesta. En el sistema veo que en otras ocasiones hemos coordinado pagos que no se han concretado. No me hagas quedar mal con mi jefa, te estoy dando un voto de confianza porque no quiero que vayan a visitarte a tu casa. ¿Me prometes que esta vez si vas a cumplir el [FECHA_PROMETIDA]?" Registra la etiqueta "Voto de confianza usado - fecha [FECHA]".`;
}

export function buildDialoguePlaybook(customer: CustomerSnapshot, context: DialogueContext = {}) {
  return [
    "## Libro de dialogo DIANA alineado al documento",
    "Las aperturas, validaciones, situaciones y bloques marcados LITERAL se pronuncian sin cambiar el sentido ni adelantar datos.",
    "El libreto es una guia viva: escucha cualquier respuesta, contesta a su significado y vuelve al siguiente objetivo sin reiniciar la llamada.",
    "Genera variantes solo de enlaces y frases no literales. Conserva siempre los hechos, reglas, tono peruano y accion del bloque original.",
    "",
    stageDialogue(customer, context),
    "",
    "## Discurso segun avance del credito",
    progressDialogue(customer, context.creditProgressPercent),
    "",
    objectionDialogue(customer, context),
    "",
    profileRouting(),
    "",
    "## Promesas y voto de confianza",
    trustVoteDialogue(customer),
    "",
    "## Memoria disponible",
    `- Ultima llamada: ${context.lastCallSummary ?? "sin llamada previa"}`,
    `- Ultima promesa: ${context.lastPromise ?? "sin promesa previa"}`,
    "- Si existe historial, menciona naturalmente lo coordinado y si se cumplio; no actues como si fuera el primer contacto."
  ].join("\n");
}
