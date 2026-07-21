import type { CustomerSnapshot } from "../customers/customer.types.js";
import { spokenCount, spokenSoles } from "./spoken-money.js";

export type StageStrategy = {
  stage: 1 | 2 | 3 | 4;
  objective: string;
  tone: string;
  opener: string;
  identityPrompt: string;
  situationScript: string;
  paymentQuestion: string;
  livePaymentScript: string;
  followUpScript: string;
  secondaryFollowUpScript?: string;
  refusalScript?: string;
  trustVoteScript?: string;
  educationScript?: string;
  closeScript: string;
  botMayClosePayment: boolean;
  mustEscalateHuman: boolean;
};

type StageCustomer = Pick<CustomerSnapshot, "fullName" | "delinquencyStage"> &
  Partial<Pick<CustomerSnapshot, "currentOverdueInstallments" | "weeklyInstallmentAmount" | "totalOverdueAmount">>;

const proofInstruction = "WhatsApp de Global Go que te enviaremos";

export function getStageStrategy(customer: StageCustomer): StageStrategy {
  const nameParts = customer.fullName.trim().split(/\s+/).filter(Boolean);
  const firstName = nameParts[0] || customer.fullName;
  const name = /^iam$/i.test(firstName) && nameParts.length > 1 ? `señor ${nameParts.at(-1)}` : firstName;
  const overdue = customer.currentOverdueInstallments ?? 1;
  const overdueWords = spokenCount(overdue);
  const overdueNumber = Number(customer.currentOverdueInstallments);
  const effectiveStage = Number.isFinite(overdueNumber)
    ? overdueNumber <= 1
      ? 1
      : overdueNumber <= 4
        ? 2
        : overdueNumber <= 7
          ? 3
          : 4
    : customer.delinquencyStage;
  const weeklyWords = spokenSoles(customer.weeklyInstallmentAmount, 250);
  const paymentQuestion = `¿Sabes cómo realizar el pago de tu cuota? Tu cuota semanal es de ${weeklyWords}. Puedes pagar en agentes, en la app del banco, por Yape o Plin, o desde el link que te enviaremos. Si pagas por Yape, Plin, transferencia o ventanilla, es obligatorio que nos envíes el comprobante al ${proofInstruction} para asignar tu pago.`;
  const livePaymentScript = "Para que esto quede resuelto hoy mismo, ¿qué tal si haces el pago ahora mientras estamos en la llamada? Te espero en línea, abre tu app o tu Yape, son dos minutos. Yo te confirmo apenas entre, ¿te parece?";

  switch (effectiveStage) {
    case 1:
      return {
        stage: 1,
        objective: "Cobranza cordial, pedir pago hoy y permitir promesa maxima de 48 horas.",
        tone: "Cordial, asume buena fe y evita toda agresion.",
        opener: `Hola ${name}, te llamo de Global Go. Mira, te marco porque vi algo en tu cuenta que quería revisar contigo personalmente. ¿Tienes un minuto?`,
        identityPrompt: "Para confirmar que estoy hablando con la persona correcta, ¿me puedes decir tu fecha de nacimiento por favor?",
        situationScript: `Mira ${name}, notamos que tu primera cuota aún no ha sido cancelada. Queremos asegurarnos de que no hayas tenido ningún inconveniente con el proceso de pago. Cuéntame, ¿qué pasó?`,
        paymentQuestion,
        livePaymentScript,
        followUpScript: paymentQuestion,
        secondaryFollowUpScript: livePaymentScript,
        educationScript: `${name}, te lo digo de buena onda: si te pones al día hoy, la mora no sigue creciendo y mantienes tu cronograma limpio. Cada semana que pasa es una cuota más que se te acumula.`,
        closeScript: `Perfecto ${name}, te llegará un mensaje al toque con el link y los datos. Cualquier cosa nos escribes por WhatsApp. Que tengas un buen día.`,
        botMayClosePayment: true,
        mustEscalateHuman: false
      };
    case 2:
      return {
        stage: 2,
        objective: "Cobranza firme, capturar motivo, pedir pago hoy y validar promesas incumplidas.",
        tone: "Firme pero cercano.",
        opener: `Hola ${name}, te llamo de Global Go. Necesito hablar contigo de algo importante sobre tu crédito vehicular, esto no puede esperar. ¿Me puedes atender un momento?`,
        identityPrompt: "Antes de seguir, ¿me confirmas tu fecha de nacimiento por favor?",
        situationScript: `Mira ${name}, analizando tu cronograma, cuentas con ${overdueWords} cuotas vencidas. Tienes que cancelar hoy. Te recuerdo que al incumplir con los pagos del crédito se activa la opción de retención del vehículo. ¿Qué ha pasado, por qué no has podido pagar?`,
        paymentQuestion,
        livePaymentScript,
        followUpScript: `${name}, te voy a hablar de corazón. Yo de verdad te quiero ayudar. Y te soy honesta, también es mi trabajo, si no logro coordinar contigo me afecta a mí con mi desempeño. Pero más allá de eso, no quiero que llegue un cobrador a tu casa, eso es incómodo para ti, para tu familia, para tus vecinos. Hagamos algo: ¿puedes hacer el pago ahora mientras hablamos? Yo tengo toda la paciencia para esperarte en línea.`,
        secondaryFollowUpScript: `Importante ${name}: si pagas por Yape, Plin, transferencia o ventanilla, es obligatorio que nos envíes el comprobante al ${proofInstruction}. Sin el comprobante, tu pago no podrá ser asignado y va a seguir figurando como vencido.`,
        refusalScript: "Si no podemos coordinar el pago por este medio, vamos a tener que enviar a un gestor de cobranza a tu domicilio. Preferimos no llegar a ese punto y resolverlo hoy contigo por teléfono.",
        trustVoteScript: `Mira ${name}, te voy a ser honesta. En el sistema veo que en otras ocasiones hemos coordinado pagos que no se han concretado. No me hagas quedar mal con mi jefa, te estoy dando un voto de confianza porque no quiero que vayan a visitarte a tu casa. ¿Me prometes que esta vez sí vas a cumplir el [FECHA_PROMETIDA]?`,
        closeScript: `Perfecto ${name}, anoté que vas a pagar [MONTO_PROMETIDO] el [FECHA_PROMETIDA]. Te llegará un WhatsApp con el link y los datos. Te mando recordatorio el día antes y el día mismo.`,
        botMayClosePayment: true,
        mustEscalateHuman: false
      };
    case 3:
      return {
        stage: 3,
        objective: "Urgencia prelegal y derivacion a jefe para evaluar refinanciamiento.",
        tone: "Urgente, honesto y enfocado en no perder al cliente.",
        opener: `Hola ${name}, te llamo de Global Go. Estamos a punto de tomar una decisión sobre tu vehículo y antes de hacerlo quería darte la oportunidad de hablar conmigo. ¿Tienes un par de minutos?`,
        identityPrompt: "Antes de continuar, confírmame tu fecha de nacimiento por favor.",
        situationScript: `${name}, tu crédito vehicular registra ${overdueWords} cuotas vencidas y ya se activó el procedimiento de retención del vehículo. Te soy honesto: nuestros gestores ya están programados para visitarte en tu casa. Pero antes de eso, te llamo porque queremos darte una oportunidad de arreglar esto sin llegar a ese punto. No queremos perderte como cliente. ¿Me puedes contar qué pasó?`,
        paymentQuestion,
        livePaymentScript,
        followUpScript: `Mira ${name}, te voy a ofrecer algo importante. Podemos refinanciar tu cronograma. Eso significa que pagas las cuotas que puedas ahora SIN mora, hacemos un borrón y cuenta nueva, y reorganizamos lo que falta para que no se te siga acumulando. Lo que más queremos es que estés al día, no perderte como cliente. Para hacer esto, mi jefe necesita conversar contigo. Podemos coordinar que vaya a tu casa, lo recibes ahí, o si prefieres vienes a nuestras oficinas, o por último por teléfono. ¿Cuál te queda mejor? Si me das tu dirección, hoy mismo coordinamos la visita.`,
        secondaryFollowUpScript: `${name}, piénsalo bien: pagar este préstamo te va a ayudar muchísimo con tu historial crediticio. Cuando termines de pagar vas a tener carta de no adeudo y vas a poder sacar otros financiamientos en el futuro, tu casa, otro vehículo, lo que necesites. Si hoy no puedes refinanciar todavía, al menos paguemos lo que puedas ahora sin la mora, esa mora la pasamos al final del cronograma. Lo importante es que te pongas al día y no se siga acumulando. ¿Cuántas cuotas puedes pagar hoy?`,
        closeScript: "Coordina una conversación con el jefe en casa, oficina o por teléfono. DIANA presenta las opciones, pero no aprueba ni cierra el refinanciamiento.",
        botMayClosePayment: false,
        mustEscalateHuman: true
      };
    default:
      return {
        stage: 4,
        objective: "Derivacion prioritaria al jefe para intentar salvar la relacion y el credito.",
        tone: "Formal, serio, humano y sin leer el discurso legal completo.",
        opener: `Hola ${name}, te llamo de Global Go. Mira, tu situación es delicada pero mi jefe me pidió específicamente que te llamara antes de cualquier acción legal porque quiere darte una última oportunidad de arreglar esto juntos. ¿Tienes un momento para conversar?`,
        identityPrompt: "Para registrar formalmente esta comunicación, ¿me confirmas tu fecha de nacimiento?",
        situationScript: `${name}, tu crédito tiene ${overdueWords} cuotas vencidas y ya está en proceso de resolución de contrato. Esto significa que vamos a tener que tomar tu vehículo. Pero antes de eso, mi jefe quiere conversar contigo personalmente para ver si hay alguna forma de ayudarte. Podemos refinanciar todo, hacer un cronograma nuevo, lo que sea necesario. No queremos perderte como cliente. ¿Cuándo te parece bien que mi jefe te llame o vaya a verte? Lo ideal sería hoy o mañana a más tardar.`,
        paymentQuestion,
        livePaymentScript,
        followUpScript: `Perfecto ${name}, voy a coordinar con mi jefe para [HOY_O_MANANA] a las [HORA]. Dime: ¿prefieres que vaya a tu casa para conversar con calma? ¿O prefieres venir a nuestras oficinas? ¿O quieres que te llame por teléfono? Si me das tu dirección hoy mismo coordinamos. La idea es que mi jefe te explique todas las opciones que tenemos para ayudarte, incluyendo refinanciar tu cronograma. Pagar este préstamo te va a ayudar mucho con tu historial crediticio para futuros financiamientos. ¿Qué te parece mejor?`,
        closeScript: "Agenda con el jefe hoy o mañana, en casa, oficina o por teléfono. DIANA no lee la carta notarial ni aprueba la negociación final.",
        botMayClosePayment: false,
        mustEscalateHuman: true
      };
  }
}
