type Row = Record<string, any>;

const day = 86_400_000;
const storeKey = "diana-static-demo-db";

function now() {
  return new Date();
}

function daysAgo(days: number) {
  return new Date(now().getTime() - days * day).toISOString();
}

function daysFromNow(days: number) {
  return new Date(now().getTime() + days * day).toISOString();
}

function id(prefix: string) {
  return `${prefix}-${Math.random().toString(16).slice(2)}-${Date.now().toString(16)}`;
}

function seedDb() {
  const users = [
    { id: "user-admin", name: "Admin DIANA", email: "admin@globalgo.local", password: "admin123", role: "ADMIN" },
    { id: "user-supervisor", name: "Carla Rivas", email: "supervisor@globalgo.local", password: "supervisor123", role: "SUPERVISOR" }
  ];
  const customers = [
    ["GG-1001", "70451239", "Juan Carlos Medina", 1, 1, "Toyota Yaris", "CONTACTADO", "PROMESA"],
    ["GG-1002", "70678122", "Rosa Elena Quispe", 1, 1, "Kia Picanto", "NUEVO", "EN_MORA"],
    ["GG-2001", "72145677", "Maria Fernanda Torres", 2, 3, "Nissan Versa", "CONTACTADO", "PROMESA"],
    ["GG-2002", "73001842", "Carlos Alberto Paredes", 2, 4, "Chevrolet Sail", "CONTACTADO", "YA_PAGO"],
    ["GG-2003", "73345610", "Fiorella Carmen Diaz", 2, 2, "Toyota Etios", "CONTACTADO", "PAGO_EN_VIVO"],
    ["GG-3001", "75234567", "Pedro Antonio Huaman", 3, 6, "Hyundai Accent", "CONTACTADO", "DERIVADO"],
    ["GG-3002", "75999123", "Ana Lucia Castillo", 3, 5, "Kia Rio", "NO_CONTESTA", "ILOCALIZABLE"],
    ["GG-4001", "76888011", "Victor Manuel Ramos", 4, 9, "Toyota Corolla", "CONTACTADO", "JEFE"],
    ["GG-4002", "77551190", "Patricia Milagros Vega", 4, 8, "Nissan Sentra", "NO_LLAMAR", "BLOQUEADO"],
    ["GG-4003", "77900331", "Jose Miguel Cabrera", 4, 10, "Chevrolet Onix", "ROBOT", "HUMANO"]
  ].map((row, index) => {
    const stage = Number(row[3]);
    const weekly = 230 + stage * 35 + (index % 3) * 10;
    return {
      id: `customer-${index + 1}`,
      externalId: row[0],
      dni: row[1],
      fullName: row[2],
      birthDate: `19${86 + index}-01-15`,
      phonePrimary: `9${84000000 + index * 731}`,
      phoneWhatsapp: `9${84000000 + index * 731}`,
      vehicleModel: row[5],
      currentOverdueInstallments: row[4],
      weeklyInstallmentAmount: weekly,
      totalOverdueAmount: weekly * Number(row[4]),
      delinquencyStage: stage,
      lastPaymentDate: daysAgo(8 + Number(row[4]) * 4),
      brokenPromisesCount: stage >= 2 ? 2 : 0,
      trustVoteUsed: row[0] === "GG-2001",
      doNotCall: row[6] === "NO_LLAMAR",
      askedIfRobot: row[6] === "ROBOT",
      contactStatus: row[6],
      collectionStatus: row[7],
      nextAction: row[7] === "JEFE" ? "AGENDAR_JEFE_HOY" : row[7] === "PROMESA" ? "RECORDAR_PROMESA" : "LLAMAR",
      createdAt: daysAgo(index)
    };
  });
  const campaign = {
    id: "campaign-demo",
    name: "Cartera demo DIANA",
    description: "Campaña estática para pruebas compartidas en Netlify.",
    status: "ACTIVA",
    allowedStartTime: "08:00",
    allowedEndTime: "21:00",
    maxAttemptsPerDay: 3,
    maxAttemptsPerWeek: 3,
    _count: { customers: customers.length, calls: 0 }
  };
  const calls = [
    makeCall(customers[0], campaign.id, "PAYMENT_PROMISE", "PROMETE_PAGAR", "NEGOCIADOR", "Promesa por primera cuota.", "seed-trace-001"),
    makeCall(customers[3], campaign.id, "CLAIMED_ALREADY_PAID", "YA_PAGO", "YA_PAGO", "Cliente afirma pago sin comprobante.", "seed-trace-002"),
    makeCall(customers[4], campaign.id, "PAYMENT_LIVE", "PAGA_AHORA", "COOPERATIVO", "Cliente pago en vivo con tarjeta web.", "seed-trace-003"),
    makeCall(customers[7], campaign.id, "ESCALATED_HUMAN", "SOLICITA_HUMANO", "NEGOCIADOR", "Tramo 4 agendado con jefe.", "seed-trace-004")
  ];
  campaign._count.calls = calls.length;
  const promises = [
    { id: "promise-1", customerId: customers[0].id, callId: calls[0].id, customer: customers[0], call: calls[0], amount: customers[0].weeklyInstallmentAmount, promisedDate: daysFromNow(1), status: "PENDIENTE", reminderDayBeforeSent: false, reminderSameDaySent: false, notes: "Promesa demo 48 horas" }
  ];
  const whatsapp = [
    { id: "wa-1", customerId: customers[0].id, callId: calls[0].id, promiseId: promises[0].id, customer: customers[0], call: calls[0], promise: promises[0], templateName: "POST_LLAMADA_PROMESA", phoneTo: customers[0].phoneWhatsapp, payload: { amount: promises[0].amount }, status: "SENT", sentAt: now().toISOString() },
    { id: "wa-2", customerId: customers[3].id, callId: calls[1].id, customer: customers[3], call: calls[1], templateName: "YA_PAGO_SIN_COMPROBANTE", phoneTo: customers[3].phoneWhatsapp, payload: { proofPhone: "999-999-999" }, status: "SENT", sentAt: now().toISOString() }
  ];
  const escalations = [
    { id: "esc-1", customerId: customers[7].id, callId: calls[3].id, customer: customers[7], call: calls[3], reason: "TRAMO_CRITICO", priority: "ALTA", status: "ABIERTA", scheduledAt: daysFromNow(1), preferredChannel: "TELEFONO", notes: calls[3].summary }
  ];
  const reviews = [
    { id: "qa-1", callId: calls[0].id, call: { ...calls[0], customer: customers[0] }, reviewer: users[1], score: 92.5, soundedHuman: true, legalComplianceOk: true, identityValidationOk: true, notes: "Valida identidad antes de hablar de cuotas." }
  ];
  const telephonyAccounts = [{
    id: "tel-gina2",
    alias: "GINA2",
    provider: "ASTERISK",
    accountNumber: "51904341408",
    sipUri: "ia.conecta-bit.com",
    callerIds: ["51904341408"],
    passwordSecret: "ASTERISK_SIP_PASSWORD",
    allowSip: true,
    allowInterconnection: true,
    allowPinFree: false,
    active: true,
    audioSocketHost: "0.0.0.0",
    audioSocketPort: 9092
  }];
  const providers = [
    { id: "provider-stt", provider: "openai", service: "stt", mode: "mock", settings: { model: "gpt-4o-mini-transcribe", configured: false }, active: true },
    { id: "provider-llm", provider: "openai", service: "llm", mode: "mock", settings: { model: "gpt-4.1-mini", configured: false }, active: true },
    { id: "provider-tts", provider: "openai", service: "tts", mode: "mock", settings: { model: "gpt-4o-mini-tts", voice: "alloy", configured: false }, active: true },
    { id: "provider-chatwoot", provider: "chatwoot", service: "crm", mode: "mock", settings: { configured: false }, active: true }
  ];
  const roles = [
    "ADMIN:voice:configure", "ADMIN:voice:operate", "ADMIN:roles:read", "SUPERVISOR:voice:operate", "SUPERVISOR:roles:read", "COBRANZA:voice:operate", "QA:qa:review", "SOLO_LECTURA:dashboard:read"
  ].map((entry, index) => {
    const [role, permission] = entry.split(":");
    return { id: `role-${index}`, role, permission: `${permission}:${entry.split(":")[2] ?? ""}`.replace(/:$/, ""), description: "Permiso demo cargado en mini BD estatica." };
  });
  const voiceSessions = [{
    id: "voice-session-1",
    callId: calls[0].id,
    customerId: customers[0].id,
    customer: customers[0],
    telephonyAccount: telephonyAccounts[0],
    channelId: "SIP/GINA2-00000001",
    direction: "OUTBOUND",
    status: "COMPLETED",
    turns: [{ id: "voice-turn-1", speaker: "CUSTOMER", inputText: "Puedo pagar manana por Yape.", outputText: "Perfecto, registro tu compromiso y envio el resumen por WhatsApp.", intentDetected: "PROMETE_PAGAR", toolName: "register_promise" }],
    startedAt: daysAgo(1)
  }];
  const logs = calls.map((call) => ({ id: `log-${call.id}`, level: "info", service: "demo", traceId: call.debugTraceId, customerId: call.customerId, callId: call.id, retellCallId: call.retellCallId, action: "CALL_DEMO_PROCESSED", message: call.summary, createdAt: call.createdAt }));
  const outbox = [{ id: "outbox-1", eventType: "PROMISE_REMINDER_DAY_BEFORE", payload: { debug_trace_id: "seed-trace-001" }, status: "PENDING", retries: 0, nextRetryAt: daysFromNow(1) }];
  const holidays = [
    { id: "holiday-1", date: "2026-06-29", name: "San Pedro y San Pablo", active: true },
    { id: "holiday-2", date: "2026-07-28", name: "Fiestas Patrias", active: true }
  ];
  const paymentClaims = [{ id: "claim-1", customerId: customers[3].id, callId: calls[1].id, customer: customers[3], call: calls[1], claimDate: now().toISOString(), proofReceived: false, status: "PENDIENTE_COMPROBANTE", notes: "Falta voucher." }];
  return { users, customers, campaigns: [campaign], calls, promises, whatsapp, escalations, reviews, telephonyAccounts, providers, roles, voiceSessions, logs, outbox, holidays, paymentClaims };
}

function makeCall(customer: Row, campaignId: string, result: string, intent: string, profile: string, summary: string, traceId: string) {
  return {
    id: id("call"),
    retellCallId: `retell_${traceId}`,
    campaignId,
    customerId: customer.id,
    customer,
    phoneCalled: customer.phonePrimary,
    direction: "OUTBOUND",
    status: result === "NO_ANSWER" ? "NO_ANSWER" : "COMPLETED",
    startedAt: daysAgo(1),
    endedAt: now().toISOString(),
    durationSeconds: result === "NO_ANSWER" ? 0 : 96,
    callResult: result,
    identityValidationStatus: result === "NO_ANSWER" ? null : "VALIDATED",
    detectedProfile: profile,
    detectedIntent: intent,
    livePaymentDone: result === "PAYMENT_LIVE",
    livePaymentAmount: result === "PAYMENT_LIVE" ? customer.weeklyInstallmentAmount : null,
    proofRequested: ["PAYMENT_PROMISE", "CLAIMED_ALREADY_PAID"].includes(result),
    transferredToHuman: result === "ESCALATED_HUMAN",
    doNotCallRequested: result === "DO_NOT_CALL",
    askedIfRobot: intent === "PREGUNTA_ROBOT",
    hangupType: result === "NO_ANSWER" ? null : "LATE",
    recordingUrl: `https://storage.globalgo.local/recordings/${traceId}.mp3`,
    transcript: `DIANA valida identidad de ${customer.fullName} y ejecuta flujo ${intent}.`,
    summary,
    retellRawPayload: { mode: "static-demo", result, intent, profile },
    debugTraceId: traceId,
    createdAt: now().toISOString()
  };
}

function loadDb() {
  const raw = localStorage.getItem(storeKey);
  if (!raw) {
    const seeded = seedDb();
    localStorage.setItem(storeKey, JSON.stringify(seeded));
    return seeded;
  }
  return JSON.parse(raw);
}

function saveDb(db: any) {
  localStorage.setItem(storeKey, JSON.stringify(db));
}

function groupBy(rows: Row[], key: string) {
  const map = new Map<string, number>();
  for (const row of rows) {
    const value = row[key] ?? null;
    map.set(String(value), (map.get(String(value)) ?? 0) + 1);
  }
  return Array.from(map.entries()).map(([value, count]) => ({ [key]: value === "null" ? null : value, _count: count }));
}

function summary(db: any) {
  const calls = db.calls as Row[];
  const promises = db.promises as Row[];
  const livePayments = calls.filter((call) => call.livePaymentDone);
  const quality = db.reviews as Row[];
  return {
    operations: {
      totalCalls: calls.length,
      answeredCalls: calls.filter((call) => call.status !== "NO_ANSWER").length,
      effectiveContact: calls.filter((call) => call.identityValidationStatus === "VALIDATED").length,
      averageDurationSeconds: Math.round(calls.reduce((sum, call) => sum + (call.durationSeconds ?? 0), 0) / Math.max(1, calls.length)),
      byResult: groupBy(calls, "callResult"),
      byIntent: groupBy(calls, "detectedIntent"),
      byProfile: groupBy(calls, "detectedProfile"),
      byStage: groupBy(db.customers, "delinquencyStage")
    },
    collections: {
      promises: groupBy(promises, "status"),
      livePayments: livePayments.length,
      recoveredAmount: livePayments.reduce((sum, call) => sum + Number(call.livePaymentAmount ?? 0), 0),
      promisesRegistered: promises.length,
      promisedAmount: promises.reduce((sum, promise) => sum + Number(promise.amount ?? 0), 0),
      promisesFulfilled: promises.filter((promise) => promise.status === "CUMPLIDA").length,
      promisesBroken: promises.filter((promise) => promise.status === "INCUMPLIDA").length,
      proofRequested: calls.filter((call) => call.proofRequested).length,
      paymentClaims: db.paymentClaims.length
    },
    quality: {
      escalations: db.escalations.length,
      doNotCall: calls.filter((call) => call.doNotCallRequested).length,
      askedRobot: calls.filter((call) => call.askedIfRobot).length,
      hostiles: calls.filter((call) => call.detectedProfile === "HOSTIL").length,
      earlyHangups: calls.filter((call) => call.durationSeconds > 0 && call.durationSeconds < 10).length,
      midHangups: calls.filter((call) => call.durationSeconds >= 10 && call.durationSeconds <= 60).length,
      lateHangups: calls.filter((call) => call.durationSeconds > 60).length,
      auditedCalls: quality.length,
      qualityScore: quality[0]?.score ?? 0
    },
    technical: { whatsappMessages: db.whatsapp.length, errors: 0, outboxRetries: 0, failedJobs: 0, deadLetterQueue: 0 },
    impact: { botVsManualBaseline: "STATIC_DEMO", timeFromCallToPayment: "STATIC_DEMO", customersRecoveredFromDelinquency: "STATIC_DEMO" }
  };
}

export function staticDemoEnabled() {
  return import.meta.env.VITE_STATIC_DEMO === "true" || !import.meta.env.VITE_API_URL;
}

export async function staticGet(path: string) {
  const db = loadDb();
  if (path === "/dashboard/summary" || path.startsWith("/dashboard/operations") || path.startsWith("/dashboard/collections") || path.startsWith("/dashboard/quality")) return summary(db);
  if (path === "/customers") return db.customers;
  if (path === "/campaigns") return db.campaigns;
  if (path === "/dashboard/calls" || path === "/calls") return db.calls;
  if (path === "/promises") return db.promises;
  if (path === "/escalations") return db.escalations;
  if (path === "/quality/reviews") return db.reviews;
  if (path === "/logs/system") return db.logs;
  if (path === "/outbox") return db.outbox;
  if (path === "/settings/holidays") return db.holidays;
  if (path === "/whatsapp-messages") return db.whatsapp;
  if (path === "/voice/config") {
    return {
      audioSocket: { enabled: true, started: false, host: "0.0.0.0", port: 9092, connections: 0, frames: 0 },
      voiceMode: "mock",
      openaiConfigured: false,
      chatwootConfigured: false,
      telephonyAccounts: db.telephonyAccounts,
      providers: db.providers,
      recentSessions: db.voiceSessions
    };
  }
  if (path === "/voice/sessions") return db.voiceSessions;
  if (path === "/voice/openai/status") return { configured: false, ok: false, status: 0, message: "Demo estatica: configura backend para probar OpenAI real." };
  if (path === "/voice/asterisk/status") return { ok: false, host: "127.0.0.1", port: 5038, message: "Demo estatica: Asterisk AMI requiere backend/PBX real." };
  if (path === "/roles/permissions") return { matrix: db.roles, seeded: db.roles };
  if (path === "/demo/scenarios") {
    return { scenarios: [
      { id: "payment_promise", label: "Promesa de pago", intent: "PROMETE_PAGAR", result: "PAYMENT_PROMISE" },
      { id: "payment_live", label: "Pago en vivo", intent: "PAGA_AHORA", result: "PAYMENT_LIVE" },
      { id: "already_paid", label: "Ya pago sin comprobante", intent: "YA_PAGO", result: "CLAIMED_ALREADY_PAID" },
      { id: "human_escalation", label: "Derivar a humano", intent: "SOLICITA_HUMANO", result: "ESCALATED_HUMAN" },
      { id: "asked_robot", label: "Pregunta si es robot", intent: "PREGUNTA_ROBOT", result: "ESCALATED_HUMAN" },
      { id: "do_not_call", label: "No llamar mas", intent: "NO_LLAMAR", result: "DO_NOT_CALL" },
      { id: "hostile", label: "Hostil", intent: "HOSTIL", result: "HOSTILE" },
      { id: "no_answer", label: "No contesta", intent: "SILENCIO", result: "NO_ANSWER" }
    ] };
  }
  if (path.startsWith("/debug/trace/")) {
    const traceId = path.split("/").pop();
    return {
      traceId,
      logs: db.logs.filter((row: Row) => row.traceId === traceId),
      calls: db.calls.filter((row: Row) => row.debugTraceId === traceId),
      events: db.calls.filter((row: Row) => row.debugTraceId === traceId).map((call: Row) => ({ id: `event-${call.id}`, callId: call.id, eventType: "call_analyzed", eventPayload: call.retellRawPayload })),
      outbox: db.outbox.filter((row: Row) => row.payload?.debug_trace_id === traceId)
    };
  }
  return null;
}

export async function staticPost(path: string, payload: any) {
  const db = loadDb();
  if (path === "/auth/login") {
    const user = db.users.find((item: Row) => item.email === payload.email && item.password === payload.password);
    if (!user) return null;
    return { token: "static-demo-token", user: { id: user.id, name: user.name, email: user.email, role: user.role } };
  }
  if (path === "/customers") {
    const weekly = Number(payload.weeklyInstallmentAmount);
    const installments = Number(payload.currentOverdueInstallments);
    const total = Number(payload.totalOverdueAmount || weekly * installments);
    const customer = {
      id: id("customer"),
      externalId: payload.externalId || `GG-${String(db.customers.length + 1).padStart(4, "0")}`,
      dni: String(payload.dni),
      fullName: String(payload.fullName),
      birthDate: payload.birthDate,
      phonePrimary: String(payload.phonePrimary),
      phoneWhatsapp: payload.phoneWhatsapp || payload.phonePrimary,
      vehicleModel: payload.vehicleModel || "",
      currentOverdueInstallments: installments,
      weeklyInstallmentAmount: weekly,
      totalOverdueAmount: total,
      delinquencyStage: Number(payload.delinquencyStage),
      lastPaymentDate: payload.lastPaymentDate || null,
      brokenPromisesCount: Number(payload.brokenPromisesCount || 0),
      trustVoteUsed: false,
      doNotCall: Boolean(payload.doNotCall),
      askedIfRobot: Boolean(payload.askedIfRobot),
      contactStatus: payload.contactStatus || "NUEVO",
      collectionStatus: payload.collectionStatus || "EN_MORA",
      nextAction: payload.nextAction || (payload.doNotCall ? "NO_LLAMAR_BOT" : payload.askedIfRobot ? "HUMANO_OBLIGATORIO" : "LLAMAR"),
      createdAt: now().toISOString()
    };
    db.customers.unshift(customer);
    if (db.campaigns[0]?._count) db.campaigns[0]._count.customers = db.customers.length;
    db.logs.unshift({ id: id("log"), level: "info", service: "customers", traceId: `customer-${customer.id}`, customerId: customer.id, action: "CUSTOMER_CREATED", message: `Moroso registrado: ${customer.fullName}`, createdAt: now().toISOString() });
    saveDb(db);
    return customer;
  }
  if (path === "/demo/run-scenario") {
    const customer = db.customers.find((item: Row) => item.id === payload.customerId) ?? db.customers[0];
    const scenario = payload.scenario;
    const map: Record<string, [string, string, string, string]> = {
      payment_promise: ["PAYMENT_PROMISE", "PROMETE_PAGAR", "NEGOCIADOR", "Promesa registrada desde demo estatica."],
      payment_live: ["PAYMENT_LIVE", "PAGA_AHORA", "COOPERATIVO", "Pago en vivo registrado desde demo estatica."],
      already_paid: ["CLAIMED_ALREADY_PAID", "YA_PAGO", "YA_PAGO", "Cliente afirma pago sin comprobante."],
      human_escalation: ["ESCALATED_HUMAN", "SOLICITA_HUMANO", "EVASIVO", "Derivacion humana creada."],
      asked_robot: ["ESCALATED_HUMAN", "PREGUNTA_ROBOT", "EVASIVO", "Cliente pregunto si era robot; humano obligatorio."],
      do_not_call: ["DO_NOT_CALL", "NO_LLAMAR", "HOSTIL", "Cliente pidio no llamar mas."],
      hostile: ["HOSTILE", "HOSTIL", "HOSTIL", "Cliente hostil; no reintentar hoy."],
      no_answer: ["NO_ANSWER", "SILENCIO", "EVASIVO", "No contesta."]
    };
    const [result, intent, profile, text] = map[scenario] ?? map.payment_promise;
    const traceId = id("demo-trace");
    const call = makeCall(customer, payload.campaignId ?? "campaign-demo", result, intent, profile, text, traceId);
    db.calls.unshift(call);
    let promise = null;
    let claim = null;
    let escalation = null;
    let whatsapp = null;
    if (scenario === "payment_promise") {
      promise = { id: id("promise"), customerId: customer.id, callId: call.id, customer, call, amount: customer.weeklyInstallmentAmount, promisedDate: daysFromNow(2), status: "PENDIENTE", reminderDayBeforeSent: false, reminderSameDaySent: false, notes: "Promesa estatica" };
      db.promises.unshift(promise);
      whatsapp = { id: id("wa"), customerId: customer.id, callId: call.id, promiseId: promise.id, customer, call, promise, templateName: "POST_LLAMADA_PROMESA", phoneTo: customer.phoneWhatsapp, payload: { amount: promise.amount }, status: "SENT", sentAt: now().toISOString() };
      db.whatsapp.unshift(whatsapp);
    }
    if (scenario === "payment_live") {
      whatsapp = { id: id("wa"), customerId: customer.id, callId: call.id, customer, call, templateName: "POST_LLAMADA_PAGO", phoneTo: customer.phoneWhatsapp, payload: { amount: customer.weeklyInstallmentAmount }, status: "SENT", sentAt: now().toISOString() };
      db.whatsapp.unshift(whatsapp);
    }
    if (scenario === "already_paid") {
      claim = { id: id("claim"), customerId: customer.id, callId: call.id, customer, call, claimDate: now().toISOString(), proofReceived: false, status: "PENDIENTE_COMPROBANTE", notes: "Falta voucher." };
      db.paymentClaims.unshift(claim);
      whatsapp = { id: id("wa"), customerId: customer.id, callId: call.id, customer, call, templateName: "YA_PAGO_SIN_COMPROBANTE", phoneTo: customer.phoneWhatsapp, payload: { proofPhone: "999-999-999" }, status: "SENT", sentAt: now().toISOString() };
      db.whatsapp.unshift(whatsapp);
    }
    if (["human_escalation", "asked_robot", "hostile"].includes(scenario)) {
      escalation = { id: id("esc"), customerId: customer.id, callId: call.id, customer, call, reason: intent, priority: customer.delinquencyStage >= 3 ? "ALTA" : "MEDIA", status: "ABIERTA", scheduledAt: daysFromNow(1), preferredChannel: "TELEFONO", notes: text };
      db.escalations.unshift(escalation);
    }
    if (scenario === "do_not_call") {
      customer.doNotCall = true;
      customer.contactStatus = "NO_LLAMAR";
      customer.nextAction = "NO_LLAMAR_BOT";
    }
    if (scenario === "asked_robot") {
      customer.askedIfRobot = true;
      customer.contactStatus = "ROBOT";
      customer.nextAction = "HUMANO_OBLIGATORIO";
    }
    db.logs.unshift({ id: id("log"), level: profile === "HOSTIL" ? "warn" : "info", service: "static-demo", traceId, customerId: customer.id, callId: call.id, retellCallId: call.retellCallId, action: "DEMO_SCENARIO_RUN", message: text, createdAt: now().toISOString() });
    db.outbox.unshift({ id: id("outbox"), eventType: `DEMO_${result}`, payload: { debug_trace_id: traceId }, status: "PROCESSED", retries: 0, processedAt: now().toISOString() });
    saveDb(db);
    return { traceId, call, promise, claim, escalation, whatsapp };
  }
  if (path === "/voice/sessions/demo") {
    const customer = db.customers.find((item: Row) => item.id === payload.customerId) ?? db.customers[0];
    const text = String(payload.text ?? "Puedo pagar manana.");
    const normalized = text.toLowerCase();
    const intent = normalized.includes("ya pag") || normalized.includes("voucher") ? "YA_PAGO" : normalized.includes("asesor") || normalized.includes("humano") ? "SOLICITA_HUMANO" : normalized.includes("no me") ? "NO_LLAMAR" : "PROMETE_PAGAR";
    const toolName = intent === "YA_PAGO" ? "register_payment_claim" : intent === "SOLICITA_HUMANO" ? "escalate_human" : intent === "NO_LLAMAR" ? "mark_do_not_call" : "register_promise";
    const responseText = intent === "YA_PAGO"
      ? "Gracias por avisarme. Te pedire el comprobante por WhatsApp para cerrar la gestion."
      : intent === "SOLICITA_HUMANO"
        ? "Entiendo, voy a derivar tu caso a un asesor humano."
        : intent === "NO_LLAMAR"
          ? "Registrare tu solicitud para que el bot no vuelva a llamarte."
          : "Perfecto, registro tu compromiso y te envio el resumen por WhatsApp.";
    const call = makeCall(customer, payload.campaignId ?? "campaign-demo", intent === "YA_PAGO" ? "CLAIMED_ALREADY_PAID" : intent === "SOLICITA_HUMANO" ? "ESCALATED_HUMAN" : intent === "NO_LLAMAR" ? "DO_NOT_CALL" : "PAYMENT_PROMISE", intent, intent === "NO_LLAMAR" ? "HOSTIL" : "NEGOCIADOR", responseText, id("voice-trace"));
    const session = {
      id: id("voice-session"),
      callId: call.id,
      customerId: customer.id,
      customer,
      call,
      telephonyAccount: db.telephonyAccounts[0],
      channelId: `dashboard-demo-${Date.now()}`,
      direction: "OUTBOUND",
      status: "ACTIVE",
      turns: [] as Row[],
      startedAt: now().toISOString()
    };
    const turn = {
      id: id("voice-turn"),
      sessionId: session.id,
      speaker: "CUSTOMER",
      inputText: text,
      outputText: responseText,
      intentDetected: intent,
      toolName,
      confidence: 0.91,
      latencyMs: 18,
      createdAt: now().toISOString()
    };
    session.turns.push(turn);
    db.calls.unshift(call);
    db.voiceSessions.unshift(session);
    db.logs.unshift({ id: id("log"), level: "info", service: "voice", traceId: session.id, customerId: customer.id, callId: call.id, action: "VOICE_TURN_PROCESSED", message: responseText, createdAt: now().toISOString() });
    saveDb(db);
    return { session, turn: { sessionId: session.id, turn, response: { text: responseText, intent, confidence: 0.91, toolAction: { name: toolName }, provider: "mock", latencyMs: 18 } } };
  }
  if (path === "/voice/calls/originate") {
    return {
      mode: "static-demo",
      message: "La demo estatica no puede llamar por Asterisk. Ejecuta Docker/API para llamadas reales.",
      payload
    };
  }
  return null;
}

export async function staticPatch(path: string, payload?: any) {
  const db = loadDb();
  const promiseMatch = path.match(/^\/promises\/(.+)\/(fulfilled|broken)$/);
  if (promiseMatch) {
    const promise = db.promises.find((item: Row) => item.id === promiseMatch[1]);
    if (promise) {
      promise.status = promiseMatch[2] === "fulfilled" ? "CUMPLIDA" : "INCUMPLIDA";
      saveDb(db);
      return promise;
    }
  }
  const escalationMatch = path.match(/^\/escalations\/(.+)\/status$/);
  if (escalationMatch) {
    const escalation = db.escalations.find((item: Row) => item.id === escalationMatch[1]);
    if (escalation) {
      escalation.status = payload?.status ?? "CERRADA";
      escalation.notes = payload?.notes ?? escalation.notes;
      saveDb(db);
      return escalation;
    }
  }
  return null;
}
