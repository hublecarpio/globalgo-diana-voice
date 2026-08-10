import bcrypt from "bcryptjs";
import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const prismaMock = vi.hoisted(() => {
  const delegate = () => ({
    findUnique: vi.fn(),
    findFirst: vi.fn(),
    findMany: vi.fn(),
    create: vi.fn(),
    createMany: vi.fn(),
    update: vi.fn(),
    upsert: vi.fn(),
    count: vi.fn(),
    aggregate: vi.fn(),
    groupBy: vi.fn(),
    deleteMany: vi.fn()
  });

  return {
    $queryRaw: vi.fn(),
    $transaction: vi.fn(),
    user: delegate(),
    rolePermission: delegate(),
    customer: delegate(),
    telephonyAccount: delegate(),
    providerConfig: delegate(),
    voiceSession: delegate(),
    voiceTurn: delegate(),
    campaign: delegate(),
    campaignCustomer: delegate(),
    campaignRun: delegate(),
    callAttempt: delegate(),
    call: delegate(),
    callEvent: delegate(),
    callTurn: delegate(),
    paymentPromise: delegate(),
    paymentClaim: delegate(),
    whatsappMessage: delegate(),
    humanEscalation: delegate(),
    qualityReview: delegate(),
    systemLog: delegate(),
    outboxEvent: delegate(),
    holiday: delegate(),
    metricRollup: delegate(),
    rollupCursor: delegate()
  };
});

vi.mock("../../src/config/database.js", () => ({ prisma: prismaMock }));

const portfolioMock = vi.hoisted(() => ({ query: vi.fn() }));
vi.mock("../../src/modules/portfolio/external-portfolio.service.js", () => ({ queryExternalPortfolio: portfolioMock.query }));

const scriptServiceMock = vi.hoisted(() => ({
  listScriptBlocks: vi.fn(),
  getScriptBlock: vi.fn(),
  upsertScriptBlock: vi.fn(),
  renderScriptBlock: vi.fn(),
  renderAllPendingBlocks: vi.fn()
}));
vi.mock("../../src/modules/scripts/script.service.js", () => scriptServiceMock);

const customerId = "11111111-1111-4111-8111-111111111111";
const callId = "22222222-2222-4222-8222-222222222222";
const campaignId = "33333333-3333-4333-8333-333333333333";

function resetPrismaMock() {
  for (const value of Object.values(prismaMock)) {
    if (typeof value === "function" && "mockReset" in value) {
      value.mockReset();
      continue;
    }
    if (value && typeof value === "object") {
      for (const fn of Object.values(value)) {
        if (typeof fn === "function" && "mockReset" in fn) fn.mockReset();
      }
    }
  }

  prismaMock.$queryRaw.mockResolvedValue([{ "?column?": 1 }]);
  prismaMock.$transaction.mockImplementation((ops: Array<Promise<unknown>>) => Promise.all(ops));
  prismaMock.systemLog.create.mockResolvedValue({ id: "log-1" });
  prismaMock.rolePermission.findMany.mockResolvedValue([]);
  prismaMock.telephonyAccount.findMany.mockResolvedValue([]);
  prismaMock.telephonyAccount.findFirst.mockResolvedValue({ id: "tel-1", alias: "GINA2", accountNumber: "51904341408", sipUri: "ia.conecta-bit.com", active: true });
  prismaMock.providerConfig.findMany.mockResolvedValue([]);
  prismaMock.voiceSession.findMany.mockResolvedValue([]);
  prismaMock.call.aggregate.mockResolvedValue({ _avg: { durationSeconds: 0 }, _sum: { livePaymentAmount: 0 }, _count: 0 });
  prismaMock.paymentPromise.aggregate.mockResolvedValue({ _sum: { amount: 0 } });
  prismaMock.outboxEvent.aggregate.mockResolvedValue({ _sum: { retries: 0 } });
  prismaMock.qualityReview.aggregate.mockResolvedValue({ _avg: { score: 0 } });
  prismaMock.qualityReview.count.mockResolvedValue(0);
  prismaMock.campaignRun.findMany.mockResolvedValue([]);
  prismaMock.callAttempt.findMany.mockResolvedValue([]);
  portfolioMock.query.mockResolvedValue({
    items: [],
    pagination: { page: 1, pageSize: 50, totalItems: 0, totalPages: 1 },
    summary: { sourceRecords: 0, filteredRecords: 0, totalDebt: 0, averageDebt: 0, averageOverdueInstallments: 0, withAlternativePhones: 0, byStage: [] },
    source: { provider: "n8n", generatedAt: null, fetchedAt: new Date(0).toISOString(), cached: false, filters: { min: 8, max: 100 } }
  });
}

// Suite legada: prueba la logica de negocio de las rutas SIN pasar por el gate
// global de auth (Fase 0). El gate en si se cubre en tests/integration/auth-gate.test.ts.
process.env.API_AUTH_ENFORCED = "false";

async function makeApp() {
  const { buildApp } = await import("../../src/app.js");
  const app = await buildApp();
  return app;
}

describe("DIANA API", () => {
  beforeEach(resetPrismaMock);

  afterEach(() => {
    vi.clearAllMocks();
  });

  it("logs in with JWT and rejects wrong passwords", async () => {
    const app = await makeApp();
    const passwordHash = await bcrypt.hash("secret", 4);
    prismaMock.user.findUnique.mockResolvedValue({
      id: "user-1",
      name: "Admin",
      email: "admin@globalgo.local",
      role: "ADMIN",
      active: true,
      passwordHash
    });

    const ok = await app.inject({ method: "POST", url: "/auth/login", payload: { email: "admin@globalgo.local", password: "secret" } });
    expect(ok.statusCode).toBe(200);
    expect(ok.json().token).toBeTypeOf("string");

    const bad = await app.inject({ method: "POST", url: "/auth/login", payload: { email: "admin@globalgo.local", password: "bad" } });
    expect(bad.statusCode).toBe(401);
    await app.close();
  }, 20_000);

  it("validates and forwards portfolio filters to the n8n adapter", async () => {
    const app = await makeApp();
    const response = await app.inject({
      method: "GET",
      url: "/portfolio/external?min=8&max=100&page=2&pageSize=50&stage=4&search=abc&refresh=true"
    });

    expect(response.statusCode).toBe(200);
    expect(portfolioMock.query).toHaveBeenCalledWith({
      min: 8,
      max: 100,
      page: 2,
      pageSize: 50,
      stage: 4,
      search: "abc",
      refresh: true
    });
    await app.close();
  });

  it("imports customers with normalized collection fields", async () => {
    const app = await makeApp();
    prismaMock.customer.create.mockImplementation(({ data }) => Promise.resolve({ id: customerId, ...data }));

    const response = await app.inject({
      method: "POST",
      url: "/customers/import",
      payload: {
        customers: [
          {
            dni: "70123456",
            full_name: "Maria Cliente",
            birth_date: "1990-01-15",
            phone_primary: "999999999",
            weekly_installment_amount: "250.00",
            total_overdue_amount: "750.00",
            delinquency_stage: 2,
            current_overdue_installments: 3
          }
        ]
      }
    });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ imported: 1 });
    expect(prismaMock.customer.create).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ dni: "70123456", delinquencyStage: 2 })
    }));
    await app.close();
  }, 10_000);

  it("registers an individual delinquent customer with validated collection data", async () => {
    const app = await makeApp();
    prismaMock.customer.create.mockImplementation(({ data }) => Promise.resolve({ id: customerId, ...data }));

    const response = await app.inject({
      method: "POST",
      url: "/customers",
      payload: {
        dni: "70123456",
        fullName: "Maria Cliente Nueva",
        birthDate: "1990-01-15",
        phonePrimary: "999999999",
        vehicleModel: "Toyota Yaris",
        currentOverdueInstallments: 3,
        weeklyInstallmentAmount: 250,
        delinquencyStage: 2
      }
    });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual(expect.objectContaining({
      id: customerId,
      dni: "70123456",
      fullName: "Maria Cliente Nueva",
      phoneWhatsapp: "999999999",
      totalOverdueAmount: "750"
    }));
    expect(prismaMock.customer.create).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({
        currentOverdueInstallments: 3,
        weeklyInstallmentAmount: "250",
        totalOverdueAmount: "750",
        delinquencyStage: 2,
        nextAction: "LLAMAR"
      })
    }));
    expect(prismaMock.systemLog.create).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ action: "CUSTOMER_CREATED", customerId })
    }));
    await app.close();
  }, 10_000);

  it("starts outbound calls only for customers allowed to receive bot calls", async () => {
    const app = await makeApp();
    prismaMock.customer.findUnique.mockResolvedValueOnce({
      id: customerId,
      dni: "70123456",
      fullName: "Maria Cliente",
      birthDate: new Date("1990-01-15"),
      phonePrimary: "999999999",
      phoneWhatsapp: "999999999",
      vehicleModel: "Toyota",
      currentOverdueInstallments: 1,
      weeklyInstallmentAmount: { toString: () => "250.00" },
      totalOverdueAmount: { toString: () => "250.00" },
      delinquencyStage: 1,
      lastPaymentDate: null,
      brokenPromisesCount: 0,
      trustVoteUsed: false,
      doNotCall: false,
      askedIfRobot: false
    });
    prismaMock.call.create.mockResolvedValue({ id: callId, customerId, status: "QUEUED" });

    const ok = await app.inject({ method: "POST", url: "/calls/outbound", payload: { customerId, campaignId } });
    expect(ok.statusCode).toBe(200);
    expect(prismaMock.call.create).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ customerId, campaignId, status: "QUEUED" })
    }));

    prismaMock.customer.findUnique.mockResolvedValueOnce({ id: customerId, doNotCall: true, askedIfRobot: false });
    const blocked = await app.inject({ method: "POST", url: "/calls/outbound", payload: { customerId } });
    expect(blocked.statusCode).toBe(409);
    await app.close();
  });

  it("processes Retell webhooks idempotently and updates call analysis", async () => {
    const app = await makeApp();
    prismaMock.callEvent.findUnique.mockResolvedValueOnce(null);
    prismaMock.call.findUnique.mockResolvedValueOnce({
      id: callId,
      status: "IN_PROGRESS",
      transcript: null,
      recordingUrl: null,
      summary: null,
      detectedIntent: null,
      detectedProfile: null,
      callResult: null
    });
    prismaMock.callEvent.create.mockResolvedValue({ id: "event-1" });
    prismaMock.call.update.mockResolvedValue({ id: callId, status: "COMPLETED" });

    const response = await app.inject({
      method: "POST",
      url: "/webhooks/retell",
      payload: {
        event_id: "retell-event-1",
        event: "call_ended",
        call_id: "retell-call-1",
        status: "COMPLETED",
        transcript: "texto",
        recording_url: "https://audio.example/1",
        summary: "resumen",
        analysis: { intent: "PROMETE_PAGAR", profile: "NEGOCIADOR", result: "PAYMENT_PROMISE" }
      }
    });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ processed: true, eventId: "event-1" });
    expect(prismaMock.call.update).toHaveBeenCalledWith(expect.objectContaining({
      where: { id: callId },
      data: expect.objectContaining({ detectedIntent: "PROMETE_PAGAR", callResult: "PAYMENT_PROMISE" })
    }));

    prismaMock.callEvent.findUnique.mockResolvedValueOnce({ id: "event-1" });
    const duplicate = await app.inject({ method: "POST", url: "/webhooks/retell", payload: { event_id: "retell-event-1" } });
    expect(duplicate.json()).toEqual({ duplicate: true, eventId: "event-1" });
    await app.close();
  });

  it("creates filtered campaign lists and exposes the dialer queue", async () => {
    const app = await makeApp();
    const customer = {
      id: customerId,
      dni: "70123456",
      fullName: "Maria Cliente",
      phonePrimary: "999999999",
      phoneWhatsapp: "999999999",
      currentOverdueInstallments: 2,
      weeklyInstallmentAmount: "250.00",
      totalOverdueAmount: "500.00",
      delinquencyStage: 1,
      doNotCall: false,
      askedIfRobot: false,
      collectionStatus: "EN_MORA",
      createdAt: new Date("2026-06-18T00:00:00Z")
    };
    const campaign = {
      id: campaignId,
      name: "Lista tramo 1",
      description: "Lista filtrada",
      stageFilter: 1,
      status: "ACTIVA",
      allowedStartTime: "08:00",
      allowedEndTime: "21:00",
      maxAttemptsPerDay: 3,
      maxAttemptsPerWeek: 3,
      concurrencyLimit: 3,
      speechMode: "DOCUMENT_STRICT"
    };
    const queueRow = {
      id: "44444444-4444-4444-8444-444444444444",
      campaignId,
      customerId,
      status: "PENDIENTE",
      attemptsCount: 0,
      attemptsThisWeek: 0,
      nextAttemptAt: new Date("2026-06-18T14:00:00Z"),
      customer,
      campaign
    };

    prismaMock.customer.findMany.mockResolvedValue([customer]);
    prismaMock.campaign.create.mockImplementation(({ data }) => Promise.resolve({
      ...campaign,
      ...data,
      customers: data.customers.create.map((row: any) => ({ ...row, customer })),
      _count: { customers: 1, calls: 0 }
    }));
    prismaMock.campaignCustomer.findMany.mockResolvedValue([queueRow]);
    prismaMock.campaignCustomer.groupBy.mockResolvedValue([{ status: "PENDIENTE", _count: 1 }]);
    prismaMock.holiday.findMany.mockResolvedValue([]);
    prismaMock.call.count.mockResolvedValue(0);
    prismaMock.campaign.findUnique.mockResolvedValue(campaign);
    prismaMock.campaignCustomer.findFirst.mockResolvedValue(queueRow);

    const created = await app.inject({
      method: "POST",
      url: "/campaigns/from-filter",
      payload: {
        name: "Lista tramo 1",
        description: "Lista filtrada",
        stageFilter: 1,
        minOverdueInstallments: 2,
        maxAttemptsPerDay: 3,
        maxAttemptsPerWeek: 5,
        activate: true
      }
    });
    expect(created.statusCode).toBe(200);
    expect(created.json().matchedCustomers).toBe(1);
    expect(prismaMock.customer.findMany).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({
        delinquencyStage: 1,
        currentOverdueInstallments: { gte: 2 },
        doNotCall: false,
        askedIfRobot: false
      })
    }));

    const selected = await app.inject({
      method: "POST",
      url: "/campaigns/from-selection",
      payload: {
        name: "Grupo seleccionado",
        customerIds: [customerId, customerId],
        concurrencyLimit: 4,
        activate: true
      }
    });
    expect(selected.statusCode).toBe(200);
    expect(selected.json()).toEqual(expect.objectContaining({
      requestedCustomers: 1,
      foundCustomers: 1,
      eligibleCustomers: 1,
      excludedCustomers: 0
    }));
    expect(prismaMock.customer.findMany).toHaveBeenLastCalledWith(expect.objectContaining({
      where: { id: { in: [customerId] } }
    }));
    expect(prismaMock.campaign.create).toHaveBeenLastCalledWith(expect.objectContaining({
      data: expect.objectContaining({
        name: "Grupo seleccionado",
        status: "ACTIVA",
        concurrencyLimit: 4,
        speechMode: "DOCUMENT_STRICT"
      })
    }));

    const queue = await app.inject({ method: "GET", url: "/dialer/queue" });
    expect(queue.statusCode).toBe(200);
    expect(queue.json().rows[0].customer.fullName).toBe("Maria Cliente");
    expect(queue.json().statusCounts[0]).toEqual({ status: "PENDIENTE", _count: 1 });

    const next = await app.inject({ method: "POST", url: `/campaigns/${campaignId}/dial-next`, payload: { dryRun: true } });
    expect(next.statusCode).toBe(200);
    expect(next.json()).toEqual(expect.objectContaining({ status: "READY" }));
    expect(next.json().item.customer.phonePrimary).toBe("999999999");

    const batch = await app.inject({ method: "POST", url: `/campaigns/${campaignId}/dial-batch`, payload: { limit: 3, dryRun: true, now: "2026-06-20T16:00:00.000Z" } });
    expect(batch.statusCode).toBe(200);
    expect(batch.json()).toEqual(expect.objectContaining({ status: "READY", requested: 3 }));
    expect(batch.json().eligible).toHaveLength(1);
    await app.close();
  });

  it("supports Retell custom functions for identity, promises, do-not-call, SMS and payment links", async () => {
    const app = await makeApp();
    prismaMock.customer.findUnique.mockResolvedValue({ id: customerId, birthDate: new Date("1990-01-15") });
    prismaMock.paymentPromise.create.mockResolvedValue({ id: "promise-1", status: "PENDIENTE" });
    prismaMock.customer.update.mockResolvedValue({ id: customerId, doNotCall: true });
    prismaMock.call.update.mockResolvedValue({ id: callId, doNotCallRequested: true });

    const identity = await app.inject({ method: "POST", url: "/retell/functions/validate-identity", payload: { customerId, birthDate: "1990-01-15" } });
    expect(identity.json()).toEqual({ validated: true });

    const promise = await app.inject({ method: "POST", url: "/retell/functions/register-promise", payload: { customerId, callId, amount: 250, promisedDate: "2026-06-04" } });
    expect(promise.statusCode).toBe(200);

    const doNotCall = await app.inject({ method: "POST", url: "/retell/functions/do-not-call", payload: { customerId, callId } });
    expect(doNotCall.json()).toEqual({ ok: true });

    const sms = await app.inject({ method: "POST", url: "/retell/functions/send-sms", payload: { customerId, callId, phoneTo: "999999999", templateName: "LLAMADA_CORTADA", payload: {} } });
    expect(sms.json()).toEqual(expect.objectContaining({ status: "MOCK_RECORDED", mode: "mock", delivered: false }));

    const link = await app.inject({ method: "POST", url: "/retell/functions/get-payment-link", payload: { customerId } });
    expect(link.json().url).toContain(customerId);
    await app.close();
  });

  it("returns dashboard summary, CSV export, debug traces and readiness", async () => {
    const app = await makeApp();
    prismaMock.call.count.mockResolvedValue(10);
    prismaMock.call.aggregate.mockResolvedValueOnce({ _avg: { durationSeconds: 90 } }).mockResolvedValueOnce({ _sum: { livePaymentAmount: 300 }, _count: 1 });
    prismaMock.paymentPromise.groupBy.mockResolvedValue([{ status: "PENDIENTE", _count: 2 }]);
    prismaMock.paymentPromise.count.mockResolvedValue(2);
    prismaMock.paymentPromise.aggregate.mockResolvedValue({ _sum: { amount: 500 } });
    prismaMock.humanEscalation.count.mockResolvedValue(1);
    prismaMock.whatsappMessage.count.mockResolvedValue(3);
    prismaMock.systemLog.count.mockResolvedValue(0);
    prismaMock.outboxEvent.aggregate.mockResolvedValue({ _sum: { retries: 0 } });
    prismaMock.qualityReview.count.mockResolvedValue(1);
    prismaMock.qualityReview.aggregate.mockResolvedValue({ _avg: { score: 92.5 } });
    prismaMock.call.groupBy.mockResolvedValue([{ callResult: "PAYMENT_PROMISE", _count: 4 }]);
    prismaMock.customer.groupBy.mockResolvedValue([{ delinquencyStage: 1, _count: 5 }]);
    prismaMock.call.findMany.mockResolvedValue([{ id: callId, retellCallId: "r1", status: "COMPLETED", callResult: "PAYMENT_PROMISE", detectedIntent: "PROMETE_PAGAR", detectedProfile: "NEGOCIADOR", createdAt: new Date("2026-06-02T00:00:00Z") }]);
    prismaMock.systemLog.findMany.mockResolvedValue([{ id: "log-1" }]);
    prismaMock.callEvent.findMany.mockResolvedValue([]);
    prismaMock.outboxEvent.findMany.mockResolvedValue([]);

    const summary = await app.inject({ method: "GET", url: "/dashboard/summary" });
    expect(summary.statusCode).toBe(200);
    expect(summary.json().impact.botVsManualBaseline).toBe("PENDING_BASELINE");

    const csv = await app.inject({ method: "GET", url: "/dashboard/export/calls.csv" });
    expect(csv.body).toContain("retell_call_id");

    const debug = await app.inject({ method: "GET", url: "/debug/trace/trace-1" });
    expect(debug.json().traceId).toBe("trace-1");

    const ready = await app.inject({ method: "GET", url: "/ready" });
    expect(ready.statusCode).toBe(200);
    await app.close();
  });

  it("runs demo scenarios and creates the expected post-call artifacts", async () => {
    const app = await makeApp();
    prismaMock.customer.findUnique.mockResolvedValue({
      id: customerId,
      fullName: "Maria Cliente",
      phonePrimary: "999999999",
      phoneWhatsapp: "999999999",
      delinquencyStage: 2,
      brokenPromisesCount: 2,
      trustVoteUsed: false,
      weeklyInstallmentAmount: "250.00"
    });
    prismaMock.call.create.mockResolvedValue({
      id: callId,
      customerId,
      retellCallId: "retell-demo",
      status: "COMPLETED",
      callResult: "PAYMENT_PROMISE",
      debugTraceId: "demo-trace"
    });
    prismaMock.callTurn.createMany.mockResolvedValue({ count: 4 });
    prismaMock.callEvent.create.mockResolvedValue({ id: "event-1" });
    prismaMock.paymentPromise.create.mockResolvedValue({ id: "promise-1", customerId, callId, status: "PENDIENTE", promisedDate: new Date("2026-06-04") });
    prismaMock.whatsappMessage.create.mockResolvedValue({ id: "wa-1", status: "SENT", templateName: "POST_LLAMADA_PROMESA" });
    prismaMock.outboxEvent.create.mockResolvedValue({ id: "outbox-1" });

    const response = await app.inject({
      method: "POST",
      url: "/demo/run-scenario",
      payload: { customerId, campaignId, scenario: "payment_promise" }
    });

    expect(response.statusCode).toBe(200);
    expect(response.json().promise.status).toBe("PENDIENTE");
    expect(response.json().whatsapp.status).toBe("SENT");
    expect(prismaMock.call.create).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ callResult: "PAYMENT_PROMISE", detectedIntent: "PROMETE_PAGAR" })
    }));
    await app.close();
  });

  it("exposes callcenter audit history endpoints from DB", async () => {
    const app = await makeApp();
    prismaMock.campaignRun.findMany.mockResolvedValue([
      {
        id: "cc-run-1",
        name: "QA",
        mode: "transfer_first_answer",
        operatorNumber: "51992544801",
        requestedBy: "callcenter",
        status: "RUNNING",
        createdAt: new Date("2026-07-21T10:00:00.000Z"),
        updatedAt: new Date("2026-07-21T10:00:00.000Z"),
        attempts: [
          { dialResult: "ANSWERED", transferred: true },
          { dialResult: "NO_ANSWER", transferred: false }
        ]
      }
    ]);
    prismaMock.callAttempt.findMany.mockResolvedValue([
      { id: "att-1", campaignRunId: "cc-run-1", phone: "999", dialResult: "ANSWERED", transferred: true }
    ]);

    const campaigns = await app.inject({ method: "GET", url: "/callcenter/campaigns" });
    expect(campaigns.statusCode).toBe(200);
    const run = campaigns.json().campaigns[0];
    expect(run.id).toBe("cc-run-1");
    expect(run.total).toBe(2);
    expect(run.counts.ANSWERED_TRANSFERRED).toBe(1);
    expect(run.counts.NO_ANSWER).toBe(1);

    const calls = await app.inject({ method: "GET", url: "/callcenter/calls?campaignRunId=cc-run-1" });
    expect(calls.statusCode).toBe(200);
    expect(calls.json().attempts[0].id).toBe("att-1");
    expect(prismaMock.callAttempt.findMany).toHaveBeenCalledWith(expect.objectContaining({
      where: { campaignRunId: "cc-run-1" }
    }));
    await app.close();
  });

  it("exposes role permissions, telephony config and processes a DIANA voice turn", async () => {
    const app = await makeApp();
    const customer = {
      id: customerId,
      fullName: "Maria Cliente",
      phonePrimary: "999999999",
      phoneWhatsapp: "999999999",
      currentOverdueInstallments: 2,
      weeklyInstallmentAmount: { toString: () => "250.00" },
      totalOverdueAmount: { toString: () => "500.00" },
      delinquencyStage: 2,
      brokenPromisesCount: 1,
      trustVoteUsed: false
    };
    const call = {
      id: callId,
      customerId,
      retellCallId: "asterisk-demo",
      status: "IN_PROGRESS",
      debugTraceId: "voice-trace"
    };
    const session = {
      id: "44444444-4444-4444-8444-444444444444",
      customerId,
      callId,
      status: "ACTIVE",
      channelId: "dashboard-demo",
      startedAt: new Date("2026-06-14T00:00:00Z"),
      customer,
      call,
      turns: []
    };

    prismaMock.rolePermission.findMany.mockResolvedValue([{ id: "role-1", role: "ADMIN", permission: "voice:configure", description: "Configurar voz" }]);
    prismaMock.telephonyAccount.upsert.mockImplementation(({ create }) => Promise.resolve({ id: "55555555-5555-4555-8555-555555555555", ...create }));
    prismaMock.customer.findUnique.mockResolvedValue(customer);
    prismaMock.call.create.mockResolvedValue(call);
    prismaMock.voiceSession.create.mockResolvedValue(session);
    prismaMock.voiceSession.findUnique.mockResolvedValue(session);
    prismaMock.voiceTurn.create.mockImplementation(({ data }) => Promise.resolve({ id: "turn-1", ...data }));
    prismaMock.call.update.mockResolvedValue({ ...call, detectedIntent: "PROMETE_PAGAR" });
    prismaMock.paymentPromise.create.mockResolvedValue({ id: "promise-voice", customerId, callId, status: "PENDIENTE" });
    prismaMock.whatsappMessage.create.mockResolvedValue({ id: "wa-voice", status: "SENT" });

    const roles = await app.inject({ method: "GET", url: "/roles/permissions" });
    expect(roles.statusCode).toBe(200);
    expect(roles.json().matrix.some((item: any) => item.permission === "voice:operate")).toBe(true);

    const telephony = await app.inject({ method: "POST", url: "/telephony/accounts", payload: { alias: "GINA2", accountNumber: "51904341408", sipUri: "ia.conecta-bit.com" } });
    expect(telephony.statusCode).toBe(200);

    const config = await app.inject({ method: "GET", url: "/voice/config" });
    expect(config.statusCode).toBe(200);
    expect(config.json().audioSocket.port).toBeTypeOf("number");

    const voice = await app.inject({ method: "POST", url: "/voice/sessions/demo", payload: { customerId, text: "Puedo pagar manana por Yape." } });
    expect(voice.statusCode).toBe(200);
    // Validacion de negocio: en el primer turno DIANA pide fecha de nacimiento antes de aceptar promesas.
    expect(voice.json().turn.response.text.toLowerCase()).toContain("fecha de nacimiento");
    expect(voice.json().turn.response.intent).not.toBe("PROMETE_PAGAR");
    expect(prismaMock.paymentPromise.create).not.toHaveBeenCalled();
    await app.close();
  });

  it("creates SMS, WhatsApp and outbox follow-up when an outbound call fails", async () => {
    const { runFailedOutboundFollowUp } = await import("../../src/modules/voice/voice-orchestrator.service.js");
    const session = {
      id: "44444444-4444-4444-8444-444444444444",
      customerId,
      callId,
      startedAt: new Date(Date.now() - 5_000),
      customer: {
        id: customerId,
        fullName: "Maria Cliente",
        phonePrimary: "999999999",
        phoneWhatsapp: "999999999"
      },
      call: {
        id: callId,
        retellCallId: "asterisk-demo",
        debugTraceId: "voice-trace",
        retellRawPayload: { source: "asterisk-audiosocket" }
      }
    };
    prismaMock.voiceSession.findUnique.mockResolvedValue(session);
    prismaMock.call.update.mockResolvedValue({ id: callId, status: "TECHNICAL_ERROR" });
    prismaMock.customer.update.mockResolvedValue({ id: customerId, contactStatus: "NO_CONTESTA" });
    prismaMock.whatsappMessage.create.mockResolvedValue({ id: "wa-failed", status: "MOCK_RECORDED", templateName: "LLAMADA_CORTADA" });
    prismaMock.outboxEvent.create.mockResolvedValue({ id: "outbox-failed", status: "PROCESSED" });
    prismaMock.voiceSession.update.mockResolvedValue({ ...session, status: "FAILED" });

    const result = await runFailedOutboundFollowUp({
      sessionId: session.id,
      reason: "Originate failed para 51999999999 via globalgo-trunk",
      originalPhoneNumber: "999999999",
      dialNumber: "51999999999"
    });

    expect(result.whatsapp.status).toBe("MOCK_RECORDED");
    expect(result.sms.status).toBe("MOCK_RECORDED");
    expect(result.outbox.status).toBe("PROCESSED");
    expect(result.voiceMessage).toContain("soy DIANA");
    expect(prismaMock.call.update).toHaveBeenCalledWith(expect.objectContaining({
      where: { id: callId },
      data: expect.objectContaining({ callResult: "TECHNICAL_ERROR", nextAction: "REINTENTAR_LLAMADA" })
    }));
    expect(prismaMock.whatsappMessage.create).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ templateName: "LLAMADA_CORTADA" })
    }));
    expect(prismaMock.outboxEvent.create).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ eventType: "FAILED_CALL_FOLLOW_UP", status: "PROCESSED" })
    }));
  });

  it("links AudioSocket UUID to the original customer session and builds a data-driven greeting", async () => {
    const { attachAudioSocketToSession, buildInitialVoiceGreeting } = await import("../../src/modules/voice/voice-orchestrator.service.js");
    const sessionId = "44444444-4444-4444-8444-444444444444";
    const customer = {
      id: customerId,
      fullName: "Iam Carpio",
      currentOverdueInstallments: 3,
      totalOverdueAmount: { toString: () => "720.00" },
      delinquencyStage: 2
    };
    const session = {
      id: sessionId,
      customerId,
      callId,
      channelId: "ami-originate-old",
      status: "ACTIVE",
      metadata: { source: "asterisk-ami" },
      customer,
      call: { id: callId },
      telephonyAccount: { id: "tel-1" },
      turns: []
    };

    prismaMock.voiceSession.findUnique.mockResolvedValue(session);
    prismaMock.voiceSession.update.mockResolvedValue({ ...session, channelId: "rtp-channel" });

    const linked = await attachAudioSocketToSession({
      sessionId,
      channelId: "rtp-channel",
      remoteAddress: "172.18.0.4"
    });
    const greeting = await buildInitialVoiceGreeting(sessionId);

    expect(linked?.channelId).toBe("rtp-channel");
    expect(prismaMock.voiceSession.update).toHaveBeenCalledWith(expect.objectContaining({
      where: { id: sessionId },
      data: expect.objectContaining({ channelId: "rtp-channel", status: "ACTIVE" })
    }));
    expect(greeting).toContain("Carpio");
    expect(greeting).toContain("Global Go");
    expect(greeting).not.toContain("3 cuotas");
    expect(greeting).not.toContain("720.00 soles");
  });
});

describe("analytics API (Fase B1)", () => {
  beforeEach(resetPrismaMock);
  afterEach(() => {
    vi.clearAllMocks();
  });

  it("serves KPIs, timeseries and distribution by profile and stage from rollups", async () => {
    const app = await makeApp();
    prismaMock.metricRollup.aggregate.mockResolvedValue({
      _sum: {
        dialed: 40,
        answered: 30,
        effectiveContact: 24,
        noAnswer: 8,
        failed: 2,
        hangupEarly: 4,
        hangupMid: 5,
        hangupLate: 3,
        promisesCount: 12,
        promisesFulfilled: 7,
        promisedAmount: 4200,
        recoveredAmount: 2600,
        totalDurationSeconds: 3200
      }
    });
    prismaMock.metricRollup.groupBy.mockImplementation(({ by }: any) => {
      if (by?.[0] === "delinquencyStage") {
        return Promise.resolve([{ delinquencyStage: 1, _sum: { dialed: 25 } }, { delinquencyStage: 4, _sum: { dialed: 15 } }]);
      }
      if (by?.[0] === "detectedProfile") {
        return Promise.resolve([{ detectedProfile: "COOPERATIVO", _sum: { dialed: 18 } }, { detectedProfile: "EVASIVO", _sum: { dialed: 22 } }]);
      }
      if (by?.[0] === "campaignRunId") {
        return Promise.resolve([
          { campaignRunId: "run-a", _sum: { dialed: 20, effectiveContact: 14, promisesCount: 8, promisedAmount: 3000, recoveredAmount: 1800 } },
          { campaignRunId: "run-b", _sum: { dialed: 20, effectiveContact: 10, promisesCount: 4, promisedAmount: 1200, recoveredAmount: 800 } }
        ]);
      }
      // timeseries groupBy bucketStart
      return Promise.resolve([{ bucketStart: new Date("2026-07-20T13:00:00Z"), _sum: { effectiveContact: 9 } }]);
    });

    const kpis = await app.inject({ method: "GET", url: "/analytics/kpis?campaignRunId=b1-kpis" });
    expect(kpis.statusCode).toBe(200);
    expect(kpis.json()).toEqual(expect.objectContaining({ dialed: 40, effectiveContact: 24, recoveredAmount: 2600, averageDurationSeconds: 80 }));

    const ts = await app.inject({ method: "GET", url: "/analytics/timeseries?metric=effectiveContact&campaignRunId=b1-ts" });
    expect(ts.statusCode).toBe(200);
    expect(ts.json().metric).toBe("effectiveContact");
    expect(ts.json().points[0]).toEqual({ bucketStart: "2026-07-20T13:00:00.000Z", value: 9 });

    const byProfile = await app.inject({ method: "GET", url: "/analytics/distribution?dimension=detectedProfile&campaignRunId=b1-p" });
    expect(byProfile.statusCode).toBe(200);
    expect(byProfile.json()).toEqual({ dimension: "detectedProfile", buckets: [{ key: "COOPERATIVO", dialed: 18 }, { key: "EVASIVO", dialed: 22 }] });

    const byStage = await app.inject({ method: "GET", url: "/analytics/distribution?dimension=delinquencyStage&campaignRunId=b1-s" });
    expect(byStage.statusCode).toBe(200);
    expect(byStage.json()).toEqual({ dimension: "delinquencyStage", buckets: [{ key: "1", dialed: 25 }, { key: "4", dialed: 15 }] });

    const byCampaign = await app.inject({ method: "GET", url: "/analytics/kpis-by-campaign?from=2026-07-01T00:00:00Z" });
    expect(byCampaign.statusCode).toBe(200);
    // ordenado por recuperado desc: run-a (1800) antes que run-b (800)
    expect(byCampaign.json().rows.map((r: any) => r.campaignRunId)).toEqual(["run-a", "run-b"]);
    expect(byCampaign.json().rows[0]).toEqual(expect.objectContaining({ effectiveContact: 14, promisesCount: 8, recoveredAmount: 1800 }));
    await app.close();
  });

  it("streams an initial KPI snapshot over SSE and closes cleanly in test mode", async () => {
    const app = await makeApp();
    prismaMock.metricRollup.aggregate.mockResolvedValue({ _sum: { dialed: 5, recoveredAmount: 300, totalDurationSeconds: 100 } });

    const response = await app.inject({ method: "GET", url: "/analytics/stream?campaignRunId=b1-sse" });
    expect(response.statusCode).toBe(200);
    expect(response.headers["content-type"]).toContain("text/event-stream");
    expect(response.body).toContain("event: kpis");
    const dataLine = response.body.split("\n").find((line) => line.startsWith("data: "));
    expect(dataLine).toBeTruthy();
    const snapshot = JSON.parse(dataLine!.slice("data: ".length));
    expect(snapshot.kpis.dialed).toBe(5);
    expect(snapshot).toHaveProperty("generatedAt");
    await app.close();
  }, 10_000);
});

describe("scripts API", () => {
  const blockId = "55555555-5555-4555-8555-555555555555";
  const baseBlock = {
    id: blockId,
    key: "t2.opener",
    stage: 2,
    etapa: "APERTURA",
    variant: 1,
    text: "Hola [Nombre], te llamo de Global Go.",
    audioPath: null,
    audioStatus: "PENDING",
    active: true
  };

  beforeEach(() => {
    resetPrismaMock();
    scriptServiceMock.listScriptBlocks.mockReset();
    scriptServiceMock.getScriptBlock.mockReset();
    scriptServiceMock.upsertScriptBlock.mockReset();
    scriptServiceMock.renderScriptBlock.mockReset();
    scriptServiceMock.renderAllPendingBlocks.mockReset();
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  it("lists script blocks forwarding the parsed filters", async () => {
    const app = await makeApp();
    scriptServiceMock.listScriptBlocks.mockResolvedValue([baseBlock]);

    const response = await app.inject({ method: "GET", url: "/scripts?stage=2&etapa=APERTURA&key=t2.opener&active=true" });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual([baseBlock]);
    expect(scriptServiceMock.listScriptBlocks).toHaveBeenCalledWith({ stage: 2, key: "t2.opener", active: true });

    scriptServiceMock.listScriptBlocks.mockResolvedValue([baseBlock, { ...baseBlock, id: "otro", etapa: "CIERRE" }]);
    const filtered = await app.inject({ method: "GET", url: "/scripts?etapa=CIERRE" });
    expect(filtered.json()).toHaveLength(1);
    expect(filtered.json()[0].etapa).toBe("CIERRE");
    await app.close();
  });

  it("rejects invalid script keys with 400 and upserts canonical stage/global keys", async () => {
    const app = await makeApp();
    scriptServiceMock.upsertScriptBlock.mockImplementation((input) => Promise.resolve({ ...baseBlock, ...input }));

    for (const key of ["t9.opener", "t2.saludo_inventado", "opener", "g.inexistente"]) {
      const bad = await app.inject({ method: "POST", url: "/scripts", payload: { key, etapa: "APERTURA", variant: 1, text: "Hola" } });
      expect(bad.statusCode).toBe(400);
    }
    expect(scriptServiceMock.upsertScriptBlock).not.toHaveBeenCalled();

    const staged = await app.inject({
      method: "POST",
      url: "/scripts",
      payload: { key: "t3.refinanciamiento", etapa: "NEGOCIACION", variant: 2, text: "Podemos ver un refinanciamiento, [Nombre]." }
    });
    expect(staged.statusCode).toBe(200);
    expect(scriptServiceMock.upsertScriptBlock).toHaveBeenCalledWith({
      key: "t3.refinanciamiento",
      stage: 3,
      etapa: "NEGOCIACION",
      variant: 2,
      text: "Podemos ver un refinanciamiento, [Nombre].",
      active: true
    });

    const globalBlock = await app.inject({
      method: "POST",
      url: "/scripts",
      payload: { key: "g.sigues_ahi", etapa: "GLOBAL", text: "Sigues ahi?", active: false }
    });
    expect(globalBlock.statusCode).toBe(200);
    expect(scriptServiceMock.upsertScriptBlock).toHaveBeenLastCalledWith(expect.objectContaining({ key: "g.sigues_ahi", stage: null, variant: 1, active: false }));
    await app.close();
  });

  it("patches text/active reusing the service upsert", async () => {
    const app = await makeApp();
    scriptServiceMock.getScriptBlock.mockResolvedValue(baseBlock);
    scriptServiceMock.upsertScriptBlock.mockImplementation((input) => Promise.resolve({ ...baseBlock, ...input }));

    const response = await app.inject({ method: "PATCH", url: `/scripts/${blockId}`, payload: { active: false } });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual(expect.objectContaining({ id: blockId, active: false }));
    expect(scriptServiceMock.upsertScriptBlock).toHaveBeenCalledWith({
      key: baseBlock.key,
      stage: baseBlock.stage,
      etapa: baseBlock.etapa,
      variant: baseBlock.variant,
      text: baseBlock.text,
      active: false
    });

    scriptServiceMock.getScriptBlock.mockResolvedValueOnce(null);
    const missing = await app.inject({ method: "PATCH", url: `/scripts/${blockId}`, payload: { text: "Nuevo texto" } });
    expect(missing.statusCode).toBe(404);
    await app.close();
  });

  it("renders every pending block via POST /scripts/render-all", async () => {
    const app = await makeApp();
    const summary = { rendered: ["g.uno#1"], failed: [], skippedTemplates: ["t2.situacion#1"] };
    scriptServiceMock.renderAllPendingBlocks.mockResolvedValue(summary);

    const response = await app.inject({ method: "POST", url: "/scripts/render-all" });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual(summary);
    expect(scriptServiceMock.renderAllPendingBlocks).toHaveBeenCalledTimes(1);
    await app.close();
  });

  it("re-renders a block returning its audio status", async () => {
    const app = await makeApp();
    scriptServiceMock.getScriptBlock.mockResolvedValue(baseBlock);
    scriptServiceMock.renderScriptBlock.mockResolvedValue({ ...baseBlock, audioStatus: "RENDERED", audioPath: "/tmp/audio.pcm" });

    const response = await app.inject({ method: "POST", url: `/scripts/${blockId}/render` });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual(expect.objectContaining({ id: blockId, audioStatus: "RENDERED" }));
    expect(scriptServiceMock.renderScriptBlock).toHaveBeenCalledWith(blockId);
    await app.close();
  });

  it("serves rendered audio as WAV, wrapping raw PCM with an 8k mono header", async () => {
    const { mkdtemp, writeFile } = await import("node:fs/promises");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const dir = await mkdtemp(join(tmpdir(), "diana-scripts-"));
    const pcm = Buffer.from([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
    const audioPath = join(dir, "t2-opener-v1.pcm");
    await writeFile(audioPath, pcm);

    const app = await makeApp();
    scriptServiceMock.getScriptBlock.mockResolvedValue({ ...baseBlock, audioPath, audioStatus: "RENDERED" });

    const response = await app.inject({ method: "GET", url: `/scripts/${blockId}/audio` });

    expect(response.statusCode).toBe(200);
    expect(response.headers["content-type"]).toBe("audio/wav");
    const body = response.rawPayload;
    expect(body.subarray(0, 4).toString("ascii")).toBe("RIFF");
    expect(body.subarray(8, 12).toString("ascii")).toBe("WAVE");
    expect(body.readUInt16LE(22)).toBe(1); // mono
    expect(body.readUInt32LE(24)).toBe(8000); // sample rate
    expect(body.readUInt16LE(34)).toBe(16); // bits per sample
    expect(body.readUInt32LE(40)).toBe(pcm.length);
    expect(body.subarray(44)).toEqual(pcm);

    scriptServiceMock.getScriptBlock.mockResolvedValueOnce({ ...baseBlock, audioPath: null, audioStatus: "PENDING" });
    const notRendered = await app.inject({ method: "GET", url: `/scripts/${blockId}/audio` });
    expect(notRendered.statusCode).toBe(404);
    await app.close();
  });
});

describe("call center live listen WS", () => {
  beforeEach(resetPrismaMock);
  afterEach(() => {
    vi.clearAllMocks();
  });

  it("resuelve numeros no registrados como FAILED via /callcenter/campaigns", async () => {
    const app = await makeApp();
    prismaMock.customer.findFirst.mockResolvedValue(null);

    const created = await app.inject({
      method: "POST",
      url: "/callcenter/campaigns",
      payload: { phones: ["51999000111"], name: "QA" }
    });
    expect(created.statusCode).toBe(200);
    const { id } = created.json();
    expect(id).toBeTypeOf("string");

    const status = await app.inject({ method: "GET", url: `/callcenter/campaigns/${id}` });
    expect(status.statusCode).toBe(200);
    expect(status.json().items).toEqual([expect.objectContaining({ phone: "51999000111", status: "FAILED" })]);

    const missing = await app.inject({ method: "GET", url: "/callcenter/campaigns/no-existe" });
    expect(missing.statusCode).toBe(404);
    await app.close();
  });

  it("envia el header JSON del contrato y cierra el WS al terminar la sesion", async () => {
    const WebSocket = (await import("ws")).default;
    const { tapInbound, tapOutbound, closeSession } = await import("../../src/modules/voice/live-listen.js");
    const app = await makeApp();
    await app.listen({ port: 0, host: "127.0.0.1" });
    const address = app.server.address();
    const port = typeof address === "object" && address ? address.port : 0;
    const sessionId = "sess-ws-1";
    const ws = new WebSocket(`ws://127.0.0.1:${port}/voice/listen/${sessionId}`);
    let pump: NodeJS.Timeout | undefined;
    try {
      const header = await new Promise<any>((resolve, reject) => {
        const timeout = setTimeout(() => reject(new Error("sin header WS")), 5000);
        ws.on("message", (data, isBinary) => {
          if (isBinary) return;
          clearTimeout(timeout);
          resolve(JSON.parse(data.toString()));
        });
        ws.on("error", reject);
      });
      expect(header).toEqual({ sampleRate: 8000, channels: 1, format: "pcm16" });

      const frame = Buffer.alloc(2);
      frame.writeInt16LE(1000, 0);
      const gotBinary = new Promise<Buffer>((resolve) => {
        ws.on("message", (data, isBinary) => {
          if (isBinary) resolve(data as Buffer);
        });
      });
      pump = setInterval(() => {
        tapInbound(sessionId, frame);
        tapOutbound(sessionId, frame);
      }, 20);
      const binary = await gotBinary;
      clearInterval(pump);
      pump = undefined;
      expect(binary.length).toBeGreaterThan(0);

      const closed = new Promise<void>((resolve) => ws.on("close", () => resolve()));
      closeSession(sessionId);
      await closed;
    } finally {
      if (pump) clearInterval(pump);
      try { ws.terminate(); } catch { /* noop */ }
      await app.close();
    }
  }, 15000);
});

describe("Voice session recordings and transcript", () => {
  const sessionId = "77777777-8888-9999-aaaa-bbbbbbbbbbbb";
  let baseDir: string;
  let bridgeFile: string;

  beforeEach(async () => {
    resetPrismaMock();
    const { env } = await import("../../src/config/env.js");
    baseDir = path.resolve(env.VOICE_RECORDING_DIR);
    bridgeFile = path.join(baseDir, "bridge", "2026-07-27", `${sessionId}.wav`);
  });

  afterEach(() => {
    fs.rmSync(path.join(baseDir, "bridge", "2026-07-27"), { recursive: true, force: true });
    vi.clearAllMocks();
  });

  it("lists recordings, downloads WAV with the right headers, and 404s when missing", async () => {
    const app = await makeApp();

    // Sin archivo aun: lista vacia y descarga 404.
    const empty = await app.inject({ method: "GET", url: `/voice/sessions/${sessionId}/recordings` });
    expect(empty.statusCode).toBe(200);
    expect(empty.json().recordings).toEqual([]);

    const missing = await app.inject({ method: "GET", url: `/voice/sessions/${sessionId}/recording?kind=bridge&format=wav` });
    expect(missing.statusCode).toBe(404);

    // Colocamos el WAV del puente (lo que MixMonitor escribiria).
    fs.mkdirSync(path.dirname(bridgeFile), { recursive: true });
    fs.writeFileSync(bridgeFile, Buffer.from("RIFFxxxxWAVEfmt "));

    const list = await app.inject({ method: "GET", url: `/voice/sessions/${sessionId}/recordings` });
    expect(list.json().recordings.map((r: any) => r.kind)).toContain("bridge");

    const wav = await app.inject({ method: "GET", url: `/voice/sessions/${sessionId}/recording?kind=bridge&format=wav` });
    expect(wav.statusCode).toBe(200);
    expect(wav.headers["content-type"]).toContain("audio/wav");
    expect(wav.headers["content-disposition"]).toContain(`${sessionId}-bridge.wav`);

    await app.close();
  });

  it("returns the transcript as JSON and as downloadable TXT", async () => {
    const app = await makeApp();
    prismaMock.voiceSession.findUnique.mockResolvedValue({
      id: sessionId,
      callId: null,
      turns: [
        { inputText: "Puedo pagar manana", outputText: "Perfecto, registro la promesa", createdAt: new Date("2026-07-27T10:00:00Z") }
      ]
    });

    const json = await app.inject({ method: "GET", url: `/voice/sessions/${sessionId}/transcript?format=json` });
    expect(json.statusCode).toBe(200);
    expect(json.json().turns).toEqual([
      { speaker: "CLIENTE", text: "Puedo pagar manana", at: "2026-07-27T10:00:00.000Z" },
      { speaker: "DIANA", text: "Perfecto, registro la promesa", at: "2026-07-27T10:00:00.000Z" }
    ]);

    const txt = await app.inject({ method: "GET", url: `/voice/sessions/${sessionId}/transcript?format=txt` });
    expect(txt.statusCode).toBe(200);
    expect(txt.headers["content-type"]).toContain("text/plain");
    expect(txt.headers["content-disposition"]).toContain(`${sessionId}-transcript.txt`);
    expect(txt.body).toBe("CLIENTE: Puedo pagar manana\nDIANA: Perfecto, registro la promesa");

    await app.close();
  });

  it("404s the transcript when the session does not exist", async () => {
    const app = await makeApp();
    prismaMock.voiceSession.findUnique.mockResolvedValue(null);
    const res = await app.inject({ method: "GET", url: `/voice/sessions/${sessionId}/transcript?format=json` });
    expect(res.statusCode).toBe(404);
    await app.close();
  });
});
