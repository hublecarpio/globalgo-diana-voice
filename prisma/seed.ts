import "../src/config/env.js";
import { PrismaClient } from "@prisma/client";
import bcrypt from "bcryptjs";
import { env } from "../src/config/env.js";
import { listRolePermissions } from "../src/modules/roles/role-policy.js";

const prisma = new PrismaClient();

const now = new Date();
const day = 86_400_000;

function daysAgo(days: number) {
  return new Date(now.getTime() - days * day);
}

function daysFromNow(days: number) {
  return new Date(now.getTime() + days * day);
}

function dateOnly(date: Date) {
  return new Date(date.toISOString().slice(0, 10));
}

async function resetDemoData() {
  await prisma.scriptUsage.deleteMany();
  await prisma.voiceTurn.deleteMany();
  await prisma.voiceSession.deleteMany();
  await prisma.qualityReview.deleteMany();
  await prisma.whatsappMessage.deleteMany();
  await prisma.humanEscalation.deleteMany();
  await prisma.paymentClaim.deleteMany();
  await prisma.paymentPromise.deleteMany();
  await prisma.callTurn.deleteMany();
  await prisma.callEvent.deleteMany();
  await prisma.call.deleteMany();
  await prisma.campaignCustomer.deleteMany();
  await prisma.campaign.deleteMany();
  await prisma.systemLog.deleteMany();
  await prisma.outboxEvent.deleteMany();
  await prisma.auditLog.deleteMany();
  await prisma.holiday.deleteMany();
  await prisma.providerConfig.deleteMany();
  await prisma.telephonyAccount.deleteMany();
  await prisma.rolePermission.deleteMany();
  await prisma.customer.deleteMany();
  await prisma.user.deleteMany();
}

// Bloques de guion pre-renderizables (Fase 2 flow mode). Variant 1 de cada clave.
// Fuente de verdad: docs-brief-funcional.md secciones 6, 8 y 11.5 + frases validadas.
// Los placeholders se guardan estilo brief: [Nombre], [N], [Monto], [MontoTotal], [fecha], [hora].
// Adaptaciones para audio hablado (mismo criterio que stage.strategy.ts):
// - "S/ [Monto]" -> "[Monto]" (la var llega ya en palabras: "doscientos treinta soles").
// - "al número [XXXXX]" -> "al WhatsApp de Global Go que te enviaremos".
// - "son 2 minutos" -> "son dos minutos" (numeros siempre en palabras).
// El seed NO renderiza audio: deja audioStatus PENDING (el render lo dispara el service).
const scriptProofChannel = "WhatsApp de Global Go que te enviaremos";
const scriptPaymentQuestion = `¿Sabes cómo realizar el pago de tu cuota? Tu cuota semanal es de [Monto]. Puedes pagar en agentes, en la app del banco, por Yape o Plin, o desde el link que te enviaremos. Si pagas por Yape, Plin, transferencia o ventanilla, es obligatorio que nos envíes el comprobante al ${scriptProofChannel} para asignar tu pago.`;
const scriptLivePayment = "Para que esto quede resuelto hoy mismo, ¿qué tal si haces el pago ahora mientras estamos en la llamada? Te espero en línea, abre tu app o tu Yape, son dos minutos. Yo te confirmo apenas entre, ¿te parece?";

type ScriptBlockSeed = { key: string; stage: number | null; etapa: string; text: string };

const scriptBlockSeeds: ScriptBlockSeed[] = [
  // ---- Tramo 1 (primera cuota impaga) — brief 6.1
  { key: "t1.opener", stage: 1, etapa: "GANCHO", text: "Hola [Nombre], te llamo de Global Go. Mira, te marco porque vi algo en tu cuenta que quería revisar contigo personalmente. ¿Tienes un minuto?" },
  { key: "t1.identidad", stage: 1, etapa: "VALIDACION", text: "Para confirmar que estoy hablando con la persona correcta, ¿me puedes decir tu fecha de nacimiento por favor?" },
  { key: "t1.situacion", stage: 1, etapa: "SITUACION", text: "Mira [Nombre], notamos que tu primera cuota aún no ha sido cancelada. Queremos asegurarnos de que no hayas tenido ningún inconveniente con el proceso de pago. Cuéntame, ¿qué pasó?" },
  { key: "t1.pregunta_pago", stage: 1, etapa: "SABES_PAGAR", text: scriptPaymentQuestion },
  { key: "t1.pago_vivo", stage: 1, etapa: "PAGO_VIVO", text: scriptLivePayment },
  { key: "t1.educacion", stage: 1, etapa: "ESCUCHA", text: "[Nombre], te lo digo de buena onda: si te pones al día hoy, la mora no sigue creciendo y mantienes tu cronograma limpio. Cada semana que pasa es una cuota más que se te acumula." },
  { key: "t1.cierre", stage: 1, etapa: "CIERRE", text: "Perfecto [Nombre], te llegará un mensaje al toque con el link y los datos. Cualquier cosa nos escribes por WhatsApp. Que tengas un buen día." },

  // ---- Tramo 2 (2 a 4 cuotas vencidas) — brief 6.2
  { key: "t2.opener", stage: 2, etapa: "GANCHO", text: "Hola [Nombre], te llamo de Global Go. Necesito hablar contigo de algo importante sobre tu crédito vehicular, esto no puede esperar. ¿Me puedes atender un momento?" },
  { key: "t2.identidad", stage: 2, etapa: "VALIDACION", text: "Antes de seguir, ¿me confirmas tu fecha de nacimiento por favor?" },
  { key: "t2.situacion", stage: 2, etapa: "SITUACION", text: "Mira [Nombre], analizando tu cronograma, cuentas con [N] cuotas vencidas. Tienes que cancelar hoy. Te recuerdo que al incumplir con los pagos del crédito se activa la opción de retención del vehículo. ¿Qué ha pasado, por qué no has podido pagar?" },
  { key: "t2.pregunta_pago", stage: 2, etapa: "SABES_PAGAR", text: scriptPaymentQuestion },
  { key: "t2.pago_vivo", stage: 2, etapa: "PAGO_VIVO", text: scriptLivePayment },
  { key: "t2.empatia", stage: 2, etapa: "ESCUCHA", text: "[Nombre], te voy a hablar de corazón. Yo de verdad te quiero ayudar. Y te soy honesta, también es mi trabajo, si no logro coordinar contigo me afecta a mí con mi desempeño. Pero más allá de eso, no quiero que llegue un cobrador a tu casa, eso es incómodo para ti, para tu familia, para tus vecinos. Hagamos algo: ¿puedes hacer el pago ahora mientras hablamos? Yo tengo toda la paciencia para esperarte en línea." },
  { key: "t2.comprobante", stage: 2, etapa: "ESCUCHA", text: `Importante [Nombre]: si pagas por Yape, Plin, transferencia o ventanilla, es obligatorio que nos envíes el comprobante al ${scriptProofChannel}. Sin el comprobante, tu pago no podrá ser asignado y va a seguir figurando como vencido.` },
  { key: "t2.gestor", stage: 2, etapa: "ESCUCHA", text: "Si no podemos coordinar el pago por este medio, vamos a tener que enviar a un gestor de cobranza a tu domicilio. Preferimos no llegar a ese punto y resolverlo hoy contigo por teléfono." },
  { key: "t2.voto", stage: 2, etapa: "ESCUCHA", text: "Mira [Nombre], te voy a ser honesta. En el sistema veo que en otras ocasiones hemos coordinado pagos que no se han concretado. No me hagas quedar mal con mi jefa, te estoy dando un voto de confianza porque no quiero que vayan a visitarte a tu casa. ¿Me prometes que esta vez sí vas a cumplir el [fecha]?" },
  { key: "t2.cierre", stage: 2, etapa: "CIERRE", text: "Perfecto [Nombre], anoté que vas a pagar [Monto] el [fecha]. Te llegará un WhatsApp con el link y los datos. Te mando recordatorio el día antes y el día mismo." },

  // ---- Tramo 3 (5 a 7 cuotas vencidas) — brief 6.3 (cierre t3 no es texto hablado)
  { key: "t3.opener", stage: 3, etapa: "GANCHO", text: "Hola [Nombre], te llamo de Global Go. Estamos a punto de tomar una decisión sobre tu vehículo y antes de hacerlo quería darte la oportunidad de hablar conmigo. ¿Tienes un par de minutos?" },
  { key: "t3.identidad", stage: 3, etapa: "VALIDACION", text: "Antes de continuar, confírmame tu fecha de nacimiento por favor." },
  { key: "t3.situacion", stage: 3, etapa: "SITUACION", text: "[Nombre], tu crédito vehicular registra [N] cuotas vencidas y ya se activó el procedimiento de retención del vehículo. Te soy honesto: nuestros gestores ya están programados para visitarte en tu casa. Pero antes de eso, te llamo porque queremos darte una oportunidad de arreglar esto sin llegar a ese punto. No queremos perderte como cliente. ¿Me puedes contar qué pasó?" },
  { key: "t3.pregunta_pago", stage: 3, etapa: "SABES_PAGAR", text: scriptPaymentQuestion },
  { key: "t3.pago_vivo", stage: 3, etapa: "PAGO_VIVO", text: scriptLivePayment },
  { key: "t3.refinanciamiento", stage: 3, etapa: "ESCUCHA", text: "Mira [Nombre], te voy a ofrecer algo importante. Podemos refinanciar tu cronograma. Eso significa que pagas las cuotas que puedas ahora SIN mora, hacemos un borrón y cuenta nueva, y reorganizamos lo que falta para que no se te siga acumulando. Lo que más queremos es que estés al día, no perderte como cliente. Para hacer esto, mi jefe necesita conversar contigo. Podemos coordinar que vaya a tu casa, lo recibes ahí, o si prefieres vienes a nuestras oficinas, o por último por teléfono. ¿Cuál te queda mejor? Si me das tu dirección, hoy mismo coordinamos la visita." },
  { key: "t3.historial", stage: 3, etapa: "ESCUCHA", text: "[Nombre], piénsalo bien: pagar este préstamo te va a ayudar muchísimo con tu historial crediticio. Cuando termines de pagar vas a tener carta de no adeudo y vas a poder sacar otros financiamientos en el futuro, tu casa, otro vehículo, lo que necesites. Si hoy no puedes refinanciar todavía, al menos paguemos lo que puedas ahora sin la mora, esa mora la pasamos al final del cronograma. Lo importante es que te pongas al día y no se siga acumulando. ¿Cuántas cuotas puedes pagar hoy?" },

  // ---- Tramo 4 (8 o mas cuotas vencidas) — brief 6.4 (cierre t4 no es texto hablado)
  { key: "t4.opener", stage: 4, etapa: "GANCHO", text: "Hola [Nombre], te llamo de Global Go. Mira, tu situación es delicada pero mi jefe me pidió específicamente que te llamara antes de cualquier acción legal porque quiere darte una última oportunidad de arreglar esto juntos. ¿Tienes un momento para conversar?" },
  { key: "t4.identidad", stage: 4, etapa: "VALIDACION", text: "Para registrar formalmente esta comunicación, ¿me confirmas tu fecha de nacimiento?" },
  { key: "t4.situacion", stage: 4, etapa: "SITUACION", text: "[Nombre], tu crédito tiene [N] cuotas vencidas y ya está en proceso de resolución de contrato. Esto significa que vamos a tener que tomar tu vehículo. Pero antes de eso, mi jefe quiere conversar contigo personalmente para ver si hay alguna forma de ayudarte. Podemos refinanciar todo, hacer un cronograma nuevo, lo que sea necesario. No queremos perderte como cliente. ¿Cuándo te parece bien que mi jefe te llame o vaya a verte? Lo ideal sería hoy o mañana a más tardar." },
  { key: "t4.pregunta_pago", stage: 4, etapa: "SABES_PAGAR", text: scriptPaymentQuestion },
  { key: "t4.pago_vivo", stage: 4, etapa: "PAGO_VIVO", text: scriptLivePayment },
  { key: "t4.agenda_jefe", stage: 4, etapa: "ESCUCHA", text: "Perfecto [Nombre], voy a coordinar con mi jefe para [fecha] a las [hora]. Dime: ¿prefieres que vaya a tu casa para conversar con calma? ¿O prefieres venir a nuestras oficinas? ¿O quieres que te llame por teléfono? Si me das tu dirección hoy mismo coordinamos. La idea es que mi jefe te explique todas las opciones que tenemos para ayudarte, incluyendo refinanciar tu cronograma. Pagar este préstamo te va a ayudar mucho con tu historial crediticio para futuros financiamientos. ¿Qué te parece mejor?" },

  // ---- Globales — brief 8 y 11.5 + frases validadas
  { key: "g.datos_cruzados", stage: null, etapa: "GLOBAL", text: "Disculpa la molestia, parece que tengo los datos cruzados. Voy a verificar y te contacto luego." },
  { key: "g.te_escucho", stage: null, etapa: "GLOBAL", text: "Si, te escucho." },
  { key: "g.no_entiendo", stage: null, etapa: "GLOBAL", text: "Perdón, no te escuché bien, ¿me puedes repetir?" },
  { key: "g.sigues_ahi", stage: null, etapa: "GLOBAL", text: "¿Sigues ahí?" },
  { key: "g.corte_llamada", stage: null, etapa: "GLOBAL", text: "Parece que se cortó la llamada, te voy a marcar de nuevo en un momento." },
  { key: "g.robot", stage: null, etapa: "GLOBAL", text: "Soy Diana de Global Go; te puedo ayudar con esta gestion, y si prefieres te paso con una persona del equipo. ¿Que horario te conviene? ¿Mañana en la mañana o en la tarde?" },
  { key: "g.no_llamar", stage: null, etapa: "GLOBAL", text: "Entendido [Nombre], respeto tu decisión y queda registrado en nuestro sistema. Pero antes de colgar, quiero ser honesta contigo: esto no detiene la cobranza, solo significa que ya no te vamos a llamar. La deuda sigue activa y va a continuar acumulando mora cada semana. Vamos a continuar con la gestión de cobranza por otros canales, incluyendo visita del gestor a tu casa. Si en algún momento quieres conversar para encontrar una solución, escríbenos al WhatsApp de Global Go. Cuídate." },
  { key: "g.ya_pago", stage: null, etapa: "GLOBAL", text: `Entendido [Nombre], te agradezco tu pago. Para poder asignarlo a tu cuenta y actualizar tu estado, necesitamos que nos envíes el comprobante al ${scriptProofChannel}. Una vez recibido, por WhatsApp te van a confirmar el pago y la aplicación del mismo. Si no recibimos el comprobante, tu cuenta seguirá figurando como vencida.` },
  { key: "g.frecuencia", stage: null, etapa: "GLOBAL", text: "Te entiendo y aprecio que me lo digas con honestidad. Pero tu contrato con Global Go es de cuotas semanales, no quincenales ni mensuales, así lo firmaste. Si esperas a fin de mes vas a estar acumulando mora y eso te perjudica a ti, porque cada semana que no pagas es una cuota más que se te acumula." },
  { key: "g.enfermo", stage: null, etapa: "GLOBAL", text: "[Nombre], lamento mucho lo que estás pasando. Quiero que sepas que tenemos formas de ayudarte en estos casos. Voy a coordinar para que mi supervisor te llame y veamos juntos un plan especial. ¿En qué horario te conviene mañana?" },
  { key: "g.ocupado", stage: null, etapa: "GLOBAL", text: "Sin problema [Nombre], te entiendo. Antes de colgar, déjame solo confirmar contigo el mejor horario para volver a llamarte y no molestarte. ¿Te queda mejor mañana en la mañana, en la tarde, o en la noche? Y otra cosita rápida, ¿este es tu mejor teléfono para WhatsApp o tienes otro?" },
  { key: "g.buzon", stage: null, etapa: "GLOBAL", text: "Hola, te habla Diana de Global Go. Tengo un tema pendiente que revisar contigo. Te vuelvo a llamar en otro momento y también te escribiremos por WhatsApp. Que tengas un buen día." },
  { key: "g.despedida_validada", stage: null, etapa: "GLOBAL", text: "Listo, quedamos así entonces. Cualquier cosa nos escribes por WhatsApp. Que tengas un buen día." },
  { key: "g.tercero", stage: null, etapa: "GLOBAL", text: "Gracias, disculpa la molestia. Necesito conversar un tema personal con el titular de la línea. ¿Sabes en qué horario lo puedo ubicar en este número, o tiene otro número donde llamarlo?" }
];

async function seedScriptBlocks() {
  for (const block of scriptBlockSeeds) {
    const where = { key_variant: { key: block.key, variant: 1 } };
    const existing = await prisma.scriptBlock.findUnique({ where });
    const textChanged = !existing || existing.text !== block.text;
    await prisma.scriptBlock.upsert({
      where,
      create: { key: block.key, stage: block.stage, etapa: block.etapa, variant: 1, text: block.text, audioStatus: "PENDING", active: true },
      update: {
        stage: block.stage,
        etapa: block.etapa,
        text: block.text,
        ...(textChanged ? { audioStatus: "PENDING", audioPath: null } : {})
      }
    });
  }
}

async function main() {
  await resetDemoData();
  await seedScriptBlocks();

  const adminHash = await bcrypt.hash("admin123", 10);
  const supervisorHash = await bcrypt.hash("supervisor123", 10);
  const qaHash = await bcrypt.hash("qa123", 10);
  const collectorHash = await bcrypt.hash("cobranza123", 10);
  const readOnlyHash = await bcrypt.hash("lectura123", 10);

  const admin = await prisma.user.create({
    data: { name: "Admin DIANA", email: "admin@globalgo.local", passwordHash: adminHash, role: "ADMIN" }
  });
  const supervisor = await prisma.user.create({
    data: { name: "Carla Rivas", email: "supervisor@globalgo.local", passwordHash: supervisorHash, role: "SUPERVISOR" }
  });
  const qa = await prisma.user.create({
    data: { name: "QA Cobranza", email: "qa@globalgo.local", passwordHash: qaHash, role: "QA" }
  });
  await prisma.user.create({
    data: { name: "Gestor Cobranza", email: "cobranza@globalgo.local", passwordHash: collectorHash, role: "COBRANZA" }
  });
  await prisma.user.create({
    data: { name: "Consulta Direccion", email: "lectura@globalgo.local", passwordHash: readOnlyHash, role: "SOLO_LECTURA" }
  });

  await prisma.rolePermission.createMany({
    data: listRolePermissions().map((item) => ({
      role: item.role as any,
      permission: item.permission,
      description: item.description
    })),
    skipDuplicates: true
  });

  const telephonyAccount = await prisma.telephonyAccount.create({
    data: {
      alias: env.ASTERISK_ALIAS,
      provider: "ASTERISK",
      accountNumber: env.ASTERISK_ACCOUNT,
      sipUri: env.ASTERISK_URI,
      callerIds: [env.ASTERISK_ACCOUNT],
      passwordSecret: env.ASTERISK_PASSWORD_SECRET,
      allowSip: true,
      allowInterconnection: true,
      allowPinFree: false,
      active: true,
      audioSocketHost: env.ASTERISK_AUDIOSOCKET_HOST,
      audioSocketPort: env.ASTERISK_AUDIOSOCKET_PORT
    }
  });

  await prisma.providerConfig.createMany({
    data: [
      { provider: "openai", service: "stt", mode: env.VOICE_MODE, settings: { model: env.OPENAI_STT_MODEL, configured: Boolean(env.OPENAI_API_KEY) } },
      { provider: "openai", service: "llm", mode: env.VOICE_MODE, settings: { model: env.OPENAI_LLM_MODEL, tools: ["register_promise", "payment_claim", "escalate_human", "do_not_call", "payment_link"], configured: Boolean(env.OPENAI_API_KEY) } },
      { provider: "auto", service: "tts", mode: env.TTS_PROVIDER, settings: { openaiModel: env.OPENAI_TTS_MODEL, openaiVoice: env.OPENAI_TTS_VOICE, edgeVoice: env.EDGE_TTS_VOICE, openaiConfigured: Boolean(env.OPENAI_API_KEY) } },
      { provider: "chatwoot", service: "crm", mode: env.CHATWOOT_BASE_URL ? "http" : "mock", settings: { configured: Boolean(env.CHATWOOT_BASE_URL && env.CHATWOOT_ACCESS_TOKEN) } }
    ]
  });

  await prisma.holiday.createMany({
    data: [
      { date: dateOnly(new Date("2026-06-29")), name: "San Pedro y San Pablo", active: true },
      { date: dateOnly(new Date("2026-07-28")), name: "Fiestas Patrias", active: true },
      { date: dateOnly(new Date("2026-07-29")), name: "Fiestas Patrias", active: true }
    ]
  });

  const customerTemplates = [
    ["GG-1001", "70451239", "Juan Carlos Medina", 1, 1, "Toyota Yaris", "CONTACTADO", "PROMESA"],
    ["GG-1002", "70678122", "Rosa Elena Quispe", 1, 1, "Kia Picanto", "NUEVO", "EN_MORA"],
    ["GG-1003", "71880945", "Miguel Angel Salazar", 1, 1, "Hyundai Grand i10", "NO_CONTESTA", "EN_MORA"],
    ["GG-2001", "72145677", "Maria Fernanda Torres", 2, 3, "Nissan Versa", "CONTACTADO", "PROMESA"],
    ["GG-2002", "73001842", "Carlos Alberto Paredes", 2, 4, "Chevrolet Sail", "CONTACTADO", "YA_PAGO"],
    ["GG-2003", "73345610", "Fiorella Carmen Diaz", 2, 2, "Toyota Etios", "CONTACTADO", "PAGO_EN_VIVO"],
    ["GG-2004", "74120987", "Luis Enrique Vargas", 2, 4, "Suzuki Swift", "HOSTIL", "ESCALAR"],
    ["GG-3001", "75234567", "Pedro Antonio Huaman", 3, 6, "Hyundai Accent", "CONTACTADO", "DERIVADO"],
    ["GG-3002", "75999123", "Ana Lucia Castillo", 3, 5, "Kia Rio", "NO_CONTESTA", "ILOCALIZABLE"],
    ["GG-4001", "76888011", "Victor Manuel Ramos", 4, 9, "Toyota Corolla", "CONTACTADO", "JEFE"],
    ["GG-4002", "77551190", "Patricia Milagros Vega", 4, 8, "Nissan Sentra", "NO_LLAMAR", "BLOQUEADO"],
    ["GG-4003", "77900331", "Jose Miguel Cabrera", 4, 10, "Chevrolet Onix", "ROBOT", "HUMANO"]
  ] as const;

  const customers = [];
  for (const [index, row] of customerTemplates.entries()) {
    const [externalId, dni, fullName, stage, overdue, vehicleModel, contactStatus, collectionStatus] = row;
    const weeklyAmount = 230 + stage * 35 + (index % 3) * 10;
    customers.push(
      await prisma.customer.create({
        data: {
          externalId,
          dni,
          fullName,
          birthDate: dateOnly(new Date(1986 + index, index % 12, 10 + (index % 18))),
          phonePrimary: `9${String(84000000 + index * 731).padStart(8, "0")}`,
          phoneSecondary: index % 3 === 0 ? `9${String(75000000 + index * 811).padStart(8, "0")}` : null,
          phoneWhatsapp: `9${String(84000000 + index * 731).padStart(8, "0")}`,
          vehicleModel,
          currentOverdueInstallments: overdue,
          weeklyInstallmentAmount: `${weeklyAmount}.00`,
          totalOverdueAmount: `${weeklyAmount * overdue}.00`,
          delinquencyStage: stage,
          lastPaymentDate: dateOnly(daysAgo(7 + overdue * 5)),
          brokenPromisesCount: stage === 2 ? 2 : stage >= 3 ? 3 : index % 2,
          trustVoteUsed: externalId === "GG-2001" || externalId === "GG-4001",
          trustVoteUsedAt: externalId === "GG-2001" || externalId === "GG-4001" ? daysAgo(4) : null,
          doNotCall: contactStatus === "NO_LLAMAR",
          askedIfRobot: contactStatus === "ROBOT",
          preferredPaymentFrequency: externalId === "GG-2002" ? "MENSUAL" : null,
          contactStatus,
          collectionStatus,
          lastCallAt: daysAgo(index % 6),
          nextAction: collectionStatus === "JEFE" ? "AGENDAR_JEFE_HOY" : collectionStatus === "PROMESA" ? "RECORDAR_PROMESA" : "LLAMAR"
        }
      })
    );
  }

  const campaign = await prisma.campaign.create({
    data: {
      name: "Cartera temprana y prelegal - Junio",
      description: "Campaña demo DIANA con tramos 1 a 4, promesas, pagos, escalaciones y clientes bloqueados.",
      status: "ACTIVA",
      startDate: dateOnly(daysAgo(3)),
      endDate: dateOnly(daysFromNow(11)),
      allowedStartTime: "08:00",
      allowedEndTime: "21:00",
      maxAttemptsPerDay: 3,
      maxAttemptsPerWeek: 3,
      createdBy: admin.id
    }
  });

  for (const [index, customer] of customers.entries()) {
    await prisma.campaignCustomer.create({
      data: {
        campaignId: campaign.id,
        customerId: customer.id,
        status: customer.doNotCall || customer.askedIfRobot ? "EXCLUIDO" : index < 8 ? "EN_GESTION" : "PENDIENTE",
        attemptsCount: index % 5,
        attemptsThisWeek: index % 3,
        lastAttemptAt: index < 10 ? daysAgo(index % 4) : null,
        nextAttemptAt: customer.doNotCall || customer.askedIfRobot ? null : daysFromNow(index % 3),
        excludedReason: customer.doNotCall ? "DO_NOT_CALL" : customer.askedIfRobot ? "ASKED_IF_ROBOT_HUMAN_ONLY" : null
      }
    });
  }

  const callScenarios = [
    [0, "PAYMENT_PROMISE", "PROMETE_PAGAR", "NEGOCIADOR", "COMPLETED", 92, "Promesa por primera cuota. Cliente entendio canales de pago.", "seed-trace-001"],
    [3, "PAYMENT_PROMISE", "PROMETE_PAGAR", "NEGOCIADOR", "COMPLETED", 148, "Se aplico voto de confianza y promesa para viernes.", "seed-trace-002"],
    [4, "CLAIMED_ALREADY_PAID", "YA_PAGO", "YA_PAGO", "COMPLETED", 77, "Cliente afirmo pago por Yape sin comprobante. Se abrio seguimiento.", "seed-trace-003"],
    [5, "PAYMENT_LIVE", "PAGA_AHORA", "COOPERATIVO", "COMPLETED", 132, "Cliente pago en vivo con tarjeta web.", "seed-trace-004"],
    [6, "HOSTILE", "HOSTIL", "HOSTIL", "COMPLETED", 33, "Cliente hostil. No reintentar hoy.", "seed-trace-005"],
    [7, "ESCALATED_HUMAN", "SIN_TRABAJO", "EVASIVO", "COMPLETED", 105, "Cliente sin trabajo. Derivado a supervisor.", "seed-trace-006"],
    [8, "NO_ANSWER", "SILENCIO", "EVASIVO", "NO_ANSWER", 0, "No contesta tercer intento semanal.", "seed-trace-007"],
    [9, "ESCALATED_HUMAN", "SOLICITA_HUMANO", "NEGOCIADOR", "COMPLETED", 121, "Tramo 4 agendado con jefe para visita.", "seed-trace-008"],
    [10, "DO_NOT_CALL", "NO_LLAMAR", "HOSTIL", "COMPLETED", 41, "Cliente pidio no llamar mas. Bloqueado para bot.", "seed-trace-009"],
    [11, "ESCALATED_HUMAN", "PREGUNTA_ROBOT", "EVASIVO", "COMPLETED", 58, "Cliente pregunto si DIANA era robot. Derivar a humano.", "seed-trace-010"]
  ] as const;

  const calls = [];
  for (const [i, scenario] of callScenarios.entries()) {
    const [customerIndex, result, intent, profile, status, duration, summary, traceId] = scenario;
    const customer = customers[customerIndex];
    const startedAt = duration > 0 ? daysAgo(i % 5) : null;
    const endedAt = startedAt ? new Date(startedAt.getTime() + duration * 1000) : null;

    const call = await prisma.call.create({
      data: {
        retellCallId: `retell_demo_${String(i + 1).padStart(3, "0")}`,
        campaignId: campaign.id,
        customerId: customer.id,
        phoneCalled: customer.phonePrimary,
        status,
        startedAt,
        endedAt,
        durationSeconds: duration,
        callResult: result,
        identityValidationStatus: duration > 0 ? "VALIDATED" : null,
        detectedProfile: profile,
        detectedIntent: intent,
        nonPaymentReason: intent === "SIN_TRABAJO" ? "Sin trabajo temporal" : intent === "YA_PAGO" ? "Cliente afirma pago previo" : null,
        livePaymentDone: result === "PAYMENT_LIVE",
        livePaymentAmount: result === "PAYMENT_LIVE" ? "300.00" : null,
        proofRequested: result === "CLAIMED_ALREADY_PAID" || result === "PAYMENT_PROMISE",
        proofPhone: result === "CLAIMED_ALREADY_PAID" ? "999-999-999" : null,
        transferredToHuman: result === "ESCALATED_HUMAN",
        doNotCallRequested: result === "DO_NOT_CALL",
        askedIfRobot: intent === "PREGUNTA_ROBOT",
        emotionalState: profile === "HOSTIL" ? "HOSTIL" : profile === "COOPERATIVO" ? "CALMADO" : "PREOCUPADO",
        hangupType: duration < 60 && duration > 0 ? "EARLY" : duration >= 60 ? "LATE" : null,
        nextAction: result === "PAYMENT_PROMISE" ? "RECORDAR_PROMESA" : result === "ESCALATED_HUMAN" ? "GESTOR_HUMANO" : result === "CLAIMED_ALREADY_PAID" ? "ESPERAR_COMPROBANTE" : null,
        recordingUrl: duration > 0 ? `https://storage.globalgo.local/recordings/${traceId}.mp3` : null,
        transcript:
          duration > 0
            ? `DIANA: Hola ${customer.fullName.split(" ")[0]}, te llamo de Global Go. Cliente: Si, dime. DIANA: Para confirmar, dime tu fecha de nacimiento. Cliente valida identidad. DIANA registra resultado: ${summary}`
            : null,
        summary,
        retellRawPayload: { demo: true, result, intent, profile },
        debugTraceId: traceId
      }
    });
    calls.push(call);

    if (duration > 0) {
      await prisma.callTurn.createMany({
        data: [
          { callId: call.id, speaker: "DIANA", message: `Hola ${customer.fullName.split(" ")[0]}, te llamo de Global Go. ¿Tienes un minuto?`, timestampMs: 0 },
          { callId: call.id, speaker: "CUSTOMER", message: "Si, dime.", timestampMs: 3200, intentDetected: "COOPERATIVO", confidence: "0.86" },
          { callId: call.id, speaker: "DIANA", message: "Antes de seguir, ¿me confirmas tu fecha de nacimiento?", timestampMs: 6100 },
          { callId: call.id, speaker: "CUSTOMER", message: "Si, claro.", timestampMs: 9000, intentDetected: intent, confidence: "0.91" }
        ]
      });
    }

    await prisma.callEvent.create({
      data: {
        callId: call.id,
        retellCallId: call.retellCallId,
        eventType: status === "NO_ANSWER" ? "call_no_answer" : "call_analyzed",
        eventPayload: { result, intent, profile, trace_id: traceId },
        idempotencyKey: `seed-${traceId}`,
        processedAt: new Date(),
        processingStatus: "PROCESSED"
      }
    });

    await prisma.systemLog.create({
      data: {
        level: result === "HOSTILE" ? "warn" : "info",
        service: "calls",
        traceId,
        customerId: customer.id,
        callId: call.id,
        retellCallId: call.retellCallId,
        action: "CALL_DEMO_PROCESSED",
        message: summary,
        context: { stage: customer.delinquencyStage, result, intent }
      }
    });
  }

  const promiseCalls = calls.filter((call) => call.callResult === "PAYMENT_PROMISE");
  for (const [index, call] of promiseCalls.entries()) {
    const amount = index === 0 ? "265.00" : "335.00";
    const promise = await prisma.paymentPromise.create({
      data: {
        customerId: call.customerId,
        callId: call.id,
        amount,
        promisedDate: dateOnly(daysFromNow(index + 1)),
        status: "PENDIENTE",
        notes: index === 0 ? "Promesa tramo 1 maximo 48 horas" : "Voto de confianza aplicado"
      }
    });
    await prisma.whatsappMessage.create({
      data: {
        customerId: call.customerId,
        callId: call.id,
        promiseId: promise.id,
        templateName: "POST_LLAMADA_PROMESA",
        phoneTo: customers.find((customer) => customer.id === call.customerId)?.phoneWhatsapp ?? call.phoneCalled,
        payload: { amount, link: "https://pagos.globalgo.example/demo" },
        status: "SENT",
        providerMessageId: `mock-wa-promise-${index + 1}`,
        sentAt: new Date()
      }
    });
  }

  const paidCall = calls.find((call) => call.callResult === "PAYMENT_LIVE");
  if (paidCall) {
    await prisma.whatsappMessage.create({
      data: {
        customerId: paidCall.customerId,
        callId: paidCall.id,
        templateName: "POST_LLAMADA_PAGO",
        phoneTo: paidCall.phoneCalled,
        payload: { amount: "300.00", channel: "WEB_TARJETA" },
        status: "SENT",
        providerMessageId: "mock-wa-payment-1",
        sentAt: new Date()
      }
    });
  }

  const claimCall = calls.find((call) => call.callResult === "CLAIMED_ALREADY_PAID");
  if (claimCall) {
    await prisma.paymentClaim.create({
      data: {
        customerId: claimCall.customerId,
        callId: claimCall.id,
        claimDate: dateOnly(now),
        proofReceived: false,
        status: "PENDIENTE_COMPROBANTE",
        notes: "Cliente afirma pago por Yape. Falta voucher."
      }
    });
    await prisma.whatsappMessage.create({
      data: {
        customerId: claimCall.customerId,
        callId: claimCall.id,
        templateName: "YA_PAGO_SIN_COMPROBANTE",
        phoneTo: claimCall.phoneCalled,
        payload: { proofPhone: "999-999-999" },
        status: "SENT",
        providerMessageId: "mock-wa-claim-1",
        sentAt: new Date()
      }
    });
  }

  for (const call of calls.filter((item) => item.transferredToHuman || item.askedIfRobot || item.doNotCallRequested)) {
    await prisma.humanEscalation.create({
      data: {
        customerId: call.customerId,
        callId: call.id,
        reason: call.askedIfRobot ? "PREGUNTA_ROBOT" : call.doNotCallRequested ? "DO_NOT_CALL" : "TRAMO_CRITICO_O_VULNERABLE",
        priority: call.callResult === "DO_NOT_CALL" ? "MEDIA" : "ALTA",
        assignedTo: supervisor.id,
        status: call.callResult === "DO_NOT_CALL" ? "CERRADA" : "ABIERTA",
        scheduledAt: call.callResult === "ESCALATED_HUMAN" ? daysFromNow(1) : null,
        preferredChannel: "TELEFONO",
        notes: call.summary
      }
    });
  }

  await prisma.qualityReview.create({
    data: {
      callId: calls[0].id,
      reviewerId: qa.id,
      score: "92.50",
      soundedHuman: true,
      legalComplianceOk: true,
      identityValidationOk: true,
      notes: "Buen tono, valida identidad antes de mencionar cuotas."
    }
  });

  await prisma.outboxEvent.createMany({
    data: [
      { eventType: "PROMISE_REMINDER_DAY_BEFORE", payload: { trace_id: "seed-trace-001", channel: "WHATSAPP" }, status: "PENDING", retries: 0, nextRetryAt: daysFromNow(1) },
      { eventType: "HUMAN_ESCALATION_CREATED", payload: { trace_id: "seed-trace-008", assignee: supervisor.id }, status: "PROCESSED", retries: 0, processedAt: now }
    ]
  });

  const voiceCustomer = customers[0];
  const voiceCall = calls[0];
  const voiceSession = await prisma.voiceSession.create({
    data: {
      callId: voiceCall.id,
      customerId: voiceCustomer.id,
      telephonyAccountId: telephonyAccount.id,
      channelId: "SIP/GINA2-00000001",
      direction: "OUTBOUND",
      status: "COMPLETED",
      audioCodec: "slin16",
      sttProvider: "openai",
      llmProvider: "openai",
      ttsProvider: "openai",
      endedAt: new Date(),
      summary: "Sesion demo AudioSocket: DIANA valida identidad y registra promesa.",
      metadata: { demo: true, source: "seed" }
    }
  });
  await prisma.voiceTurn.createMany({
    data: [
      {
        sessionId: voiceSession.id,
        speaker: "CUSTOMER",
        inputText: "Puedo pagar manana por Yape.",
        outputText: "Perfecto, registro tu compromiso y te envio el resumen por WhatsApp.",
        intentDetected: "PROMETE_PAGAR",
        toolName: "register_promise",
        toolPayload: { amount: voiceCustomer.weeklyInstallmentAmount.toString(), promisedDate: daysFromNow(1).toISOString().slice(0, 10) },
        latencyMs: 182,
        confidence: "0.9100"
      }
    ]
  });
}

main()
  .finally(async () => prisma.$disconnect())
  .catch(async (error) => {
    console.error(error);
    prisma.$disconnect().finally(() => process.exit(1));
  });
