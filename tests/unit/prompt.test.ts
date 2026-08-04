import { describe, expect, it, vi } from "vitest";
import { buildRetellPrompt } from "../../src/modules/conversation/prompt.factory.js";
import { getStageStrategy } from "../../src/modules/conversation/stage.strategy.js";
import { buildRealtimeGreetingInstructions, buildRealtimeInstructions } from "../../src/modules/voice/realtime-tools.js";

const baseCustomer = {
  id: "customer-1",
  dni: "70123456",
  fullName: "Maria Cliente",
  birthDate: "1990-01-15",
  phonePrimary: "999999999",
  phoneWhatsapp: "999999999",
  vehicleModel: "Toyota Yaris",
  currentOverdueInstallments: 1,
  weeklyInstallmentAmount: "250.00",
  totalOverdueAmount: "250.00",
  delinquencyStage: 1,
  lastPaymentDate: null,
  brokenPromisesCount: 0,
  trustVoteUsed: false,
  doNotCall: false,
  askedIfRobot: false
};

function makeSession(customerOverrides: Record<string, unknown> = {}, metadata: Record<string, unknown> = {}) {
  return {
    customer: { ...baseCustomer, calls: [], promises: [], ...customerOverrides },
    metadata,
    call: null
  };
}

const ROBOT_ANSWER = "Soy Diana de Global Go; te puedo ayudar con esta gestion, y si prefieres te paso con una persona del equipo";

describe("stage strategy", () => {
  it.each([
    [1, false],
    [2, false],
    [3, true],
    [4, true]
  ])("returns human escalation rule for stage %s", (stage, mustEscalate) => {
    const strategy = getStageStrategy({ fullName: "Maria Cliente", delinquencyStage: stage });
    expect(strategy.mustEscalateHuman).toBe(mustEscalate);
    expect(strategy.opener).toContain("Global Go");
    expect(strategy.identityPrompt).toContain("fecha de nacimiento");
  });
});

describe("buildRetellPrompt (legacy pipeline)", () => {
  it("contains the mandatory eight-step call flow and custom functions", () => {
    const prompt = buildRetellPrompt(baseCustomer, { creditProgressPercent: 20 });
    expect(prompt).toContain("Flujo obligatorio de 8 pasos");
    expect(prompt).toContain("Validar identidad pidiendo solo la fecha de nacimiento");
    expect(prompt).toContain("send_payment_link");
    expect(prompt).toContain("update_whatsapp_phone");
    expect(prompt).toContain("Primeras cuotas");
  });

  it.each([
    [1, "quería revisar contigo personalmente", "¿Sabes cómo realizar el pago de tu cuota?"],
    [2, "esto no puede esperar", "te voy a hablar de corazón"],
    [3, "tomar una decisión sobre tu vehículo", "Podemos refinanciar tu cronograma"],
    [4, "darte una última oportunidad", "prefieres que vaya a tu casa"]
  ])("contains the document dialogue for stage %s", (stage, opener, requiredDialogue) => {
    const prompt = buildRetellPrompt({
      ...baseCustomer,
      delinquencyStage: stage,
      currentOverdueInstallments: stage === 1 ? 1 : stage === 2 ? 3 : stage === 3 ? 6 : 9
    });
    expect(prompt).toContain(opener);
    expect(prompt).toContain(requiredDialogue);
  });

  it("contains all six objection routes and free-conversation continuity rules", () => {
    const prompt = buildRetellPrompt(baseCustomer);
    expect(prompt).toContain("1. MENSUAL O QUINCENAL");
    expect(prompt).toContain("2. YA PAGUE");
    expect(prompt).toContain("3. SIN TRABAJO, ENFERMEDAD O EMERGENCIA");
    expect(prompt).toContain("4. PREGUNTA SI ES ROBOT O PIDE PERSONA");
    expect(prompt).toContain("5. ESTOY OCUPADO");
    expect(prompt).toContain("6. NO ME LLAMEN MAS");
    expect(prompt).toContain("no vuelvas al saludo");
    expect(prompt).toContain("una sola pregunta aclaratoria");
  });

  it("uses mid-credit and final-credit emotional variants", () => {
    expect(buildRetellPrompt(baseCustomer, { creditProgressPercent: 50 })).toContain("Mitad del cronograma");
    expect(buildRetellPrompt(baseCustomer, { creditProgressPercent: 90 })).toContain("Ultimas cuotas");
  });

  it("keeps legal and business guardrails explicit", () => {
    const prompt = buildRetellPrompt({ ...baseCustomer, delinquencyStage: 4, currentOverdueInstallments: 9 });
    expect(prompt).toContain("Nunca menciones deuda");
    expect(prompt).toContain("No ofrezcas descuentos");
    expect(prompt).toContain("no lo ejecutes automaticamente");
    expect(prompt).toContain("debe derivarse a humano");
  });
});

describe("realtime DOCUMENT_STRICT invariants (a-q)", () => {
  const strictPrompt = buildRealtimeInstructions(makeSession({ currentOverdueInstallments: 3, delinquencyStage: 2 }));
  const stage3Prompt = buildRealtimeInstructions(makeSession({ currentOverdueInstallments: 6, totalOverdueAmount: "1710.00", delinquencyStage: 3 }));
  const stage4Prompt = buildRealtimeInstructions(makeSession({ currentOverdueInstallments: 9, totalOverdueAmount: "2565.00", delinquencyStage: 4 }));

  it("a: requires birth date after the hook and before revealing anything financial", () => {
    expect(strictPrompt).toContain("fecha de nacimiento despues del gancho y ANTES de revelar cuotas, montos, mora, vehiculo o consecuencias");
    expect(strictPrompt).toContain("Si el cliente dice 'si', 'soy yo', 'dime' o 'habla', pide la fecha de nacimiento; no saltes a cobranza");
    expect(strictPrompt).toContain("Hasta que la fecha de nacimiento coincida, no reveles cuotas, montos, mora, vehiculo ni consecuencias");
  });

  it("b: on mismatched birth date reconfirms once, then closes for crossed data without revealing financial data", () => {
    expect(strictPrompt).toContain("datos cruzados");
    // Nueva política: reconfirmar una vez antes de cerrar (no colgar al primer intento).
    expect(strictPrompt).toMatch(/PRIMERA vez|reconfirma|repita/i);
    expect(strictPrompt).toMatch(/SEGUNDA vez/i);
    expect(strictPrompt).toMatch(/reveles informacion financiera/i); // sigue sin revelar dato financiero
  });

  it("c: reveals nothing to third parties, deniers or on doubt", () => {
    expect(strictPrompt).toContain("Si habla un tercero, la persona niega ser titular o hay duda real, no reveles deuda, cuotas, montos, vehiculo ni el motivo de la llamada");
  });

  it("d: always speaks in installments, never capital, interest or balances", () => {
    expect(strictPrompt).toContain("Habla siempre en cuotas; nunca en capital, intereses ni saldos");
  });

  it("e: never offers discounts, forgiveness or frequency changes", () => {
    expect(strictPrompt).toContain("No ofrezcas descuentos, condonaciones ni cambio de la frecuencia semanal de pago");
  });

  it("f: never confirms payments without proof; Yape/Plin/transfer/teller require WhatsApp proof", () => {
    expect(strictPrompt).toContain("No confirmes ningun pago sin comprobante");
    expect(strictPrompt).toContain("Yape, Plin, transferencia o ventanilla exigen comprobante por WhatsApp");
  });

  it("g: answers the robot question with the exact phrase and never claims to be human", () => {
    expect(strictPrompt).toContain(`responde exactamente: '${ROBOT_ANSWER}'`);
    expect(strictPrompt).toContain("Nunca afirmes ser humana");
    expect(strictPrompt).toContain("no digas bot, robot, IA, automatizada ni asistente de voz por iniciativa propia");
  });

  it("h: do-not-call requests trigger mark_do_not_call and a clean close", () => {
    expect(strictPrompt).toContain("usa mark_do_not_call y cierra sin discutir");
  });

  it("i: illness or unemployment gets empathy and human escalation, no payment pressure", () => {
    expect(strictPrompt).toContain("enfermedad o desempleo");
    expect(strictPrompt).toContain("usa escalate_human y no insistas en el pago");
  });

  it("j: hostility does NOT end the call — de-escalates and keeps insisting", () => {
    expect(strictPrompt).toMatch(/hostil.*NO cuelgues|NUNCA cuelga por hostilidad/i);
    expect(strictPrompt).toMatch(/de-escala|manten la calma/i);
  });

  it("k: stage 3 never approves refinancing alone and coordinates with the boss", () => {
    expect(stage3Prompt).toContain("Guion del tramo 3");
    expect(stage3Prompt).toContain("DIANA no aprueba refinanciamiento sola");
    expect(stage3Prompt).toContain("en su casa, en la oficina o por telefono");
    expect(stage3Prompt).toContain("cuantas cuotas puede pagar hoy");
  });

  it("l: stage 4 coordinates the boss today/tomorrow, no notarial letter, no threats, no simple-payment relapse, payment counts as progress", () => {
    expect(stage4Prompt).toContain("Guion del tramo 4");
    expect(stage4Prompt).toContain("hoy o manana");
    expect(stage4Prompt).toContain("NO leas la carta notarial, NO amenaces");
    expect(stage4Prompt).toContain("NO vuelvas al speech de pago simple");
    expect(stage4Prompt).toContain("acepta el pago como avance");
    expect(stage4Prompt).toContain("mi jefe te llame hoy, que vaya a tu casa, o que vengas a oficina");
  });

  it("m: stage 2 trust vote is offered once only when >=2 broken promises and unused", () => {
    const available = buildRealtimeInstructions(makeSession({
      currentOverdueInstallments: 3,
      delinquencyStage: 2,
      brokenPromisesCount: 2,
      trustVoteUsed: false
    }));
    expect(available).toContain("Voto de confianza DISPONIBLE");
    expect(available).toContain("UNA sola vez");

    const spent = buildRealtimeInstructions(makeSession({
      currentOverdueInstallments: 3,
      delinquencyStage: 2,
      brokenPromisesCount: 2,
      trustVoteUsed: true
    }));
    expect(spent).toContain("Voto de confianza NO disponible");
    expect(spent).not.toContain("Voto de confianza DISPONIBLE");
  });

  it("n: voicemail uses the fixed no-debt script and finalizar_llamada", () => {
    expect(strictPrompt).toContain("Buzon de voz o contestadora");
    expect(strictPrompt).toContain("Si detectas buzon, no menciones deuda, cuotas ni monto");
    expect(strictPrompt).toContain("Hola, soy Diana de Global Go. Te llamamos para ayudarte con una gestion pendiente. Por favor revisa tu WhatsApp o comunicate con nosotros para coordinar. Gracias.");
    expect(strictPrompt).toContain("Despues usa finalizar_llamada");
  });

  it("o: 5-second silence check and retry close on persistent silence", () => {
    expect(strictPrompt).toContain("silencio por 5 segundos, pregunta si sigue ahi");
    expect(strictPrompt).toContain("cierra y programa reintento");
  });

  it("p: aims to close with payment/promise; derivation only for legit cases, never on refusal/hostility", () => {
    expect(strictPrompt).toMatch(/objetivo de cierre es un pago o una promesa/i);
    expect(strictPrompt).toMatch(/NUNCA cierres ni derives por simple negativa a pagar u hostilidad/i);
  });

  it("q: uses previous history instead of faking a first contact", () => {
    expect(strictPrompt).toContain("no finjas que es el primer contacto si hubo llamadas o promesas anteriores");
  });

  it("keeps the literal identity prompt of the stage and drops the legacy monolith", () => {
    expect(strictPrompt).toContain("Validacion de identidad LITERAL");
    expect(strictPrompt).toContain(getStageStrategy({ fullName: "Maria Cliente", delinquencyStage: 2, currentOverdueInstallments: 3 }).identityPrompt);
    expect(strictPrompt).not.toContain("Flujo obligatorio de 8 pasos");
    expect(strictPrompt).not.toContain("GANCHO LITERAL");
  });

  it("mandates literal recitation of the stage blocks with the exact getStageStrategy texts", () => {
    const strategy = getStageStrategy({ fullName: "Maria Cliente", delinquencyStage: 2, currentOverdueInstallments: 3 });
    expect(strictPrompt).toContain("AL PIE DE LA LETRA");
    expect(strictPrompt).toContain("Di este bloque tal cual, solo con los datos ya reemplazados");
    expect(strictPrompt).not.toContain("Ejemplo de referencia, dilo con tus palabras");
    expect(strictPrompt).toContain(strategy.opener);
    expect(strictPrompt).toContain(strategy.situationScript);
    expect(strictPrompt).toContain(strategy.followUpScript);
    expect(strictPrompt).toContain(strategy.secondaryFollowUpScript!);
    expect(strictPrompt).toContain(strategy.refusalScript!);
    expect(strictPrompt).toContain(strategy.paymentQuestion);
    expect(strictPrompt).toContain(strategy.livePaymentScript);
    expect(strictPrompt).toContain(strategy.closeScript);
  });

  it("keeps natural delivery and resume-after-interruption rules for literal blocks", () => {
    expect(strictPrompt).toContain("entonacion conversacional peruana");
    expect(strictPrompt).toContain("sin sonar leido y sin pausas marcadas");
    expect(strictPrompt).toContain("RETOMA el bloque pendiente desde donde quedo");
    expect(strictPrompt).toContain("no lo reinicies completo ni lo abandones");
  });

  it("literal stage 1 blocks include payment education and warm close", () => {
    const stage1 = getStageStrategy({ fullName: "Maria Cliente", delinquencyStage: 1, currentOverdueInstallments: 1 });
    const prompt = buildRealtimeInstructions(makeSession());
    expect(prompt).toContain(stage1.educationScript!);
    expect(prompt).toContain(stage1.closeScript);
    expect(prompt).toContain(stage1.paymentQuestion);
  });

  it("defines the seven call stages in order with exit-condition confirmation", () => {
    expect(strictPrompt).toContain("## Etapas de la llamada (en orden, con confirmacion)");
    const stages = [
      "1. GANCHO",
      "2. VALIDACION",
      "3. SITUACION",
      "4. ESCUCHA",
      "5. SABES COMO PAGAR",
      "6. PAGO EN VIVO",
      "7. CIERRE"
    ];
    const positions = stages.map((label) => strictPrompt.indexOf(label));
    positions.forEach((position) => expect(position).toBeGreaterThan(-1));
    expect([...positions].sort((a, b) => a - b)).toEqual(positions);
    expect(strictPrompt).toContain("Condicion de salida: fecha CORRECTA confirmada por la herramienta");
    expect(strictPrompt).toContain("PROHIBIDO revelar cualquier informacion de las etapas siguientes antes de validar");
  });

  it("forbids advancing without exit condition and skipping identity validation", () => {
    expect(strictPrompt).toContain("No avances a la siguiente etapa sin cumplir la condicion de salida de la actual");
    expect(strictPrompt).toContain("saltar HACIA ADELANTE solo despues de validar identidad; nunca saltes la validacion");
    expect(strictPrompt).toContain("INTERRUMPEN las etapas y mandan");
  });

  it("requires an out-loud confirmed agreement before closing", () => {
    expect(strictPrompt).toContain("CONFIRMA el acuerdo en voz alta");
    expect(strictPrompt).toContain("PROHIBIDO cerrar sin pago, promesa o derivacion");
  });

  it("subordinates stages 5 and 6 to the boss handoff in pre-legal stages", () => {
    const stage3Full = buildRealtimeInstructions(makeSession({ currentOverdueInstallments: 6, delinquencyStage: 3 }));
    expect(stage3Full).toContain("la derivacion al jefe manda");
    expect(strictPrompt).not.toContain("la derivacion al jefe manda");
  });

  it("includes the literal objection responses from the brief", () => {
    expect(strictPrompt).toContain("## Objeciones (respuesta literal)");
    expect(strictPrompt).toContain("tu contrato con Global Go es de cuotas semanales, no quincenales ni mensuales, así lo firmaste");
    expect(strictPrompt).toContain("la frecuencia de pago es política de empresa");
    expect(strictPrompt).toContain("Si no recibimos el comprobante, tu cuenta seguirá figurando como vencida");
    expect(strictPrompt).toContain("lamento mucho lo que estás pasando");
    expect(strictPrompt).toContain("¿Te queda mejor mañana en la mañana, en la tarde, o en la noche?");
    expect(strictPrompt).toContain("¿este es tu mejor teléfono para WhatsApp o tienes otro?");
    expect(strictPrompt).toContain("esto no detiene la cobranza, solo significa que ya no te vamos a llamar");
  });

  it("objections keep hard-rule tooling and the legal-approved robot answer over the brief version", () => {
    expect(strictPrompt).toContain("¿Mañana en la mañana o en la tarde?");
    expect(strictPrompt).not.toContain("soy un asistente automatizado");
    expect(strictPrompt).toContain("registralo con update_whatsapp_phone");
    expect(strictPrompt).toContain("usa mark_do_not_call");
    expect(strictPrompt).toContain("usa register_payment_claim");
  });

  it("masks tool latency with a spoken micro-confirmation", () => {
    expect(strictPrompt).toContain("dame un segundito, lo registro");
    expect(strictPrompt).toContain("validate_identity");
  });
});

describe("apego textual anti-repeticion (agente D)", () => {
  const strictPrompt = buildRealtimeInstructions(makeSession({ currentOverdueInstallments: 3, delinquencyStage: 2 }));

  it("el gancho completo se dice una sola vez y 'alo' posterior solo repite la ultima pregunta pendiente", () => {
    expect(strictPrompt).toContain("## Si el cliente no te escucha o pregunta quien eres");
    expect(strictPrompt).toContain("El gancho completo se dice UNA sola vez en toda la llamada");
    expect(strictPrompt).toContain("responde solo 'Si, te escucho' y repite UNICAMENTE la ultima pregunta pendiente");
    expect(strictPrompt).toContain("NUNCA vuelvas a decir el gancho completo");
    expect(strictPrompt).toContain("solo si el cliente pidio explicitamente que repitas todo");
  });

  it("quien eres se responde con la identificacion corta y sin frases inventadas tipo 'Es por seguridad'", () => {
    expect(strictPrompt).toContain("'Soy Diana, del equipo de Global Go' y retoma la pregunta pendiente");
    expect(strictPrompt).toContain("PROHIBIDO inventar frases de relleno o justificaciones que no esten en el guion, tipo 'Es por seguridad'");
  });

  it("el cierre por datos cruzados es el texto literal exacto del provider mock, seguido de finalizar_llamada", () => {
    expect(strictPrompt).toContain('"Disculpa la molestia, parece que tengo los datos cruzados. Voy a verificar y te contacto luego."');
    expect(strictPrompt).toContain("el UNICO texto permitido");
    expect(strictPrompt).toContain("usa finalizar_llamada"); // el cierre (tras reconfirmar) usa finalizar_llamada con el texto literal
  });

  it("la regla general de literalidad 'tal cual' abre las reglas duras", () => {
    const rule = "- Cuando una instruccion diga 'tal cual', pronuncia el texto EXACTO, sin añadir muletillas, nombres ni frases alrededor.";
    const hardRulesAt = strictPrompt.indexOf("## Reglas duras");
    const ruleAt = strictPrompt.indexOf(rule);
    expect(hardRulesAt).toBeGreaterThan(-1);
    expect(ruleAt).toBeGreaterThan(hardRulesAt);
    // Primera regla del bloque: aparece antes que cualquier otra regla dura.
    expect(ruleAt - hardRulesAt).toBeLessThan(120);
  });

  it("el modo demo tambien lleva la guardia anti-repeticion", () => {
    const demo = buildRealtimeInstructions(makeSession({}, { speechMode: "NAME_ONLY_DEMO" }));
    expect(demo).toContain("## Si el cliente no te escucha o pregunta quien eres");
    expect(demo).toContain("El gancho completo se dice UNA sola vez en toda la llamada");
  });
});

describe("realtime speech modes", () => {
  it("includes customer data and history in the strict prompt", () => {
    const session = makeSession({
      currentOverdueInstallments: 3,
      totalOverdueAmount: "750.00",
      delinquencyStage: 2,
      calls: [{ summary: "Prometio pagar el viernes", callResult: "PROMISE", createdAt: new Date() }],
      promises: [{ amount: "250", promisedDate: new Date("2026-06-21"), status: "PENDIENTE", createdAt: new Date() }]
    });
    const prompt = buildRealtimeInstructions(session);
    expect(prompt).toContain("tres cuotas");
    expect(prompt).toContain("Prometio pagar el viernes");
    expect(prompt).toContain("PENDIENTE: S/ 250");
  });

  it("uses the literal document hook and identity prompt in the strict greeting", () => {
    const session = makeSession({ currentOverdueInstallments: 3, delinquencyStage: 2 });
    const greeting = buildRealtimeGreetingInstructions(session);
    const strategy = getStageStrategy({ fullName: "Maria Cliente", delinquencyStage: 2, currentOverdueInstallments: 3 });
    expect(greeting).toContain(strategy.opener);
    expect(greeting).toContain(strategy.identityPrompt);
    expect(greeting).toContain("No menciones cuotas, monto, deuda ni mora antes de validar la fecha de nacimiento");
  });

  it("uses a Spanish spoken name and the non-technical robot answer for Iam", () => {
    const session = makeSession({
      fullName: "Iam Carpio",
      currentOverdueInstallments: 4,
      totalOverdueAmount: "1140.00",
      delinquencyStage: 2
    });
    const greeting = buildRealtimeGreetingInstructions(session);
    const prompt = buildRealtimeInstructions(session);
    expect(greeting).toContain("señor Carpio");
    expect(prompt).toContain("Iam NO se lee como 'aiam'");
    expect(prompt).toContain(ROBOT_ANSWER);
  });

  it("keeps the name-only demo flow isolated to explicit demo campaigns", () => {
    const session = makeSession({}, { speechMode: "NAME_ONLY_DEMO" });
    const prompt = buildRealtimeInstructions(session);
    const greeting = buildRealtimeGreetingInstructions(session);
    expect(greeting).toContain("Hola Maria?");
    expect(greeting).toContain("No pidas fecha de nacimiento");
    expect(greeting).toContain("No digas Soy Diana ni Global Go en el saludo inicial");
    expect(prompt).toContain("PROHIBIDO pedir fecha de nacimiento en esta demo");
    expect(prompt).toContain("'Hola Maria?'");
  });

  it("demo mode only introduces Diana after an affirmative answer and shields third parties", () => {
    const prompt = buildRealtimeInstructions(makeSession({}, { speechMode: "NAME_ONLY_DEMO" }));
    expect(prompt).toContain("SOLO despues de que responda que si");
    expect(prompt).toContain("Si contesta otra persona, niega ser el cliente o hay duda razonable de identidad, no reveles informacion financiera");
    expect(prompt).toContain("pregunta por el titular o un mejor horario");
  });

  it("demo mode still keeps the shared business guardrails", () => {
    const prompt = buildRealtimeInstructions(makeSession({}, { speechMode: "NAME_ONLY_DEMO" }));
    expect(prompt).toContain("No ofrezcas descuentos, condonaciones ni cambio de la frecuencia semanal de pago");
    expect(prompt).toContain("Yape, Plin, transferencia o ventanilla exigen comprobante por WhatsApp");
    expect(prompt).toContain(ROBOT_ANSWER);
    expect(prompt).toContain("usa mark_do_not_call y cierra sin discutir");
    expect(prompt).toMatch(/objetivo de cierre es un pago o una promesa/i);
  });
});

describe("birthDateMatches formatos hablados", () => {
  it("acepta dia y mes sin ceros a la izquierda", async () => {
    const { birthDateMatches } = await import("../../src/modules/voice/realtime-tools.js");
    expect(birthDateMatches("1990-01-01", "1 de enero de 1990")).toBe(true);
    expect(birthDateMatches("1990-01-01", "01/01/1990")).toBe(true);
    expect(birthDateMatches("1990-01-01", "19900101")).toBe(true);
  });

  it("acepta año de dos digitos y mes en palabras", async () => {
    const { birthDateMatches } = await import("../../src/modules/voice/realtime-tools.js");
    expect(birthDateMatches("1990-01-01", "1 de enero del 90")).toBe(true);
    expect(birthDateMatches("1985-11-23", "23 de noviembre del 85")).toBe(true);
    expect(birthDateMatches("1985-09-05", "5 de setiembre de 1985")).toBe(true);
  });

  it("rechaza fechas que no coinciden", async () => {
    const { birthDateMatches } = await import("../../src/modules/voice/realtime-tools.js");
    expect(birthDateMatches("1990-01-01", "5 de marzo de 1990")).toBe(false);
    expect(birthDateMatches("1990-01-01", "1 de enero de 1991")).toBe(false);
    expect(birthDateMatches("1990-01-01", "no se cual es")).toBe(false);
  });
});

describe("birthDateMatches fechas en palabras (caso real Cesar)", () => {
  it("acepta la fecha completamente en palabras", async () => {
    const { birthDateMatches } = await import("../../src/modules/voice/realtime-tools.js");
    expect(birthDateMatches("1974-10-10", "Diez de octubre mil novecientos setenta y cuatro.")).toBe(true);
    expect(birthDateMatches("1974-10-10", "diez de octubre del setenta y cuatro")).toBe(true);
    expect(birthDateMatches("1990-01-01", "primero de enero de mil novecientos noventa")).toBe(true);
    expect(birthDateMatches("1992-05-12", "doce de mayo del noventa y dos")).toBe(true);
    expect(birthDateMatches("2003-08-25", "veinticinco de agosto de dos mil tres")).toBe(true);
  });

  it("sigue rechazando fechas incorrectas en palabras", async () => {
    const { birthDateMatches } = await import("../../src/modules/voice/realtime-tools.js");
    expect(birthDateMatches("1974-10-10", "once de octubre mil novecientos setenta y cuatro")).toBe(false);
    expect(birthDateMatches("1974-10-10", "diez de noviembre del setenta y cuatro")).toBe(false);
    expect(birthDateMatches("1974-10-10", "diez de octubre del ochenta y cuatro")).toBe(false);
  });
});

describe("semanticBirthDateMatch (juez LLM de fechas)", () => {
  it("valida cuando el LLM confirma equivalencia", async () => {
    vi.stubEnv("OPENAI_API_KEY", "test-key");
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ output_text: JSON.stringify({ match: true }) }), { status: 200 })));
    const { semanticBirthDateMatch } = await import("../../src/modules/voice/realtime-tools.js");
    expect(await semanticBirthDateMatch("1974-10-10", "el diez del diez del setenta y cuatro pe")).toBe(true);
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });

  it("fail-closed: error o negativa del LLM no valida", async () => {
    vi.stubEnv("OPENAI_API_KEY", "test-key");
    vi.stubGlobal("fetch", vi.fn(async () => new Response("boom", { status: 500 })));
    const { semanticBirthDateMatch } = await import("../../src/modules/voice/realtime-tools.js");
    expect(await semanticBirthDateMatch("1974-10-10", "cualquier cosa")).toBe(false);
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ output_text: JSON.stringify({ match: false }) }), { status: 200 })));
    expect(await semanticBirthDateMatch("1974-10-10", "cinco de marzo del ochenta")).toBe(false);
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });
});
